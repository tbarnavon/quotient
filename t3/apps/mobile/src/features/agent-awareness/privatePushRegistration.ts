import * as Base64Url from "effect/encoding/Base64Url";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type PrivateAndroidPushInput } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  configurePrivateAndroidPush,
  privatePushRelayUrl,
  relayPushRegistrations,
  setPushAnswers,
  setRelayPushRegistration,
  supportsPushAnswers,
} from "./androidNotifications";
import { makePushRelay, pushRoute, RelayDeviceGone, type PushStatus } from "./privatePushRelay";

const command = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "private-android-push.registration",
  tag: WS_METHODS.serverPrivateAndroidPush,
});
const registrations = new Map<EnvironmentId, Promise<unknown>>();

async function registrationRpc(
  environmentId: EnvironmentId,
  input: PrivateAndroidPushInput,
  signal?: AbortSignal,
) {
  const pending = registrations.get(environmentId);
  const next = (async () => {
    await pending?.catch(() => undefined);
    if (input.action === "disable") configurePrivateAndroidPush(environmentId, false);
    if (signal?.aborted) return null;
    const result = await runAtomCommand(
      appAtomRegistry,
      command,
      { environmentId, input },
      { reportFailure: false, reportDefect: false, signal },
    );
    if (!AsyncResult.isSuccess(result)) return null;
    if (input.action !== "status" && input.action !== "enableRelay" && input.action !== "answers")
      configurePrivateAndroidPush(environmentId, result.value.enabled);
    return result.value;
  })();
  registrations.set(environmentId, next);
  try {
    return await next;
  } finally {
    if (registrations.get(environmentId) === next) registrations.delete(environmentId);
  }
}

const deviceStorageKey = "quotient.push-relay.device";
const removalsStorageKey = "quotient.push-relay.removals";
const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

async function relayRequest(method: string, path: string, key?: string, token?: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(privatePushRelayUrl + path, {
      method,
      signal: controller.signal,
      redirect: "error",
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(token ? { "Content-Type": "application/json" } : {}),
      },
      ...(token ? { body: JSON.stringify({ token }) } : {}),
    });
    if (response.status === 401) throw new RelayDeviceGone();
    if (response.status === 404 && method === "DELETE") return null;
    if (response.status === 204) return null;
    if (response.status !== 201) throw new Error("Push relay request failed");
    const { id, key: secret } = await response.json();
    if (typeof id !== "string" || typeof secret !== "string") {
      throw new Error("Invalid push relay registration");
    }
    return { id, key: secret };
  } finally {
    clearTimeout(timeout);
  }
}

async function newRegistration(path: string, key?: string, token?: string) {
  const registration = await relayRequest("POST", path, key, token);
  if (!registration) throw new Error("Missing push relay registration");
  return registration;
}

async function pendingRemovals(deviceId: string): Promise<string[]> {
  const value = await SecureStore.getItemAsync(removalsStorageKey, secureOptions);
  if (!value) return [];
  const stored = JSON.parse(value);
  return stored.deviceId === deviceId ? stored.senders : [];
}

function saveRemovals(deviceId: string, senders: string[]) {
  return SecureStore.setItemAsync(removalsStorageKey, JSON.stringify({ deviceId, senders }), secureOptions);
}

async function flushRemovals(device: { id: string; key: string }, senders: string[]) {
  while (senders.length) {
    await relayRequest("DELETE", "/v1/senders/" + encodeURIComponent(senders[0]!), device.key);
    senders.shift();
    await saveRemovals(device.id, senders);
  }
}

const relay = privatePushRelayUrl ? makePushRelay({
  loadDevice: async () => {
    const stored = await SecureStore.getItemAsync(deviceStorageKey, secureOptions);
    if (!stored) return null;
    const { url, id, key } = JSON.parse(stored);
    return url === privatePushRelayUrl && typeof id === "string" && typeof key === "string"
      ? { id, key }
      : null;
  },
  saveDevice: (device) => SecureStore.setItemAsync(
    deviceStorageKey, JSON.stringify({ url: privatePushRelayUrl, ...device }), secureOptions,
  ),
  registerDevice: (token) => newRegistration("/v1/devices", undefined, token),
  refreshDevice: async (device, token) => {
    await relayRequest("PUT", "/v1/device", device.key, token);
    await flushRemovals(device, await pendingRemovals(device.id)).catch((error) => {
      if (error instanceof RelayDeviceGone) throw error;
    });
  },
  createSender: (device) => newRegistration("/v1/senders", device.key),
  deleteSender: async (device, sender) => {
    const senders = [...new Set([sender, ...await pendingRemovals(device.id)])];
    await saveRemovals(device.id, senders);
    await flushRemovals(device, senders);
  },
  registrations: relayPushRegistrations,
  setRegistration: (id, registration, key) => {
    setRelayPushRegistration(id, registration, key);
    if (registration) configurePrivateAndroidPush(id, true);
  },
  newAlertKey: async () => Base64Url.encode(await Crypto.getRandomBytesAsync(32)),
  handOver: async (id, sender, alertKey) => {
    const environment = id as EnvironmentId;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const status = await registrationRpc(environment, { action: "status" }, controller.signal);
      if (pushRoute(status, privatePushRelayUrl) !== "relay") return false;
      const result = await registrationRpc(environment, {
        action: "enableRelay", senderId: sender.id, senderKey: sender.key, alertKey,
      }, controller.signal);
      return result?.enabled === true;
    } finally {
      clearTimeout(timeout);
    }
  },
}) : null;

function appStatus(status: PushStatus | null) {
  return status ? { ...status, available: pushRoute(status, privatePushRelayUrl) !== null } : null;
}

export async function registerPrivateAndroidPush(
  environmentId: EnvironmentId,
  input: PrivateAndroidPushInput,
  signal?: AbortSignal,
) {
  if (input.action === "enable") {
    const status = await registrationRpc(environmentId, { action: "status" }, signal);
    const route = pushRoute(status, privatePushRelayUrl);
    if (!route) return null;
    if (route === "relay" && relay) {
      const enabled = await relay.enable(environmentId, input.token);
      return { available: true, enabled };
    }
    const result = await registrationRpc(environmentId, input, signal);
    if (result?.enabled) await relay?.disable(environmentId);
    return appStatus(result);
  }
  if (input.action === "disable") {
    configurePrivateAndroidPush(environmentId, false);
    // Unpairing has its own RPC deadline. Relay cleanup can finish in the background.
    const cleanup = removePrivatePushRelay(environmentId);
    const result = await registrationRpc(environmentId, input, signal);
    if (!signal) await cleanup;
    return appStatus(result);
  }
  if (input.action === "refresh" && relayPushRegistrations()[environmentId]) return null;
  return appStatus(await registrationRpc(environmentId, input, signal));
}

/** Gives the server a fresh key for answers from notifications, once its alerts are on. */
export async function syncPushAnswers(environmentId: EnvironmentId, url: string) {
  if (!supportsPushAnswers) return;
  const status = await registrationRpc(environmentId, { action: "status" });
  if (!status) return;
  // Older servers do not know the action.
  if (!status.enabled || !status.answers) return setPushAnswers(environmentId, null);
  const key = Base64Url.encode(await Crypto.getRandomBytesAsync(32));
  const result = await registrationRpc(environmentId, { action: "answers", key });
  if (result?.enabled) setPushAnswers(environmentId, { url, key });
}

export async function removePrivatePushRelay(environmentId: EnvironmentId) {
  await relay?.disable(environmentId).catch(() => undefined);
}

export async function syncPrivatePushRelay(
  token: string,
  connected: readonly EnvironmentId[],
  saved: ReadonlySet<EnvironmentId>,
) {
  await relay?.sync(token, connected, saved);
}
