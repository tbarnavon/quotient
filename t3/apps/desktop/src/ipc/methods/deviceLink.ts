import {
  DesktopDeviceLinkEndpointSchema,
  DesktopDeviceLinkPairedSchema,
  DesktopDeviceLinkPeerSchema,
  desktopDeviceLinkResultSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopDeviceLink from "../../app/DesktopDeviceLink.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const INVITATION = /^quotient-link:[A-Za-z0-9_-]{1,4096}$/;
const AddressSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));

/** A rejected IPC call loses its error's fields, so a failure travels as a value. */
const settle = <A>(effect: Effect.Effect<A, DesktopDeviceLink.DesktopDeviceLinkError>) =>
  effect.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch(({ code }) => Effect.succeed({ ok: false as const, code })),
  );

export const pairDeviceLink = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DEVICE_LINK_PAIR_CHANNEL,
  // Checked by hand: a schema's error quotes what it refused, and this is a password.
  payload: Schema.Unknown,
  result: desktopDeviceLinkResultSchema(DesktopDeviceLinkPairedSchema),
  handler: Effect.fn("desktop.ipc.deviceLink.pair")(function* (invitation) {
    if (typeof invitation !== "string" || !INVITATION.test(invitation)) {
      return { ok: false as const, code: "ERR_LINK_INVALID" as const };
    }
    const link = yield* DesktopDeviceLink.DesktopDeviceLink;
    return yield* settle(link.pair(invitation));
  }),
});

export const openDeviceLink = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DEVICE_LINK_OPEN_CHANNEL,
  payload: AddressSchema,
  result: desktopDeviceLinkResultSchema(DesktopDeviceLinkEndpointSchema),
  handler: Effect.fn("desktop.ipc.deviceLink.open")(function* (address) {
    const link = yield* DesktopDeviceLink.DesktopDeviceLink;
    return yield* settle(link.open(address));
  }),
});

export const forgetDeviceLink = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DEVICE_LINK_FORGET_CHANNEL,
  payload: AddressSchema,
  result: desktopDeviceLinkResultSchema(Schema.Null),
  handler: Effect.fn("desktop.ipc.deviceLink.forget")(function* (address) {
    const link = yield* DesktopDeviceLink.DesktopDeviceLink;
    return yield* settle(link.forget(address).pipe(Effect.as(null)));
  }),
});

export const listDeviceLinks = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DEVICE_LINK_LIST_CHANNEL,
  payload: Schema.Void,
  result: desktopDeviceLinkResultSchema(Schema.Array(DesktopDeviceLinkPeerSchema)),
  handler: Effect.fn("desktop.ipc.deviceLink.list")(function* () {
    const link = yield* DesktopDeviceLink.DesktopDeviceLink;
    return yield* settle(link.list);
  }),
});
