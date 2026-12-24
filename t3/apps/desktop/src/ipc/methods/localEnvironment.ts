import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { FetchHttpClient } from "effect/http";
import * as Option from "effect/Option";
import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import { dockerLocal } from "../../backend/DockerLocal.ts";
import { ElectronDialog } from "../../electron/ElectronDialog.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import { ElectronSafeStorage } from "../../electron/ElectronSafeStorage.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getLocalEnvironmentEnabled = makeSyncIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.localEnvironment.getEnabled")(function* () {
    return !!dockerLocal.session;
  }),
});

export const changeDockerLocal = Effect.fn("desktop.docker.change")(function* (
  enabled: boolean,
  restore = false,
) {
  if (!enabled && !dockerLocal.session) {
    dockerLocal.cancel();
    return;
  }
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const storage = yield* ElectronSafeStorage;
  const dialog = yield* ElectronDialog;
  const windows = yield* ElectronWindow;
  yield* Effect.promise(() =>
    dockerLocal.change(
      {
        root: environment.path.join(environment.stateDir, "docker-local"),
        source: environment.path.join(environment.resourcesPath, "quotient-local"),

        encrypt: async (value) => {
          if (!(await Effect.runPromise(storage.isEncryptionAvailable))) throw Error();
          return Effect.runPromise(storage.encryptString(value));
        },
        decrypt: (data) => Effect.runPromise(storage.decryptString(data)),
        pick: (folder) =>
          Effect.runPromise(
            Effect.gen(function* () {
              return Option.getOrNull(
                yield* dialog.pickFolder({
                  owner: yield* windows.focusedMainOrFirst,
                  defaultPath: Option.some(folder),
                }),
              );
            }),
          ),
        exchange: async (httpBaseUrl, credential) =>
          (
            await Effect.runPromise(
              bootstrapRemoteBearerSession({ httpBaseUrl, credential }).pipe(
                Effect.provide(FetchHttpClient.layer),
              ),
            )
          ).access_token,
        persist: async (value) => {
          await Effect.runPromise(settings.setLocalEnvironmentEnabled(value));
        },
      },
      enabled,
      restore,
    ),
  );
});

export const getLocalEnvironmentStatus = makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_STATUS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Struct({ phase: Schema.String, failure: Schema.String, detail: Schema.String }),
  handler: () =>
    Effect.sync(() => ({
      phase: dockerLocal.phase,
      failure: dockerLocal.failure,
      detail: dockerLocal.detail,
    })),
});

export const setLocalEnvironmentEnabled = makeIpcMethod({
  channel: IpcChannels.SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: (enabled) => changeDockerLocal(enabled),
});

// A background service sharing this app's T3 home records its environment ID in the same state dir.
export const getHostEnvironmentId = makeIpcMethod({
  channel: IpcChannels.GET_HOST_ENVIRONMENT_ID_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.localEnvironment.getHostEnvironmentId")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const contents = yield* fileSystem
      .readFileString(environment.path.join(environment.stateDir, "environment-id"))
      .pipe(Effect.orElseSucceed(() => ""));
    return contents.trim() || null;
  }),
});
