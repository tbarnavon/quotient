import { useAtomValue } from "@effect/atom-react";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
} from "@t3tools/contracts/relay";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages } from "gt-react-native";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { entryLinkAddress, forgetUnusedLink } from "../../connection/quotientLink";
import { quotientLinkNative } from "../../connection/quotientLinkNative";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  connectPairingUrl as connectPairingUrlAtom,
  updateBearerConnection,
} from "../../connection/onboarding";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { relayManagedEnvironmentIds } from "./environmentSections";
import {
  configurePrivateAndroidPush,
  supportsPrivateAndroidPush,
} from "../agent-awareness/androidNotifications";
import { registerPrivateAndroidPush } from "../agent-awareness/privatePushRegistration";

export interface RelayEnvironmentView {
  readonly environment: RelayClientEnvironmentRecord;
  readonly availability: "checking" | "online" | "offline" | "error";
  readonly status: RelayEnvironmentStatusResponse | null;
  readonly error: string | null;
  readonly traceId: string | null;
}

export function useConnectionController() {
  const messages = useMessages();
  const connectedEnvironments = useWorkspaceEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const connectPairingUrlMutation = useAtomCommand(connectPairingUrlAtom, {
    reportFailure: false,
  });
  const updateBearer = useAtomCommand(updateBearerConnection, { reportFailure: false });
  const registerEnvironment = useAtomCommand(environmentCatalog.register, "environment register");
  const removeEnvironmentMutation = useAtomCommand(environmentCatalog.remove, "environment remove");
  const setEnvironmentEnabledMutation = useAtomCommand(
    environmentCatalog.setEnabled,
    "environment toggle",
  );
  const setEnvironmentPinnedMutation = useAtomCommand(
    environmentCatalog.setPinned,
    "environment pin",
  );
  const refreshRelayEnvironments = useAtomCommand(
    relayEnvironmentDiscovery.refresh,
    "relay environment refresh",
  );

  const registeredIds = useMemo(
    () => relayManagedEnvironmentIds(connectedEnvironments),
    [connectedEnvironments],
  );
  const relayEnvironments = useMemo<ReadonlyArray<RelayEnvironmentView>>(
    () =>
      [...discovery.environments.values()].map((entry) => ({
        environment: entry.environment,
        availability: entry.availability,
        status: Option.getOrNull(entry.status),
        error: errorDisplayMessage(Option.getOrNull(entry.error), messages),
        traceId: Option.getOrNull(entry.error)?.traceId ?? null,
      })),
    [discovery.environments, messages],
  );
  const availableRelayEnvironments = useMemo(
    () => relayEnvironments.filter((entry) => !registeredIds.has(entry.environment.environmentId)),
    [registeredIds, relayEnvironments],
  );

  const connectPairingUrl = (pairingUrl: string, expectedEnvironmentId?: EnvironmentId) =>
    connectPairingUrlMutation({
      pairingUrl,
      ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
    });
  const connectRelayEnvironment = (environment: RelayClientEnvironmentRecord) =>
    registerEnvironment(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: environment.environmentId,
          label: environment.label,
        }),
      }),
    );
  const removeEnvironment = async (environmentId: EnvironmentId) => {
    if (supportsPrivateAndroidPush()) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      configurePrivateAndroidPush(environmentId, false);
      const deadline = new Promise<void>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      try {
        await Promise.race([
          registerPrivateAndroidPush(environmentId, { action: "disable" }, controller.signal),
          deadline,
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    const link = entryLinkAddress(
      appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId),
    );
    const result = await removeEnvironmentMutation(environmentId);
    if (link !== null && AsyncResult.isSuccess(result)) {
      // The computer keeps listing this phone until it is removed there too.
      await forgetUnusedLink(
        quotientLinkNative,
        link,
        appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.values(),
      ).catch(() => undefined);
    }
    return result;
  };
  const setEnvironmentEnabled = (environmentId: EnvironmentId, enabled: boolean) =>
    setEnvironmentEnabledMutation({ environmentId, enabled });
  const setEnvironmentPinned = (environmentId: EnvironmentId, pinned: boolean) =>
    setEnvironmentPinnedMutation({ environmentId, pinned });
  const updateEnvironment = (
    environmentId: EnvironmentId,
    updates: { readonly displayUrl: string },
  ) =>
    updateBearer({
      environmentId,
      httpBaseUrl: updates.displayUrl,
    });

  return {
    connectedEnvironments,
    relayEnvironments,
    availableRelayEnvironments,
    relayDiscovery: {
      isRefreshing: discovery.refreshing,
      isOffline: discovery.offline,
      error: errorDisplayMessage(Option.getOrNull(discovery.error), messages),
      errorTraceId: Option.getOrNull(discovery.error)?.traceId ?? null,
    },
    connectPairingUrl,
    connectRelayEnvironment,
    removeEnvironment,
    setEnvironmentEnabled,
    setEnvironmentPinned,
    updateEnvironment,
    refreshRelayEnvironments,
  };
}
