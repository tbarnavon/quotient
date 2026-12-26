import {
  type ConnectionOnboarding,
  deviceEndpointBaseUrl,
  type DeviceLinkErrorCode,
  type DeviceLinkNative,
  deviceSavedBaseUrl,
  linkedHttpBaseUrl,
  pairLink,
} from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { AsyncResult } from "effect/reactivity";
import type { DeviceAccess, DeviceJoinInput, EnvironmentId } from "@t3tools/contracts";
import { isDevicePairingText, parseDevicePairing } from "@t3tools/shared/phoneLink";

/** This client's own server, which reaches paired computers for it. */
export interface PrimaryServer {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
}

type Command<I, A> = (input: {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}) => Promise<AtomCommandResult<A, unknown>>;

export interface DevicePairingActions {
  readonly join: Command<DeviceJoinInput, DeviceAccess>;
  readonly open: Command<{ readonly address: string }, DeviceAccess>;
  /** The usual pairing: redeems the code and saves the environment. */
  readonly register: (
    input: ConnectionOnboarding.PairingConnectionInput,
  ) => Promise<AtomCommandResult<EnvironmentId, unknown>>;
}

/** The desktop app's own link, for when it has no server. */
export interface OwnLink {
  readonly native: DeviceLinkNative;
  /** Whether a saved environment already reaches this link peer. */
  readonly inUse: (address: string) => boolean;
}

export type PastedLinkProblem =
  | "empty"
  /** It starts like a pairing link but is cut short or changed. */
  | "damaged"
  /** Some other text, such as an address. */
  | "not-a-link";

/** Checks a pasted pairing text without sending it anywhere. */
export function checkPastedLink(text: string): PastedLinkProblem | null {
  if (text.trim().length === 0) return "empty";
  if (!isDevicePairingText(text)) return "not-a-link";
  return parseDevicePairing(text) === null ? "damaged" : null;
}

export type DeviceConnectOutcome =
  | {
      readonly _tag: "Connected";
      readonly environmentId: EnvironmentId;
      /** The computer's own name for itself. */
      readonly name: string;
    }
  | { readonly _tag: "Invalid"; readonly problem: PastedLinkProblem }
  /** Neither a server of its own nor the desktop app's link, such as the hosted website. */
  | { readonly _tag: "NoPrimary" }
  /** The server returned an address this client cannot use. */
  | { readonly _tag: "BadAddress" }
  /** This app's own link did not pair. Nothing is kept. */
  | { readonly _tag: "LinkFailed"; readonly code: DeviceLinkErrorCode | null }
  /** `join`, `open`, or saving over this app's own link failed: nothing was saved here. */
  | { readonly _tag: "PairingFailed"; readonly result: AsyncResult.Failure<unknown, unknown> }
  /** The computers are paired, but saving it here failed; it stays in the Devices list. */
  | {
      readonly _tag: "SaveFailed";
      readonly name: string;
      readonly result: AsyncResult.Failure<unknown, unknown>;
    };

export type DeviceConnectRequest =
  /** A pairing text another computer showed. A password: it goes to this client's server or link only. */
  | { readonly _tag: "Join"; readonly text: string; readonly allow: boolean }
  /** A computer paired already. */
  | { readonly _tag: "Open"; readonly address: string };

/**
 * Pairs over the desktop app's own link. The other computer gets no way back: there is no server
 * here to open.
 */
async function connectOwnLink(
  text: string,
  { native, inUse }: OwnLink,
  register: DevicePairingActions["register"],
  confirmKnown?: (environment: { readonly label: string }) => Promise<boolean>,
): Promise<DeviceConnectOutcome> {
  const pairing = parseDevicePairing(text);
  if (pairing === null) return { _tag: "Invalid", problem: "damaged" };
  const paired = await pairLink<DeviceConnectOutcome, DeviceConnectOutcome>(pairing.link, {
    native,
    // The main process fills it in.
    name: "",
    linkInUse: inUse,
    redeem: async (computer) => {
      const host = linkedHttpBaseUrl(computer);
      if (host === null) return { ok: false, failure: { _tag: "BadAddress" } };
      const registered = await register({
        host,
        pairingCode: pairing.token,
        link: computer.address,
        savedHttpBaseUrl: deviceSavedBaseUrl(host),
        ...(confirmKnown === undefined ? {} : { confirmKnown }),
      });
      if (registered._tag !== "Success") {
        return { ok: false, failure: { _tag: "PairingFailed", result: registered } };
      }
      return {
        ok: true,
        value: { _tag: "Connected", environmentId: registered.value, name: computer.name },
      };
    },
  });
  if (paired.ok) return paired.value;
  switch (paired.failure.kind) {
    case "unavailable":
      return { _tag: "NoPrimary" };
    case "link":
      return { _tag: "LinkFailed", code: paired.failure.code };
    case "redeem":
      return paired.failure.failure;
  }
}

/**
 * Pairs with, or opens, a computer through the encrypted relay, then saves it here like any
 * other environment. Its one-time code is redeemed at once and kept nowhere. This client's
 * server does it when there is one, else the desktop app's own link.
 */
export async function connectDevice(
  request: DeviceConnectRequest,
  primary: PrimaryServer | null,
  actions: DevicePairingActions,
  confirmKnown?: (environment: { readonly label: string }) => Promise<boolean>,
  ownLink: OwnLink | null = null,
): Promise<DeviceConnectOutcome> {
  if (request._tag === "Join") {
    const problem = checkPastedLink(request.text);
    if (problem !== null) return { _tag: "Invalid", problem };
  }
  if (primary === null) {
    return request._tag === "Join" && ownLink !== null
      ? connectOwnLink(request.text, ownLink, actions.register, confirmKnown)
      : { _tag: "NoPrimary" };
  }
  const result =
    request._tag === "Join"
      ? await actions.join({
          environmentId: primary.environmentId,
          input: { text: request.text.trim(), allow: request.allow },
        })
      : await actions.open({
          environmentId: primary.environmentId,
          input: { address: request.address },
        });
  if (result._tag !== "Success") return { _tag: "PairingFailed", result };
  const access = result.value;
  const host = deviceEndpointBaseUrl(primary.httpBaseUrl, access.path);
  if (host === null) return { _tag: "BadAddress" };
  const registered = await actions.register({
    host,
    pairingCode: access.credential,
    link: access.address,
    via: primary.environmentId,
    savedHttpBaseUrl: deviceSavedBaseUrl(primary.httpBaseUrl),
    ...(confirmKnown === undefined ? {} : { confirmKnown }),
  });
  if (registered._tag !== "Success") {
    return { _tag: "SaveFailed", name: access.name, result: registered };
  }
  return { _tag: "Connected", environmentId: registered.value, name: access.name };
}
