import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

/** What the "Pair a phone" QR code holds. It is a password: never log or store it. */
const PREFIX = "quotient-device:";
const LINK = /^quotient-link:[A-Za-z0-9_-]{1,4096}$/;
const TOKEN = /^[\x21-\x7e]{1,512}$/;
const MAX_LENGTH = 8192;

export interface DevicePairing {
  /** The link invitation, for the phone's native module. */
  readonly link: string;
  /** The server's one-time pairing code, redeemed over the link. */
  readonly token: string;
}

export function formatDevicePairing({ link, token }: DevicePairing): string {
  return PREFIX + Base64Url.encode(JSON.stringify({ v: 1, link, token }));
}

/** Whether a scanned or pasted text claims to pair a phone, valid or not. */
export function isDevicePairingText(text: string): boolean {
  return text.trim().startsWith(PREFIX);
}

/** Copied from a terminal, the text may be broken over several lines. */
export function parseDevicePairing(text: string): DevicePairing | null {
  const trimmed = text.replace(/\s+/g, "");
  if (trimmed.length > MAX_LENGTH || !trimmed.startsWith(PREFIX)) return null;
  const encoded = trimmed.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const decoded = Base64Url.decodeString(encoded);
  if (Result.isFailure(decoded)) return null;
  try {
    const value: unknown = JSON.parse(decoded.success);
    if (typeof value !== "object" || value === null) return null;
    const { v, link, token } = value as Record<string, unknown>;
    if (v !== 1 || typeof link !== "string" || typeof token !== "string") return null;
    return LINK.test(link) && TOKEN.test(token) ? { link, token } : null;
  } catch {
    return null;
  }
}
