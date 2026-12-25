import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** "Pair a phone": the live status of an environment's phone link, and its changes. */
export function createPhoneLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:phone-link:status",
      tag: WS_METHODS.subscribePhoneLink,
      idleTtlMs: 0,
    }),
    /** The result's text is a password: show it, and keep it nowhere. */
    createInvitation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:phone-link:create-invitation",
      tag: WS_METHODS.serverCreatePhoneInvitation,
    }),
    cancelInvitation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:phone-link:cancel-invitation",
      tag: WS_METHODS.serverCancelPhoneInvitation,
    }),
    removePhone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:phone-link:remove-phone",
      tag: WS_METHODS.serverRemovePhone,
    }),
    setRelay: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:phone-link:set-relay",
      tag: WS_METHODS.serverSetPhoneLinkRelay,
    }),
  };
}
