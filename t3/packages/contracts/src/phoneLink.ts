import * as Schema from "effect/Schema";

/**
 * The label of the pairing code inside a phone pairing QR code. Such codes are not listed, so the
 * code stays with whoever made the QR code, and the session takes the phone's own name.
 */
export const PHONE_LINK_PAIRING_LABEL = "Quotient link phone";

/** Why this server does not offer "Pair a phone" at all. */
export const PhoneLinkUnavailable = Schema.Literals(["policy", "no-auth"]);
export type PhoneLinkUnavailable = typeof PhoneLinkUnavailable.Type;

export const PhoneLinkPhone = Schema.Struct({
  address: Schema.String,
  /** The phone's own name for itself: untrusted, bounded, without control characters. */
  name: Schema.String,
  online: Schema.Boolean,
  /** Whether the encrypted channel to it is open. */
  connected: Schema.Boolean,
});
export type PhoneLinkPhone = typeof PhoneLinkPhone.Type;

export const PhoneLinkStatus = Schema.Struct({
  unavailable: Schema.NullOr(PhoneLinkUnavailable),
  /** The relay new invitations use. */
  relayUrl: Schema.NullOr(Schema.String),
  /** "settings" was saved here; "server" comes from the environment or the build. */
  relaySource: Schema.NullOr(Schema.Literals(["settings", "server"])),
  connection: Schema.Literals(["off", "connecting", "ready", "waiting", "replaced"]),
  error: Schema.NullOr(Schema.String),
  phones: Schema.Array(PhoneLinkPhone),
  /** The open invitation. Its text is only ever returned to the call that made it. */
  invitation: Schema.NullOr(Schema.Struct({ id: Schema.String, expiresAt: Schema.Number })),
  /** The phone the latest used invitation paired. */
  paired: Schema.NullOr(
    Schema.Struct({ invitationId: Schema.String, address: Schema.String, name: Schema.String }),
  ),
});
export type PhoneLinkStatus = typeof PhoneLinkStatus.Type;

export const PhoneLinkInvitation = Schema.Struct({
  id: Schema.String,
  /** The QR code's text. A password until `expiresAt`. */
  text: Schema.String,
  expiresAt: Schema.Number,
});
export type PhoneLinkInvitation = typeof PhoneLinkInvitation.Type;

export class PhoneLinkError extends Schema.TaggedError<PhoneLinkError>()("PhoneLinkError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
