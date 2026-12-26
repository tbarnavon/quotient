import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
// Metro namespace imports evaluate unrelated React Native getters, including unavailable native modules.
import { AppState } from "react-native";
import { type M, getMessages, msg } from "gt-react-native";

import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  reportAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { apkUpdateClient } from "./apk-update";

export type AppUpdateCheckState =
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "restarting"
  | "current";

export interface AppUpdateClient {
  readonly isEnabled: boolean;
  readonly checkForUpdateAsync: () => Promise<{
    readonly isAvailable: boolean;
    readonly isRollBackToEmbedded: boolean;
  }>;
  readonly fetchUpdateAsync: () => Promise<{
    readonly isNew: boolean;
    readonly isRollBackToEmbedded: boolean;
  }>;
  readonly reloadAsync: () => Promise<void>;
  /** False keeps a check nobody asked for from downloading. Absent means it may. */
  readonly canDownloadAutomatically?: () => boolean;
  /** Whether installing needs no answer from the user, so it can happen in the background. */
  readonly installsSilently: () => boolean;
}

export interface AppUpdateEnvironment {
  readonly confirmInstallNow: (installsLater: boolean) => Promise<boolean>;
  readonly flushPendingWrites: () => Promise<void>;
  /** Re-check background state after flushing; exclude app-initiated handoffs such as image pickers. */
  readonly isSafeToRestartInBackground: () => Promise<boolean>;
  /** includeCurrent covers module-load backgrounding; omit after failure to prevent tight same-session retries. */
  readonly onNextBackground: (apply: () => void, includeCurrent: boolean) => void;
  readonly onForegroundStay: (apply: () => void) => void;
  readonly showInstallRefused: (message: string) => Promise<void>;
}

export interface AppUpdateDeferral {
  pendingInstall: boolean;
  installInProgress: boolean;
}

export function createAppUpdateDeferral(): AppUpdateDeferral {
  return { pendingInstall: false, installInProgress: false };
}

const appUpdateDeferral = createAppUpdateDeferral();

/** After a channel change, the other channel's download must not install. */
export function discardPendingAppUpdate(deferral: AppUpdateDeferral = appUpdateDeferral): void {
  if (!deferral.installInProgress) deferral.pendingInstall = false;
}

interface AppUpdateCheckOptions {
  readonly applyMode?: "background" | "immediate";
  readonly client?: AppUpdateClient;
  readonly deferral?: AppUpdateDeferral;
  readonly environment?: AppUpdateEnvironment;
  readonly onFailure?: (message: string) => void;
  readonly onStateChange?: (state: AppUpdateCheckState) => void;
}

interface AppUpdateCheckProgress {
  failure: string | undefined;
  state: AppUpdateCheckState | undefined;
}

interface AppUpdateCheckInFlight {
  readonly failureListeners: Set<NonNullable<AppUpdateCheckOptions["onFailure"]>>;
  readonly progress: AppUpdateCheckProgress;
  readonly promise: Promise<void>;
  readonly stateListeners: Set<NonNullable<AppUpdateCheckOptions["onStateChange"]>>;
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly reject: (cause: unknown) => void;
  readonly resolve: () => void;
}

const UPDATE_CHECK_UNAVAILABLE_ERROR_CODES = new Set([
  "ERR_NOT_AVAILABLE_IN_DEV_CLIENT",
  "ERR_UPDATES_DISABLED",
]);
let appUpdateCheckInFlight: AppUpdateCheckInFlight | undefined;

export function isAppUpdateCheckAvailable(
  client: Pick<AppUpdateClient, "isEnabled"> = apkUpdateClient,
) {
  return client.isEnabled && !(typeof __DEV__ !== "undefined" && __DEV__);
}

export async function runAppUpdateCheck(options: AppUpdateCheckOptions = {}): Promise<void> {
  const client = options.client ?? apkUpdateClient;
  if (!isAppUpdateCheckAvailable(client)) return;

  if (appUpdateCheckInFlight) {
    await observeAppUpdateCheck(appUpdateCheckInFlight, options);
    if (options.applyMode === "immediate") {
      const deferral = options.deferral ?? appUpdateDeferral;
      if (deferral.pendingInstall) {
        const environment = options.environment ?? defaultAppUpdateEnvironment;
        await installPendingAppUpdate(client, environment, deferral, options);
      }
    }
    return;
  }

  const progress: AppUpdateCheckProgress = {
    failure: undefined,
    state: undefined,
  };
  const failureListeners = new Set<NonNullable<AppUpdateCheckOptions["onFailure"]>>();
  const stateListeners = new Set<NonNullable<AppUpdateCheckOptions["onStateChange"]>>();
  if (options.onFailure) failureListeners.add(options.onFailure);
  if (options.onStateChange) stateListeners.add(options.onStateChange);

  const deferred = createDeferred();
  const inFlight: AppUpdateCheckInFlight = {
    failureListeners,
    progress,
    promise: deferred.promise,
    stateListeners,
  };
  // Publish the operation before any state listener can synchronously re-enter.
  appUpdateCheckInFlight = inFlight;

  const execution = performAppUpdateCheck(client, {
    applyMode: options.applyMode,
    deferral: options.deferral,
    environment: options.environment,
    onFailure: (message) => {
      progress.failure = message;
      notifyListeners(failureListeners, message);
    },
    onStateChange: (state) => {
      progress.state = state;
      notifyListeners(stateListeners, state);
    },
  });
  void execution.then(deferred.resolve, deferred.reject);

  try {
    await deferred.promise;
  } finally {
    if (appUpdateCheckInFlight === inFlight) {
      appUpdateCheckInFlight = undefined;
    }
  }
}

function createDeferred(): Deferred {
  let reject!: Deferred["reject"];
  let resolve!: Deferred["resolve"];
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = () => resolvePromise();
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function notifyListeners<A>(listeners: ReadonlySet<(value: A) => void>, value: A): void {
  // Snapshot listeners so reentrant subscribers receive only observeAppUpdateCheck's explicit replay.
  const snapshot = Array.from(listeners);
  for (const listener of snapshot) listener(value);
}

async function observeAppUpdateCheck(
  inFlight: AppUpdateCheckInFlight,
  options: AppUpdateCheckOptions,
): Promise<void> {
  const onFailure = options.onFailure;
  const onStateChange = options.onStateChange;

  if (onFailure) {
    inFlight.failureListeners.add(onFailure);
    if (inFlight.progress.failure) onFailure(inFlight.progress.failure);
  }
  if (onStateChange) {
    inFlight.stateListeners.add(onStateChange);
    if (inFlight.progress.state) onStateChange(inFlight.progress.state);
  }

  try {
    await inFlight.promise;
  } finally {
    if (onFailure) inFlight.failureListeners.delete(onFailure);
    if (onStateChange) inFlight.stateListeners.delete(onStateChange);
  }
}

async function performAppUpdateCheck(
  client: AppUpdateClient,
  options: AppUpdateCheckOptions,
): Promise<void> {
  const setState = options.onStateChange ?? (() => {});
  const environment = options.environment ?? defaultAppUpdateEnvironment;
  const deferral = options.deferral ?? appUpdateDeferral;

  if (options.applyMode === "immediate" && deferral.pendingInstall) {
    await installPendingAppUpdate(client, environment, deferral, options);
    return;
  }

  setState("checking");
  const check = await settlePromise(() => client.checkForUpdateAsync());
  if (check._tag === "Failure") {
    const m = await getMessages();
    reportUpdateFailure(check, m(msg("Could not check for updates.")), options.onFailure, m);
    setState("idle");
    return;
  }
  // Rollback directives report isAvailable: false and isRollBackToEmbedded: true; still drop the running OTA.
  if (!check.value.isAvailable && !check.value.isRollBackToEmbedded) {
    setState("current");
    return;
  }

  if (options.applyMode !== "immediate" && client.canDownloadAutomatically?.() === false) {
    setState("idle");
    return;
  }

  setState("downloading");
  const fetched = await settlePromise(() => client.fetchUpdateAsync());
  if (fetched._tag === "Failure") {
    const m = await getMessages();
    reportUpdateFailure(fetched, m(msg("Could not download the update.")), options.onFailure, m);
    setState("idle");
    return;
  }
  // isNew is always false for a rollback, so it cannot be the sole gate.
  if (!fetched.value.isNew && !fetched.value.isRollBackToEmbedded) {
    setState("current");
    return;
  }

  if (options.applyMode === "immediate" || fetched.value.isRollBackToEmbedded) {
    const outcome = await installAppUpdate(
      client,
      environment,
      deferral,
      options,
      options.applyMode === "immediate",
    );
    if (outcome === "flush-failed") {
      setState("ready");
      armDeferredAppUpdateInstall(client, environment, deferral);
    }
    return;
  }

  setState("ready");
  armDeferredAppUpdateInstall(client, environment, deferral);
}

type AppUpdateInstallOutcome = "installed" | "flush-failed" | "restart-failed";

/** Flush persistence and wait for backgrounding before restarting mounted native surfaces. */
async function installAppUpdate(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  options: AppUpdateCheckOptions,
  userRequested: boolean,
): Promise<AppUpdateInstallOutcome> {
  const m = await getMessages();
  if (deferral.installInProgress) return "installed";
  deferral.installInProgress = true;
  const setState = options.onStateChange ?? (() => {});
  setState("restarting");
  const flushed = await settlePromise(() => environment.flushPendingWrites());
  if (flushed._tag === "Failure") {
    reportUpdateFailure(flushed, m(msg("Could not save pending state.")), undefined, m);
    if (!userRequested) {
      deferral.installInProgress = false;
      return "flush-failed";
    }
  }
  const reloaded = await settlePromise(() => client.reloadAsync());
  if (reloaded._tag === "Failure") {
    reportUpdateFailure(
      reloaded,
      m(msg("Downloaded, but could not install the update.")),
      options.onFailure,
      m,
    );
    if (!options.onFailure) await announceRefusedInstall(environment, reloaded);
    setState("idle");
    deferral.installInProgress = false;
    return "restart-failed";
  }
  return "installed";
}

/**
 * A refused signature needs the user to reinstall, so it is said even when nobody asked for this install.
 * The native module does not offer that build again, so it is said once.
 */
async function announceRefusedInstall(
  environment: AppUpdateEnvironment,
  result: AtomCommandResult<unknown, unknown>,
): Promise<void> {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  if (!(error instanceof Error) || !("code" in error)) return;
  if (error.code !== "ERR_APP_UPDATE_SIGNATURE") return;
  await environment.showInstallRefused(error.message);
}

async function installPendingAppUpdate(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  options: AppUpdateCheckOptions,
): Promise<void> {
  const outcome = await installAppUpdate(client, environment, deferral, options, true);
  if (outcome === "restart-failed") {
    deferral.pendingInstall = false;
  }
}

function armDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
): void {
  if (deferral.pendingInstall) return;
  deferral.pendingInstall = true;
  const prompt = () => void promptDeferredAppUpdateInstall(client, environment, deferral);
  // Android will ask the user, which only works while the app is open.
  if (!client.installsSilently()) {
    prompt();
    return;
  }
  scheduleDeferredAppUpdateInstall(client, environment, deferral, true);
  environment.onForegroundStay(prompt);
}

async function promptDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
): Promise<void> {
  if (!deferral.pendingInstall || deferral.installInProgress) return;
  const installNow = await settlePromise(() => environment.confirmInstallNow(client.installsSilently()));
  if (installNow._tag !== "Success" || !installNow.value) return;
  // Backgrounding may already have started deferred restart while the alert was open; ignore stale acceptance.
  if (!deferral.pendingInstall || deferral.installInProgress) return;
  await installPendingAppUpdate(client, environment, deferral, {});
}

function scheduleDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
  includeCurrent: boolean,
): void {
  environment.onNextBackground(() => {
    void applyDeferredAppUpdateInstall(client, environment, deferral);
  }, includeCurrent);
}

async function applyDeferredAppUpdateInstall(
  client: AppUpdateClient,
  environment: AppUpdateEnvironment,
  deferral: AppUpdateDeferral,
): Promise<void> {
  const m = await getMessages();
  if (!deferral.pendingInstall || deferral.installInProgress) return;
  deferral.installInProgress = true;
  const flushed = await settlePromise(() => environment.flushPendingWrites());
  const safe = await settlePromise(() => environment.isSafeToRestartInBackground());
  if (flushed._tag === "Failure" || safe._tag !== "Success" || !safe.value) {
    if (flushed._tag === "Failure") {
      reportUpdateFailure(flushed, m(msg("Could not save pending state.")), undefined, m);
    }
    deferral.installInProgress = false;
    // Wait for a fresh background transition after failure to avoid same-session retry loops.
    scheduleDeferredAppUpdateInstall(client, environment, deferral, false);
    return;
  }
  const reloaded = await settlePromise(() => client.reloadAsync());
  if (reloaded._tag === "Failure") {
    reportUpdateFailure(
      reloaded,
      m(msg("Downloaded, but could not install the update.")),
      undefined,
      m,
    );
    await announceRefusedInstall(environment, reloaded);
    deferral.installInProgress = false;
    deferral.pendingInstall = false;
  }
}

async function defaultConfirmInstallNow(installsLater: boolean): Promise<boolean> {
  const m = await getMessages();
  const Dialog = await import("../../components/ui/Dialog");
  return new Promise<boolean>((resolve) => {
    Dialog.alert(
      m(msg("Update ready")),
      installsLater
        ? m(
            msg(
              "A new version has been downloaded and installs automatically the next time you leave the app. Install it now instead?",
            ),
          )
        : m(msg("A new version of Quotient has been downloaded. Install it now?")),
      [
        { onPress: () => resolve(false), style: "cancel", text: m(msg("Later")) },
        { onPress: () => resolve(true), text: m(msg("Install Now")) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

async function defaultShowInstallRefused(message: string): Promise<void> {
  const m = await getMessages();
  const Dialog = await import("../../components/ui/Dialog");
  Dialog.alert(m(msg("Downloaded, but could not install the update.")), message);
}

async function defaultFlushPendingWrites(): Promise<void> {
  const results = await Promise.allSettled([
    import("../../state/use-composer-drafts").then((drafts) => drafts.flushComposerDrafts()),
    import("../../state/thread-outbox").then((outbox) => outbox.flushThreadOutbox()),
  ]);
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

async function defaultIsSafeToRestartInBackground(): Promise<boolean> {
  const { isForegroundHandoffActive } = await import("../../lib/foreground-handoff");
  if (isForegroundHandoffActive()) return false;
  return AppState.currentState === "background";
}

function defaultOnNextBackground(apply: () => void, includeCurrent: boolean): void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "background") return;
    subscription.remove();
    apply();
  });
  if (includeCurrent && AppState.currentState === "background") {
    subscription.remove();
    apply();
  }
}

const DEFERRED_INSTALL_PROMPT_AFTER_MS = 30 * 60 * 1000;

/** iOS inactive blips, including the app switcher, leave this timer running. */
function defaultOnForegroundStay(apply: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    timer ??= setTimeout(() => {
      subscription.remove();
      apply();
    }, DEFERRED_INSTALL_PROMPT_AFTER_MS);
  };
  const disarm = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") arm();
    else if (state === "background") disarm();
  });
  if (AppState.currentState === "active") arm();
}

const defaultAppUpdateEnvironment: AppUpdateEnvironment = {
  confirmInstallNow: defaultConfirmInstallNow,
  flushPendingWrites: defaultFlushPendingWrites,
  isSafeToRestartInBackground: defaultIsSafeToRestartInBackground,
  onNextBackground: defaultOnNextBackground,
  onForegroundStay: defaultOnForegroundStay,
  showInstallRefused: defaultShowInstallRefused,
};

function reportUpdateFailure(
  result: AtomCommandResult<unknown, unknown>,
  fallback: string,
  onFailure: AppUpdateCheckOptions["onFailure"],
  m: M,
): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  if (isAppUpdateUnavailableError(error)) return;

  reportAtomCommandResult(result, { label: "app update check" });
  onFailure?.(error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : fallback);
}

function isAppUpdateUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = error.code;
  return typeof code === "string" && UPDATE_CHECK_UNAVAILABLE_ERROR_CODES.has(code);
}

const FOREGROUND_APP_UPDATE_RECHECK_AFTER_MS = 15 * 60 * 1000;

function shouldRecheckAppUpdateOnForeground(
  backgroundedAtMs: number | null,
  activeAtMs: number,
  pendingInstall: boolean,
): boolean {
  if (pendingInstall) return false;
  return (
    backgroundedAtMs !== null &&
    activeAtMs - backgroundedAtMs >= FOREGROUND_APP_UPDATE_RECHECK_AFTER_MS
  );
}

/**
 * App-lifetime update checks: one at launch, then again when the app returns
 * from a long stay in the background.
 */
export function installAppUpdateChecks(
  client: AppUpdateClient = apkUpdateClient,
  deferral: AppUpdateDeferral = appUpdateDeferral,
): () => void {
  if (!isAppUpdateCheckAvailable(client)) return () => undefined;
  void runAppUpdateCheck({ client, deferral });
  let backgroundedAtMs: number | null = null;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") {
      backgroundedAtMs = Date.now();
      return;
    }
    if (state !== "active") return;
    const shouldCheck = shouldRecheckAppUpdateOnForeground(
      backgroundedAtMs,
      Date.now(),
      deferral.pendingInstall,
    );
    backgroundedAtMs = null;
    if (shouldCheck) void runAppUpdateCheck({ client, deferral });
  });
  return () => subscription.remove();
}
