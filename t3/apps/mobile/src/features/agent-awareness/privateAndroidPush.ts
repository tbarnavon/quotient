import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { Atom } from "effect/reactivity";
import { AppState } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  environmentConnectedAtom,
  savedConnectionsByIdAtom,
} from "../../state/use-remote-environment-registry";
import { configurePrivateAndroidPush, supportsPrivateAndroidPush } from "./androidNotifications";
import {
  registerPrivateAndroidPush,
  removePrivatePushRelay,
  syncPrivatePushRelay,
  syncPushAnswers,
} from "./privatePushRegistration";

const channelId = "quotient-private-runs";

export async function enablePrivateAndroidPush(environmentId: EnvironmentId, channelName: string) {
  await Notifications.setNotificationChannelAsync(channelId, {
    name: channelName,
    importance: Notifications.AndroidImportance.HIGH,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
  });
  const current = await Notifications.getPermissionsAsync();
  const permission = current.granted ? current : await Notifications.requestPermissionsAsync();
  if (!permission.granted) return "permission-denied";
  const token = await Notifications.getDevicePushTokenAsync();
  if (token.type !== "android" || typeof token.data !== "string") return "failed";
  const registration = await registerPrivateAndroidPush(environmentId, {
    action: "enable",
    token: token.data,
  });
  if (!registration?.enabled) return "failed";
  await updatePushAnswers(environmentId).catch(() => undefined);
  return "enabled";
}

async function updatePushAnswers(environmentId: EnvironmentId) {
  const connection = appAtomRegistry.get(savedConnectionsByIdAtom)[environmentId];
  if (connection) await syncPushAnswers(environmentId, connection.httpBaseUrl);
}

const connectedAtom = Atom.make((get) =>
  Object.values(get(savedConnectionsByIdAtom))
    .filter((connection) => !connection.relayManaged)
    .map(({ environmentId }) => environmentId)
    .filter((id) => {
      if (!get(environmentConnectedAtom(id))) return false;
      const session = get(environmentSession.sessionStateAtom(id));
      return (
        sessionHasScope(session, AuthOrchestrationReadScope) &&
        sessionHasScope(session, AuthOrchestrationOperateScope)
      );
    }),
);

export function installPrivateAndroidPush(): () => void {
  if (!supportsPrivateAndroidPush()) return () => {};
  let disposed = false;
  let initialized = false;
  let connected = new Set<EnvironmentId>();
  let saved = new Set<EnvironmentId>();
  const sync = async (ids: Iterable<EnvironmentId>, observedToken?: string) => {
    const environments = [...ids];
    try {
      const { granted } = await Notifications.getPermissionsAsync();
      const token = granted
        ? (observedToken ?? (await Notifications.getDevicePushTokenAsync()).data)
        : null;
      if (disposed || (granted && typeof token !== "string")) return;
      await Promise.all([
        ...(typeof token === "string" ? [syncPrivatePushRelay(token, [...connected], saved)] : []),
        ...environments
          .filter((id) => saved.has(id))
          .map((id) =>
            registerPrivateAndroidPush(
              id,
              typeof token === "string" ? { action: "refresh", token } : { action: "disable" },
            ),
          ),
      ]);
      if (disposed || typeof token !== "string") return;
      await Promise.all(environments.filter((id) => saved.has(id)).map(updatePushAnswers));
    } catch {
      // Registration can retry on reconnect, token rotation, or the next foreground return.
    }
  };
  const update = () => {
    const currentSaved = new Set(
      Object.values(appAtomRegistry.get(savedConnectionsByIdAtom)).map(
        ({ environmentId }) => environmentId,
      ),
    );
    for (const id of saved) {
      if (!currentSaved.has(id)) {
        configurePrivateAndroidPush(id, false);
        void removePrivatePushRelay(id);
      }
    }
    saved = currentSaved;
    const currentConnected = new Set(appAtomRegistry.get(connectedAtom));
    const added = [...currentConnected].filter((id) => !connected.has(id));
    connected = currentConnected;
    if (AppState.currentState === "active" && (!initialized || added.length)) void sync(added);
    initialized = true;
  };
  const stopConnected = appAtomRegistry.subscribe(connectedAtom, update);
  const stopSaved = appAtomRegistry.subscribe(savedConnectionsByIdAtom, update);
  const tokenSubscription = Notifications.addPushTokenListener((token) => {
    if (token.type === "android" && typeof token.data === "string")
      void sync(connected, token.data);
  });
  const appSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") void sync(connected);
  });
  update();
  return () => {
    disposed = true;
    stopConnected();
    stopSaved();
    tokenSubscription.remove();
    appSubscription.remove();
  };
}
