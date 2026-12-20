import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type PrivateAndroidPushInput } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { configurePrivateAndroidPush } from "./androidNotifications";

const command = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "private-android-push.registration",
  tag: WS_METHODS.serverPrivateAndroidPush,
});
const registrations = new Map<EnvironmentId, Promise<unknown>>();

export async function registerPrivateAndroidPush(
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
    if (input.action !== "status") configurePrivateAndroidPush(environmentId, result.value.enabled);
    return result.value;
  })();
  registrations.set(environmentId, next);
  try {
    return await next;
  } finally {
    if (registrations.get(environmentId) === next) registrations.delete(environmentId);
  }
}
