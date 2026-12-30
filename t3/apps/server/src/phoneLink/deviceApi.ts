// The device-to-device API: plain HTTP between two paired computers' servers, over a stream of
// the encrypted link. The receiving server knows the caller only from the tunnel socket the
// request came in on, never from anything in the request, and answers no one else.
// oxlint-disable effecttsgo/node-builtin-import -- raw Node HTTP over link streams.
// oxlint-disable effecttsgo/global-timers -- a plain module beside link.ts, outside any runtime.
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import { PAIRED_LINK_ACCESS, type PairedLinkAnswer } from "./pairedComputers.ts";

export const DEVICE_API_PREFIX = "/device-peer/v1/";
const MAX_BODY = 16 * 1024;
const MAX_ANSWER = 64 * 1024;
const MAX_HEADER = 16 * 1024;

/** What one computer tells the other about itself, both ways. */
export interface Hello {
  readonly kind: "computer";
  readonly environmentId: string;
  /** Whether the sender lets the receiver use it. */
  readonly allowed: boolean;
  readonly core: { readonly address: string; readonly paired: boolean } | null;
  /** The sender's orchestrator is not known yet (starting), rather than missing. */
  readonly coreUnknown: boolean;
}

const ENVIRONMENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** A link address: base64url of an Ed25519 key. */
export const LINK_ADDRESS = /^[A-Za-z0-9_-]{20,100}$/;
const CORE_LINK = /^quotient-link:[A-Za-z0-9_-]{1,8192}$/;

export function parseHello(value: unknown): Hello | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1 || raw.kind !== "computer" || typeof raw.allowed !== "boolean") return null;
  if (typeof raw.environmentId !== "string" || !ENVIRONMENT_ID.test(raw.environmentId)) return null;
  let core: Hello["core"] = null;
  if (raw.core !== null) {
    if (typeof raw.core !== "object" || raw.core === undefined) return null;
    const entry = raw.core as Record<string, unknown>;
    if (typeof entry.address !== "string" || !LINK_ADDRESS.test(entry.address)) return null;
    if (typeof entry.paired !== "boolean") return null;
    core = { address: entry.address, paired: entry.paired };
  }
  return {
    kind: "computer",
    environmentId: raw.environmentId,
    allowed: raw.allowed,
    core,
    coreUnknown: core === null && raw.coreUnknown === true,
  };
}

export const encodeHello = (hello: Hello) => ({ v: 1, ...hello });

export function parseCorePairing(value: unknown): { link: string; address: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.link !== "string" || !CORE_LINK.test(raw.link)) return null;
  if (typeof raw.address !== "string" || !LINK_ADDRESS.test(raw.address)) return null;
  return { link: raw.link, address: raw.address };
}

/** The scopes a code is asked for; undefined when not limited. */
export function parseScopes(value: unknown): ReadonlyArray<string> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const scopes = (value as Record<string, unknown>).scopes;
  if (!Array.isArray(scopes)) return undefined;
  return scopes.filter((scope): scope is string => typeof scope === "string").slice(0, 64);
}

export function parseCode(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const credential = (value as Record<string, unknown>).credential;
  return typeof credential === "string" && /^[\x21-\x7e]{1,512}$/.test(credential)
    ? credential
    : null;
}

/** What a paired computer answers when asked to link; null for anything it may not say. */
export function parseLinkAnswer(value: unknown): PairedLinkAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.state === "live" || raw.state === "ended") return { state: raw.state };
  const access = PAIRED_LINK_ACCESS.find((level) => level === raw.access);
  const credential = parseCode(value);
  return raw.state === "code" && access !== undefined && credential !== null
    ? { state: "code", credential, access }
    : null;
}

/** A token bucket per device. */
export class RateLimit {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly burst: number;
  private readonly perSecond: number;

  constructor(burst: number, perSecond: number) {
    this.burst = burst;
    this.perSecond = perSecond;
  }

  take(key: string): boolean {
    const now = performance.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    bucket.tokens = Math.min(this.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  forget(key: string): void {
    this.buckets.delete(key);
  }
}

export function readBody(request: NodeHttp.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers["content-length"] ?? "0");
    if (!Number.isFinite(declared) || declared > MAX_BODY) {
      reject(new Error("too large"));
      return;
    }
    const parts: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        request.destroy();
        reject(new Error("too large"));
        return;
      }
      parts.push(chunk);
    });
    request.once("end", () => {
      try {
        resolve(size === 0 ? {} : JSON.parse(Buffer.concat(parts).toString("utf8")));
      } catch {
        reject(new Error("malformed"));
      }
    });
    request.once("error", reject);
  });
}

export function answer(response: NodeHttp.ServerResponse, status: number, value?: unknown): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const body = value === undefined ? "" : JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

/** Said with a 403 by a computer that has linked environments off for everyone. */
export const LINKS_DISABLED = "links-disabled";

export class PeerRequestError extends Error {
  readonly status: number | undefined;
  /** The other computer has linked environments off, rather than this one not allowed. */
  readonly linksDisabled: boolean;
  constructor(message: string, status?: number, linksDisabled = false) {
    super(message);
    this.status = status;
    this.linksDisabled = linksDisabled;
  }
}

/** A POST to the other computer's device API over a new stream. */
export function peerRequest(
  dial: () => NodeStream.Duplex,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error: Error | undefined, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error === undefined) resolve(value);
      else reject(error);
    };
    const content = Buffer.from(JSON.stringify(body));
    let request: NodeHttp.ClientRequest;
    try {
      request = NodeHttp.request({
        method: "POST",
        path: `${DEVICE_API_PREFIX}${path}`,
        headers: {
          host: "quotient-device",
          "content-type": "application/json",
          "content-length": content.length,
          connection: "close",
        },
        maxHeaderSize: MAX_HEADER,
        createConnection: () => dial() as never,
      });
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const timer = setTimeout(() => {
      request.destroy();
      done(new PeerRequestError("The other computer did not answer in time."));
    }, timeoutMs);
    request.once("error", (error) => done(new PeerRequestError(error.message)));
    request.once("response", (response) => {
      const parts: Array<Buffer> = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER) {
          request.destroy();
          done(new PeerRequestError("The other computer sent too much."));
          return;
        }
        parts.push(chunk);
      });
      response.once("end", () => {
        const status = response.statusCode ?? 0;
        let value: unknown = undefined;
        try {
          value = size === 0 ? undefined : JSON.parse(Buffer.concat(parts).toString("utf8"));
        } catch {
          return done(new PeerRequestError("The other computer sent a malformed answer.", status));
        }
        if (status < 200 || status >= 300) {
          const refusal: Record<string, unknown> =
            typeof value === "object" && value !== null ? { ...value } : {};
          const detail =
            typeof refusal.error === "string"
              ? cleanText(refusal.error, 200)
              : `The other computer refused (${status}).`;
          return done(
            new PeerRequestError(detail, status, status === 403 && refusal.code === LINKS_DISABLED),
          );
        }
        done(undefined, value);
      });
      response.once("error", (error) => done(new PeerRequestError(error.message)));
    });
    request.end(content);
  });
}

/** Untrusted text, bounded and without control or direction-changing characters. */
export function cleanText(text: string, limit: number): string {
  return [...text.replace(/[\p{Cc}\p{Cf}]/gu, "")].slice(0, limit).join("").trim();
}
