// Reaching other computers through the encrypted Quotient link without a server of one's own:
// the phone app and the desktop app while its local environment is off.
//
// A host outside the page holds the link: a native module on the phone, the main process on the
// desktop. It serves each paired computer on this device's loopback interface. So a linked
// environment is a plain bearer environment there, whose port is asked for before each connect.
//
// An invitation (`quotient-link:…`) is a password: it is never logged, stored or put into a URL.
import type { DesktopDeviceLinkErrorCode } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { translatableDetail } from "../errors/index.ts";
import type { ClientCapabilities } from "../platform/index.ts";
import { deviceEndpointBaseUrl } from "./attachedEndpoints.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { ConnectionBlockedError, ConnectionTransientError } from "./model.ts";

export type DeviceLinkErrorCode = DesktopDeviceLinkErrorCode;

/** Where a paired computer is. A host that guards its port gives a path with a secret. */
export interface DeviceLinkLocation {
  readonly port: number;
  readonly path?: string | undefined;
}

export interface DeviceLinkPaired extends DeviceLinkLocation {
  readonly address: string;
  readonly name: string;
}

/** What holds the link. Rejects with an error whose `code` is a `DeviceLinkErrorCode`. */
export interface DeviceLinkNative {
  pair(link: string, name: string): Promise<DeviceLinkPaired>;
  open(address: string): Promise<DeviceLinkLocation>;
  forget(address: string): Promise<void>;
  list(): Promise<
    Array<{ address: string; name: string; port: number | null; online: boolean; open: boolean }>
  >;
  addListener(event: "onChange", listener: () => void): { remove(): void };
}

const LINK_ERROR_CODES: ReadonlySet<string> = new Set<DeviceLinkErrorCode>([
  "ERR_LINK_INVALID",
  "ERR_LINK_REFUSED",
  "ERR_LINK_TIMEOUT",
  "ERR_LINK_RELAY",
  "ERR_LINK_UNKNOWN",
  "ERR_LINK_STORAGE",
]);

/** The link error code of a rejection, or null for anything else. */
export function linkErrorCode(error: unknown): DeviceLinkErrorCode | null {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && LINK_ERROR_CODES.has(code)
    ? (code as DeviceLinkErrorCode)
    : null;
}

/** The computer's base URL on this device, or null for a path that is not the link's. */
export function linkedHttpBaseUrl({ port, path }: DeviceLinkLocation): string | null {
  const origin = `http://127.0.0.1:${port}`;
  return path === undefined ? origin : deviceEndpointBaseUrl(origin, path);
}

/** The saved URL with the link's current port; scheme, host and path stay as saved. */
export function withLinkPort(url: string, port: number): string {
  // Plain text rather than URL setters, which not every React Native URL implementation has.
  const match = /^([a-z][a-z0-9+.-]*:\/\/)(\[[^\]]*\]|[^/:?#]*)(?::\d*)?(.*)$/i.exec(url);
  if (match === null) throw new Error("Not an absolute URL");
  return `${match[1]}${match[2]}:${port}${match[3]}`;
}

/**
 * The link peers of a saved environment, over all its routes. A route through another
 * environment is left out: that one's server holds the link, not this device.
 */
export function entryLinkAddresses(
  entry: Pick<ConnectionCatalogEntry, "profile" | "alternateRoutes"> | undefined,
): ReadonlyArray<string> {
  if (entry === undefined) return [];
  const addresses = new Set<string>();
  for (const route of [{ profile: entry.profile }, ...(entry.alternateRoutes ?? [])]) {
    const profile = Option.getOrUndefined(route.profile);
    if (
      profile?._tag === "BearerConnectionProfile" &&
      profile.link !== undefined &&
      profile.via === undefined
    ) {
      addresses.add(profile.link);
    }
  }
  return [...addresses];
}

/** The link peer of a saved environment, on any of its routes, or null. */
export function entryLinkAddress(entry: ConnectionCatalogEntry | undefined): string | null {
  return entryLinkAddresses(entry)[0] ?? null;
}

/** Whether one of the saved environments reaches its computer through this link peer. */
export function linkInUse(address: string, entries: Iterable<ConnectionCatalogEntry>): boolean {
  for (const entry of entries) if (entryLinkAddresses(entry).includes(address)) return true;
  return false;
}

export type PairLinkFailure<F> =
  /** This app has nothing that holds a link. */
  | { readonly kind: "unavailable" }
  | { readonly kind: "link"; readonly code: DeviceLinkErrorCode | null }
  /** The link paired, then the computer's own pairing code was refused. */
  | { readonly kind: "redeem"; readonly failure: F };

export type PairLinkResult<A, F> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly failure: PairLinkFailure<F> };

/** Pairs the link, then redeems the computer's code through it. Nothing is kept on failure. */
export async function pairLink<A, F>(
  invitation: string,
  dependencies: {
    readonly native: DeviceLinkNative | null;
    /** What the other computer calls this device. */
    readonly name: string;
    /** Redeems the code at the paired computer and saves the environment. */
    readonly redeem: (
      paired: DeviceLinkPaired,
    ) => Promise<
      { readonly ok: true; readonly value: A } | { readonly ok: false; readonly failure: F }
    >;
    /** Whether a saved environment already reaches this link peer, so it must not be forgotten. */
    readonly linkInUse: (address: string) => boolean;
  },
): Promise<PairLinkResult<A, F>> {
  const { native } = dependencies;
  if (native === null) return { ok: false, failure: { kind: "unavailable" } };
  let paired: DeviceLinkPaired;
  try {
    paired = await native.pair(invitation, dependencies.name);
  } catch (error) {
    return { ok: false, failure: { kind: "link", code: linkErrorCode(error) } };
  }
  // Checked now: a failure must not take the link from an environment that already used it.
  const keep = dependencies.linkInUse(paired.address);
  let failure: PairLinkFailure<F>;
  try {
    const outcome = await dependencies.redeem(paired);
    if (outcome.ok) return outcome;
    failure = { kind: "redeem", failure: outcome.failure };
  } catch {
    failure = { kind: "link", code: null };
  }
  if (!keep) await native.forget(paired.address).catch(() => undefined);
  return { ok: false, failure };
}

export type OpenLinkResult =
  | ({ readonly ok: true } & DeviceLinkLocation)
  | {
      readonly ok: false;
      readonly reason: "unavailable" | "unknown" | "offline" | "failed";
      readonly code: DeviceLinkErrorCode | null;
    };

/**
 * Asks where the computer is and starts its relay connection, then waits up to `waitMs` for the
 * encrypted channel, so that the first request does not stall on it.
 */
export async function openLink(
  native: DeviceLinkNative | null,
  address: string,
  waitMs: number,
): Promise<OpenLinkResult> {
  if (native === null) return { ok: false, reason: "unavailable", code: null };
  let location: DeviceLinkLocation;
  try {
    location = await native.open(address);
  } catch (error) {
    const code = linkErrorCode(error);
    return { ok: false, reason: code === "ERR_LINK_UNKNOWN" ? "unknown" : "failed", code };
  }
  const found = {
    ok: true as const,
    port: location.port,
    ...(location.path === undefined ? {} : { path: location.path }),
  };
  const isOpen = async () =>
    (await native.list().catch(() => [])).some((peer) => peer.address === address && peer.open);
  if (await isOpen()) return found;
  const opened = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription.remove();
      resolve(value);
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- a plain promise around the host's events.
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
  return opened ? found : { ok: false, reason: "offline", code: null };
}

/** Forgets a link peer once no saved environment uses it. A peer the host never knew is fine. */
export async function forgetLink(native: DeviceLinkNative | null, address: string): Promise<void> {
  if (native === null) return;
  try {
    await native.forget(address);
  } catch (error) {
    if (linkErrorCode(error) !== "ERR_LINK_UNKNOWN") throw error;
  }
}

/** After an environment was removed: forgets its link peer unless another saved one uses it. */
export async function forgetUnusedLink(
  native: DeviceLinkNative | null,
  address: string,
  remaining: Iterable<ConnectionCatalogEntry>,
): Promise<void> {
  if (!linkInUse(address, remaining)) await forgetLink(native, address);
}

/** How long a connect waits for the encrypted channel before it reports the computer away. */
export const LINK_CHANNEL_WAIT_MS = 10_000;

type Detail = ReturnType<typeof translatableDetail>;

/** Each app names itself and what to do, so it brings its own sentences. */
export interface LinkedEndpointTexts {
  readonly unavailable: Detail;
  readonly unknown: Detail;
  readonly offline: Detail;
  readonly storage: Detail;
  readonly relay: Detail;
}

type LinkedEndpointsService = (typeof ClientCapabilities.LinkedEndpoints)["Service"];

/** Asks the link where the computer is before every connect: that can change between launches. */
export function makeLinkedEndpoints(
  native: DeviceLinkNative | null,
  texts: LinkedEndpointTexts,
  waitMs: number = LINK_CHANNEL_WAIT_MS,
): LinkedEndpointsService {
  const relayUnavailable = () =>
    new ConnectionTransientError({ reason: "relay-unavailable", via: "relay", ...texts.relay });
  return {
    resolve: Effect.fnUntraced(function* ({ link, httpBaseUrl, wsBaseUrl }) {
      const result = yield* Effect.promise(() => openLink(native, link, waitMs));
      if (result.ok) {
        if (result.path === undefined) {
          return {
            httpBaseUrl: withLinkPort(httpBaseUrl, result.port),
            wsBaseUrl: withLinkPort(wsBaseUrl, result.port),
          };
        }
        const current = linkedHttpBaseUrl(result);
        if (current === null) return yield* relayUnavailable();
        return { httpBaseUrl: current, wsBaseUrl: current.replace(/^http/, "ws") };
      }
      switch (result.reason) {
        case "unavailable":
          return yield* new ConnectionBlockedError({
            reason: "unsupported",
            hop: "device",
            ...texts.unavailable,
          });
        case "unknown":
          return yield* new ConnectionBlockedError({
            reason: "configuration",
            hop: "device",
            ...texts.unknown,
          });
        case "offline":
          return yield* new ConnectionTransientError({
            reason: "remote-unavailable",
            via: "relay",
            ...texts.offline,
          });
        case "failed":
          return yield* result.code === "ERR_LINK_STORAGE"
            ? new ConnectionBlockedError({
                reason: "configuration",
                hop: "device",
                ...texts.storage,
              })
            : relayUnavailable();
      }
    }),
  };
}
