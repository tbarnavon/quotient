import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";
import { QuotientLinkedTask } from "./quotientSettings.ts";

/**
 * Devices: one pairing through the encrypted relay for phones and computers. A paired phone can
 * use this computer. Two paired computers can each use the other, as far as the other allows:
 * open its projects and conversations, and send it work from the orchestrator.
 */

/**
 * The label of the one-time codes made for paired devices. Such codes are not listed, so a code
 * stays with whoever it was made for, and the session takes the device's own name.
 */
export const DEVICE_LINK_PAIRING_LABEL = "Quotient link phone";

/** Path prefix under which a server passes requests on to a paired computer: `<prefix><secret>/`. */
export const DEVICE_LINK_PATH_PREFIX = "/device-link/";

/** Why this server does not offer pairing at all. */
export const DeviceLinkUnavailable = Schema.Literals(["policy", "no-auth"]);
export type DeviceLinkUnavailable = typeof DeviceLinkUnavailable.Type;

/** Whether the orchestrator here can send work to a computer. */
export const DeviceOrchestratorState = Schema.Literals([
  "ready",
  /** Being set up, or waiting for the other computer to come online. */
  "pending",
  /** The other computer does not let this one use it. */
  "not-allowed",
  /** One of the two has no Quotient orchestrator. */
  "unavailable",
]);
export type DeviceOrchestratorState = typeof DeviceOrchestratorState.Type;

/** How the link from this environment to a computer's environment stands, and why there is none. */
export const DeviceEnvironmentLinkState = Schema.Literals([
  "linked",
  /** Being set up, or about to be tried. */
  "linking",
  /** The encrypted channel to it is not open. */
  "offline",
  /** The other computer does not let this one use it. */
  "not-allowed",
  /** Its version has no environment links over the relay: it needs an update. */
  "outdated",
  /** Someone removed the link. Pairing the two again brings it back. */
  "removed",
  /** Linked environments are off on either side, by setting or policy. */
  "disabled",
  /** Anything else. It is tried again. */
  "failed",
]);
export type DeviceEnvironmentLinkState = typeof DeviceEnvironmentLinkState.Type;

export const LinkedDevice = Schema.Struct({
  address: Schema.String,
  /** The device's own name for itself: untrusted, bounded, without control characters. */
  name: Schema.String,
  /** A phone has no environment of its own: nothing can be opened on it or sent to it. */
  kind: Schema.Literals(["phone", "computer"]),
  online: Schema.Boolean,
  /** Whether the encrypted channel to it is open. */
  connected: Schema.Boolean,
  /** This computer's one permission for it: open what is here and, from a computer, send work here. */
  allowed: Schema.Boolean,
  /** Whether a computer lets this one use it; null for a phone or while unknown. */
  allowsThis: Schema.NullOr(Schema.Boolean),
  /** The computer's environment, once known; null for a phone. */
  environmentId: Schema.NullOr(EnvironmentId),
  /** Null for a phone. */
  orchestrator: Schema.NullOr(DeviceOrchestratorState),
  /** Whether this environment can link to the computer's over the relay, without an address. */
  linkable: Schema.optionalKey(Schema.Boolean),
  /** The link from this environment to the computer's; null for a phone. Absent from older servers. */
  environmentLink: Schema.optionalKey(Schema.NullOr(DeviceEnvironmentLinkState)),
});
export type LinkedDevice = typeof LinkedDevice.Type;

export const DeviceLinkStatus = Schema.Struct({
  unavailable: Schema.NullOr(DeviceLinkUnavailable),
  /** The relay new invitations use. */
  relayUrl: Schema.NullOr(Schema.String),
  /** "settings" was saved here; "server" comes from the environment or the build. */
  relaySource: Schema.NullOr(Schema.Literals(["settings", "server"])),
  connection: Schema.Literals(["off", "connecting", "ready", "waiting", "replaced"]),
  error: Schema.NullOr(Schema.String),
  devices: Schema.Array(LinkedDevice),
  /** The open invitation. Its text is only ever returned to the call that made it. */
  invitation: Schema.NullOr(Schema.Struct({ id: Schema.String, expiresAt: Schema.Number })),
  /** The device the latest used invitation paired. */
  paired: Schema.NullOr(
    Schema.Struct({ invitationId: Schema.String, address: Schema.String, name: Schema.String }),
  ),
  /** Work received from other computers, newest first. */
  tasks: Schema.Array(QuotientLinkedTask),
});
export type DeviceLinkStatus = typeof DeviceLinkStatus.Type;

export const DeviceLinkInvitation = Schema.Struct({
  id: Schema.String,
  /** The QR code's text, in the format of `@t3tools/shared/phoneLink`. A password until `expiresAt`. */
  text: Schema.String,
  expiresAt: Schema.Number,
});
export type DeviceLinkInvitation = typeof DeviceLinkInvitation.Type;

/** How a client of this server reaches a paired computer, through this server. */
export const DeviceEndpoint = Schema.Struct({
  /** `/device-link/<secret>/` on this server's own origin. A secret; it changes when the server restarts. */
  path: Schema.String,
});
export type DeviceEndpoint = typeof DeviceEndpoint.Type;

export const DeviceAccess = Schema.Struct({
  address: Schema.String,
  name: Schema.String,
  environmentId: EnvironmentId,
  path: Schema.String,
  /** A one-time pairing code of that computer, to redeem at `path`. A password. */
  credential: Schema.String,
});
export type DeviceAccess = typeof DeviceAccess.Type;

/** Joins the computer that made a pairing text. `allow` lets it use this one in return. */
export const DeviceJoinInput = Schema.Struct({ text: Schema.String, allow: Schema.Boolean });
export type DeviceJoinInput = typeof DeviceJoinInput.Type;

export class DeviceLinkError extends Schema.TaggedError<DeviceLinkError>()("DeviceLinkError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
