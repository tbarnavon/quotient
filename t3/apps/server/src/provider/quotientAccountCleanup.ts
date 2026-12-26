/**
 * Deleting a Claude account entry without signing out leaves its login on the Quotient server. The core cannot see
 * the app's entries, so it is told: which ones disappeared between two lists this server read, and once at startup
 * which ones settings.json names, so it can remove orphans. A missing, emptied or unreadable settings.json is not
 * a list: nothing is removed for it, and the next list only starts the comparison again.
 */
import { defaultInstanceIdForDriver, ProviderDriverKind, type ServerSettings } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const driver = ProviderDriverKind.make("quotientClaude");

const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      providerInstances: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Struct({ driver: Schema.String })),
      ),
    }),
  ),
);

type SettingsFile = {
  readonly providerInstances?: Readonly<Record<string, { readonly driver: string }>>;
};

const claudeIds = (entries: SettingsFile["providerInstances"]) =>
  Object.entries(entries ?? {}).flatMap(([id, entry]) => (entry.driver === driver ? [id] : []));

/**
 * Every Claude entry, from the settings in use and from the file itself: a file the server cannot fully decode makes
 * it fall back to defaults, which must not look like the other entries were deleted.
 */
export function claudeEntries(
  settings: Pick<ServerSettings, "providerInstances">,
  file: SettingsFile,
): ReadonlyArray<string> {
  return [
    ...new Set<string>([
      defaultInstanceIdForDriver(driver),
      ...claudeIds(settings.providerInstances),
      ...claudeIds(file.providerInstances),
    ]),
  ].toSorted();
}

export interface CleanupState {
  /** The startup list was taken, or could not be. */
  readonly started: boolean;
  /** The last list read, to compare the next one with. */
  readonly seen: ReadonlyArray<string> | undefined;
  /** What the file named at startup, until the core has it. */
  readonly named: ReadonlyArray<string> | undefined;
  /** Entries that disappeared, until the core has them. */
  readonly removed: ReadonlyArray<string>;
}

export const initialCleanupState: CleanupState = {
  started: false,
  seen: undefined,
  named: undefined,
  removed: [],
};

/** `list` is undefined when settings.json is missing, emptied or unreadable. */
export function observeEntries(
  state: CleanupState,
  list:
    | { readonly entries: ReadonlyArray<string>; readonly named: ReadonlyArray<string> }
    | undefined,
): CleanupState {
  if (list === undefined) return { ...initialCleanupState, started: true };
  const present = new Set(list.entries);
  return {
    started: true,
    seen: list.entries,
    named: state.started ? state.named : list.named,
    removed: [...new Set([...state.removed, ...(state.seen ?? [])])].filter(
      (id) => !present.has(id),
    ),
  };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const settings = yield* ServerSettingsModule.ServerSettingsService;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const state = yield* Ref.make(initialCleanupState);
    const lock = yield* Semaphore.make(1);

    const read = Effect.gen(function* () {
      const contents = yield* fileSystem.readFileString(config.settingsPath);
      // The server never writes an empty object: someone reset the file.
      if (contents.replace(/\s/g, "") === "{}") return undefined;
      const file = yield* decodeFile(contents);
      return {
        entries: claudeEntries(yield* settings.getSettings, file),
        named: claudeIds(file.providerInstances),
      };
    }).pipe(Effect.orElseSucceed(() => undefined));

    const report = Effect.gen(function* () {
      const list = yield* read;
      if (list === undefined) {
        yield* Effect.logInfo(
          "No deleted Claude accounts removed: settings.json is missing, empty or unreadable.",
        );
      }
      const next = observeEntries(yield* Ref.get(state), list);
      yield* Ref.set(state, next);
      const { seen, named, removed } = next;
      if (seen === undefined || (named === undefined && removed.length === 0)) return;
      const core = (yield* registry.listInstances).find(
        (instance) => instance.enabled && instance.reportQuotientClaudeEntries !== undefined,
      );
      if (core === undefined) return;
      if (named !== undefined) {
        yield* core.reportQuotientClaudeEntries!({ instances: seen, named });
        yield* Ref.update(state, (current) => ({ ...current, named: undefined }));
      }
      if (removed.length > 0) {
        yield* core.reportQuotientClaudeEntries!({ instances: seen, removed });
        yield* Ref.update(state, (current) => ({ ...current, removed: [] }));
      }
    }).pipe(lock.withPermits(1));

    const logged = report.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check for deleted Claude accounts.", { cause }),
      ),
    );

    // The core may not answer yet at startup.
    const once = report.pipe(
      Effect.retry({ times: 5, schedule: Schedule.spaced(Duration.seconds(30)) }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check for deleted Claude accounts.", { cause }),
      ),
    );
    yield* once.pipe(Effect.forkScoped);
    yield* settings.streamChanges.pipe(
      Stream.runForEach(() => logged),
      Effect.forkScoped,
    );
  }),
);
