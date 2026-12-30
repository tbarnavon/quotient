import {
  type IntroduceEnd,
  introduceEnvironments,
  type IntroduceOutcome,
  type IntroduceStep,
} from "@t3tools/client-runtime/introduce";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createIntroduceIO } from "@t3tools/client-runtime/state/introduce";
import { AuthAccessWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { appAtomRegistry } from "./atom-registry";
import { deviceLinkEnvironment } from "./deviceLink";
import { useEnvironments } from "./environments";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentSession, useEnvironmentsWithScope } from "./session";

const introduceIO = createIntroduceIO({
  registry: appAtomRegistry,
  deviceLink: deviceLinkEnvironment,
  peerLinks: peerLinkEnvironment,
  prepared: environmentSession.preparedConnectionValueAtom,
});

/**
 * Introduces two of this app's computers to each other, so they link both ways. `end` says what
 * the app knows of one, and `introduceBlock` on two of them why it could not.
 */
export function useIntroduce() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const end = (environmentId: EnvironmentId, label = ""): IntroduceEnd => {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    return {
      environmentId,
      label: environment?.label ?? label,
      connected: environment?.connection.phase === "connected",
      writable: writable.has(environmentId),
      offersLinks: offersLinkedEnvironments(environment?.serverConfig),
    };
  };
  const introduce = (
    ends: readonly [IntroduceEnd, IntroduceEnd],
    onStep?: (step: IntroduceStep) => void,
  ): Promise<IntroduceOutcome> =>
    introduceEnvironments({
      ends,
      io: introduceIO,
      resolve: m,
      ...(onStep === undefined ? {} : { onStep }),
    });
  return { end, introduce };
}
