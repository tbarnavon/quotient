import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { linkedByStatus } from "@t3tools/client-runtime/introduce";
import { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import { AuthAccessReadScope, type DeviceLinkStatus, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { deviceLinkEnvironment } from "./deviceLink";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironmentIdentities, useEnvironments } from "./environments";
import { environmentPresentations } from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

/** Each environment's link list as the settings list loads it, in the order of the ids. */
export const peerLinkListsAtom = environmentAtomList("peer-links:lists", (environmentId) =>
  peerLinkEnvironment.list({ environmentId, input: {} }),
);

const deviceLinkStatusesAtom = environmentAtomList("peer-links:device-links", (environmentId) =>
  deviceLinkEnvironment.status({ environmentId, input: {} }),
);

/**
 * Each environment's device link status, pushed by its server. A link list that lacks a computer
 * the status says is linked is read again, so a link made meanwhile shows by itself.
 */
export function useDeviceLinkStatuses(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyMap<EnvironmentId, DeviceLinkStatus> {
  const key = environmentIdsKey(environmentIds);
  const statuses = useAtomValue(deviceLinkStatusesAtom(key));
  const lists = useAtomValue(peerLinkListsAtom(key));
  const registry = useContext(RegistryContext);
  const byId = new Map<EnvironmentId, DeviceLinkStatus>();
  const behind: Array<string> = [];
  environmentIds.forEach((environmentId, index) => {
    const status = statuses[index];
    if (status?._tag !== "Success") return;
    byId.set(environmentId, status.value);
    const list = lists[index];
    if (list?._tag !== "Success") return;
    for (const linked of linkedByStatus(status.value)) {
      if (list.value.links.every((link) => link.environmentId !== linked)) {
        behind.push(`${environmentId} ${linked}`);
      }
    }
  });
  const behindKey = behind.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a link the server made on its own is not pushed, its device status is
  useEffect(() => {
    if (behindKey === "") return;
    for (const environmentId of new Set(behindKey.split("\n").map((line) => line.split(" ")[0]!))) {
      registry.refresh(
        peerLinkEnvironment.list({ environmentId: environmentId as EnvironmentId, input: {} }),
      );
    }
  }, [behindKey, registry]);
  return byId;
}

/** Whether `environmentId` offers links, so its threads may name another machine. */
export const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(get(environmentPresentations.serverConfigsAtom).get(environmentId)),
  ).pipe(Atom.withLabel(`peer-links:offered:${environmentId}`)),
);

const offersNoLinksAtom = Atom.make(false).pipe(Atom.withLabel("peer-links:offered:none"));

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted?: EnvironmentId,
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? offersNoLinksAtom : offersLinkedEnvironmentsAtom(environmentId),
  );
  const identities = useEnvironmentIdentities();
  const links = useEnvironmentQuery(
    offered && environmentId !== null
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const registry = useContext(RegistryContext);
  const queried = offered ? environmentId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this client are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (queried === null || wanted === undefined) return;
    peerLinkEnvironment.refreshNamesLacking(registry, queried, [wanted]);
  }, [registry, queried, wanted]);
  return linkedEnvironmentNames({
    links: offered ? (links.data?.links ?? []) : [],
    environments: identities,
  });
}

export function usePeerLinkHosts() {
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      offersLinkedEnvironments(environment.serverConfig),
  );
  const readable = useEnvironmentsWithScope(supported, AuthAccessReadScope);
  return supported.filter((environment) => readable.has(environment.environmentId));
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their T3 Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discoverIfUnasked = useEffectEvent(() => {
    if (discovery.environments.size === 0 && !discovery.refreshing) void refreshDiscovery();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discovery follows the picker's visibility, which a card's mount or a dialog's open sets
  useEffect(() => {
    if (enabled) discoverIfUnasked();
  }, [enabled]);
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    connect: discovery.environments,
  });
}
