// Pairing a phone with a computer through the encrypted Quotient link, and reaching it later.
//
// The native module (modules/t3-quotient-link, Android only) binds a loopback listener for each
// paired computer; every TCP connection to it becomes a stream through the relay to that
// computer's own server. So a linked environment is a plain bearer environment at
// http://127.0.0.1:<port>, whose port is asked for again before each connect.
//
// The scanned `quotient-device:` text is a password: it is never logged, stored, or put into a
// URL or navigation params. Only the short-lived pairing URL built from it reaches the existing
// pairing command, which keeps it in memory.
import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import {
  isDevicePairingText,
  parseDevicePairing,
  type DevicePairing,
} from "@t3tools/shared/phoneLink";
import * as Option from "effect/Option";

import type { QuotientLinkErrorCode } from "../../modules/t3-quotient-link";
import { buildPairingUrl, extractPairingUrlFromQrPayload } from "../features/connection/pairing";

/** What this code needs from the native module; `null` where it does not exist. */
export interface QuotientLinkNative {
  pair(link: string, name: string): Promise<{ address: string; name: string; port: number }>;
  open(address: string): Promise<{ port: number }>;
  forget(address: string): Promise<void>;
  list(): Promise<
    Array<{ address: string; name: string; port: number | null; online: boolean; open: boolean }>
  >;
  addListener(event: "onChange", listener: () => void): { remove(): void };
}

const LINK_ERROR_CODES: ReadonlySet<string> = new Set<QuotientLinkErrorCode>([
  "ERR_LINK_INVALID",
  "ERR_LINK_REFUSED",
  "ERR_LINK_TIMEOUT",
  "ERR_LINK_RELAY",
  "ERR_LINK_UNKNOWN",
  "ERR_LINK_STORAGE",
]);

/** The native error code of a rejection, or null for anything else. */
export function linkErrorCode(error: unknown): QuotientLinkErrorCode | null {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && LINK_ERROR_CODES.has(code)
    ? (code as QuotientLinkErrorCode)
    : null;
}

export type PairingText =
  | { readonly kind: "device"; readonly pairing: DevicePairing }
  /** Claims to pair a phone but is damaged, cut short, or from a newer format. */
  | { readonly kind: "invalid-device" }
  | { readonly kind: "pairing-url"; readonly pairingUrl: string };

/** Sorts a scanned or pasted text. Throws `PairingQrPayloadEmptyError` for an empty one. */
export function classifyPairingText(text: string): PairingText {
  if (isDevicePairingText(text)) {
    const pairing = parseDevicePairing(text);
    return pairing === null ? { kind: "invalid-device" } : { kind: "device", pairing };
  }
  return { kind: "pairing-url", pairingUrl: extractPairingUrlFromQrPayload(text) };
}

export function linkedHttpBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** The saved URL with the link's current port; scheme, host and path stay as saved. */
export function withLinkPort(url: string, port: number): string {
  // Plain text rather than URL setters, which not every React Native URL implementation has.
  const match = /^([a-z][a-z0-9+.-]*:\/\/)(\[[^\]]*\]|[^/:?#]*)(?::\d*)?(.*)$/i.exec(url);
  if (match === null) throw new Error("Not an absolute URL");
  return `${match[1]}${match[2]}:${port}${match[3]}`;
}

/** The link peer of a saved environment, on any of its routes, or null. */
export function entryLinkAddress(entry: ConnectionCatalogEntry | undefined): string | null {
  if (entry === undefined) return null;
  for (const route of [{ profile: entry.profile }, ...(entry.alternateRoutes ?? [])]) {
    const profile = Option.getOrUndefined(route.profile);
    if (profile?._tag === "BearerConnectionProfile" && profile.link !== undefined) {
      return profile.link;
    }
  }
  return null;
}

export type DevicePairingFailure =
  /** No native module: iOS, the web, or an Android build older than the link. */
  | { readonly kind: "unavailable" }
  | { readonly kind: "link"; readonly code: QuotientLinkErrorCode | null }
  /** The link paired, then the computer's pairing code was refused. Null when a dialog said why. */
  | { readonly kind: "redeem"; readonly message: string | null };

export type DevicePairingResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: DevicePairingFailure };

export interface DevicePairingDependencies {
  readonly native: QuotientLinkNative | null;
  readonly phoneName: string;
  /** The existing pairing flow: redeems the code at the URL and saves the environment. */
  readonly redeem: (input: {
    readonly pairingUrl: string;
    readonly link: string;
  }) => Promise<{ readonly ok: boolean; readonly error: string | null }>;
  /** Whether a saved environment already reaches this link peer, so it must not be forgotten. */
  readonly linkInUse: (address: string) => boolean;
}

/** Pairs the link, then redeems the computer's code through it. Nothing is kept on failure. */
export async function connectDevicePairing(
  pairing: DevicePairing,
  dependencies: DevicePairingDependencies,
): Promise<DevicePairingResult> {
  const { native } = dependencies;
  if (native === null) return { ok: false, failure: { kind: "unavailable" } };
  let paired: { readonly address: string; readonly port: number };
  try {
    paired = await native.pair(pairing.link, dependencies.phoneName);
  } catch (error) {
    return { ok: false, failure: { kind: "link", code: linkErrorCode(error) } };
  }
  // Checked now: a failure must not take the link from an environment that already used it.
  const keep = dependencies.linkInUse(paired.address);
  let failure: DevicePairingFailure;
  try {
    const outcome = await dependencies.redeem({
      pairingUrl: buildPairingUrl(linkedHttpBaseUrl(paired.port), pairing.token),
      link: paired.address,
    });
    if (outcome.ok) return { ok: true };
    failure = { kind: "redeem", message: outcome.error };
  } catch {
    failure = { kind: "link", code: null };
  }
  if (!keep) await native.forget(paired.address).catch(() => undefined);
  return { ok: false, failure };
}

export type OpenLinkResult =
  | { readonly ok: true; readonly port: number }
  | {
      readonly ok: false;
      readonly reason: "unavailable" | "unknown" | "offline" | "failed";
      readonly code: QuotientLinkErrorCode | null;
    };

/**
 * Binds the link's listener and starts its relay connection, then waits up to `waitMs` for the
 * encrypted channel, so that the first request does not stall on it.
 */
export async function openLink(
  native: QuotientLinkNative | null,
  address: string,
  waitMs: number,
): Promise<OpenLinkResult> {
  if (native === null) return { ok: false, reason: "unavailable", code: null };
  let port: number;
  try {
    port = (await native.open(address)).port;
  } catch (error) {
    const code = linkErrorCode(error);
    return { ok: false, reason: code === "ERR_LINK_UNKNOWN" ? "unknown" : "failed", code };
  }
  const isOpen = async () =>
    (await native.list().catch(() => [])).some((peer) => peer.address === address && peer.open);
  if (await isOpen()) return { ok: true, port };
  const opened = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription.remove();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), waitMs);
    const subscription = native.addListener("onChange", () => {
      void isOpen().then((open) => {
        if (open) finish(true);
      });
    });
    // A change between the first check and the subscription would otherwise be missed.
    void isOpen().then((open) => {
      if (open) finish(true);
    });
  });
  return opened ? { ok: true, port } : { ok: false, reason: "offline", code: null };
}

/** Forgets a link peer once no saved environment uses it. A peer the module never knew is fine. */
export async function forgetLink(
  native: QuotientLinkNative | null,
  address: string,
): Promise<void> {
  if (native === null) return;
  try {
    await native.forget(address);
  } catch (error) {
    if (linkErrorCode(error) !== "ERR_LINK_UNKNOWN") throw error;
  }
}

/** After an environment was removed: forgets its link peer unless another saved one uses it. */
export async function forgetUnusedLink(
  native: QuotientLinkNative | null,
  address: string,
  remaining: Iterable<ConnectionCatalogEntry>,
): Promise<void> {
  for (const entry of remaining) {
    if (entryLinkAddress(entry) === address) return;
  }
  await forgetLink(native, address);
}
