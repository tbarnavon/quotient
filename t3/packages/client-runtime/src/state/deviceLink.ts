import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** Devices: the live status of an environment's device link, and its changes. */
export function createDeviceLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:device-link:status",
      tag: WS_METHODS.subscribeDeviceLink,
      idleTtlMs: 0,
    }),
    /** The result's text is a password: show it, and keep it nowhere. */
    createInvitation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:create-invitation",
      tag: WS_METHODS.serverCreateDeviceInvitation,
    }),
    cancelInvitation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:cancel-invitation",
      tag: WS_METHODS.serverCancelDeviceInvitation,
    }),
    /** The result's credential is a password: redeem it at once, and keep it nowhere. */
    join: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:join",
      tag: WS_METHODS.serverJoinDevice,
    }),
    /** As `join`, for a computer that is paired already. */
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:open",
      tag: WS_METHODS.serverOpenDevice,
    }),
    resolveEndpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:resolve-endpoint",
      tag: WS_METHODS.serverResolveDeviceEndpoint,
    }),
    setAllowed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:set-allowed",
      tag: WS_METHODS.serverSetDeviceAllowed,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:remove",
      tag: WS_METHODS.serverRemoveDevice,
    }),
    stopTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:stop-task",
      tag: WS_METHODS.serverStopDeviceTask,
    }),
    setRelay: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device-link:set-relay",
      tag: WS_METHODS.serverSetDeviceLinkRelay,
    }),
  };
}
