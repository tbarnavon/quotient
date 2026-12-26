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
import {
  pairLink,
  type DeviceLinkNative,
  type PairLinkFailure,
} from "@t3tools/client-runtime/connection";
import {
  isDevicePairingText,
  parseDevicePairing,
  type DevicePairing,
} from "@t3tools/shared/phoneLink";

import { buildPairingUrl, extractPairingUrlFromQrPayload } from "../features/connection/pairing";

export {
  entryLinkAddress,
  forgetLink,
  forgetUnusedLink,
  linkErrorCode,
  openLink,
  withLinkPort,
  type OpenLinkResult,
} from "@t3tools/client-runtime/connection";

/** What this code needs from the native module; `null` where it does not exist. */
export type QuotientLinkNative = DeviceLinkNative;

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

export type DevicePairingFailure =
  /** Unavailable: iOS, the web, or an Android build older than the link. */
  | Exclude<PairLinkFailure<never>, { readonly kind: "redeem" }>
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
  const result = await pairLink<null, string | null>(pairing.link, {
    native: dependencies.native,
    name: dependencies.phoneName,
    linkInUse: dependencies.linkInUse,
    redeem: async ({ address, port }) => {
      const outcome = await dependencies.redeem({
        pairingUrl: buildPairingUrl(`http://127.0.0.1:${port}`, pairing.token),
        link: address,
      });
      return outcome.ok ? { ok: true, value: null } : { ok: false, failure: outcome.error };
    },
  });
  if (result.ok) return { ok: true };
  return {
    ok: false,
    failure:
      result.failure.kind === "redeem"
        ? { kind: "redeem", message: result.failure.failure }
        : result.failure,
  };
}
