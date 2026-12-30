import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";
import * as Result from "effect/Result";

import type { PreparedConnection } from "../connection/model.ts";
import { isAttachedTarget } from "../connection/routes.ts";
import type { IntroduceIO } from "../introduce.ts";
import type { createDeviceLinkEnvironmentAtoms } from "./deviceLink.ts";
import type { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import { type AtomCommandResult, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

/** The join's input and the invitation's answer are passwords: a failure is reported nowhere. */
const QUIET = { reportFailure: false, reportDefect: false };

const toResult = <A, E>(result: AtomCommandResult<A, E>) =>
  result._tag === "Success"
    ? Result.succeed(result.value)
    : Result.fail(squashAtomCommandFailure(result));

/** An introduction's calls, made with a client's own atoms. */
export function createIntroduceIO<E1, E2>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly deviceLink: ReturnType<typeof createDeviceLinkEnvironmentAtoms<never, E1>>;
  readonly peerLinks: ReturnType<typeof createPeerLinkEnvironmentAtoms<never, E2>>;
  /** The connection carrying each environment now. */
  readonly prepared: (environmentId: EnvironmentId) => Atom.Atom<Option.Option<PreparedConnection>>;
}): IntroduceIO {
  const { registry, deviceLink, peerLinks, prepared } = input;
  const statusAtom = (environmentId: EnvironmentId) =>
    deviceLink.status({ environmentId, input: {} });
  const listAtom = (environmentId: EnvironmentId) => peerLinks.list({ environmentId, input: {} });
  return {
    read: (environmentId) => {
      const status = registry.get(statusAtom(environmentId));
      const list = registry.get(listAtom(environmentId));
      const value = AsyncResult.value(status);
      return {
        status: value._tag === "Some" ? value.value : status._tag === "Failure" ? null : undefined,
        links: list._tag === "Success" ? list.value.links : null,
      };
    },
    watch: (environmentIds, changed) => {
      const stops = environmentIds.flatMap((environmentId) => [
        registry.subscribe(statusAtom(environmentId), changed, { immediate: true }),
        registry.subscribe(listAtom(environmentId), changed, { immediate: true }),
      ]);
      return () => {
        for (const stop of stops) stop();
      };
    },
    refreshLinks: (environmentId) => {
      registry.refresh(listAtom(environmentId));
      registry.refresh(peerLinks.names({ environmentId, input: {} }));
    },
    throughComputer: (environmentId) => {
      const connection = registry.get(prepared(environmentId));
      return Option.isSome(connection) && isAttachedTarget(connection.value.target);
    },
    createInvitation: async (environmentId) =>
      toResult(
        await runAtomCommand(
          registry,
          deviceLink.createInvitation,
          { environmentId, input: {} },
          QUIET,
        ),
      ),
    cancelInvitation: (environmentId, id) =>
      runAtomCommand(
        registry,
        deviceLink.cancelInvitation,
        { environmentId, input: { id } },
        QUIET,
      ),
    join: async (environmentId, joinInput) =>
      toResult(
        await runAtomCommand(registry, deviceLink.join, { environmentId, input: joinInput }, QUIET),
      ),
  };
}
