import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export type AutoResumeSettings = Pick<ServerSettings, "autoResumeLimitedThreads"> &
  Partial<Pick<ServerSettings, "projectSettingsOverrides">>;

/** Whether threads of this project resume at their reset; a project's own choice wins. */
export function autoResumesLimitedThreads(
  settings: AutoResumeSettings,
  projectId: ProjectId | null,
): boolean {
  const own =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides?.[projectId]?.autoResumeLimitedThreads;
  return own ?? settings.autoResumeLimitedThreads;
}

/** Whether any project may resume, so the candidate query must return unarmed threads. */
export function anyAutoResume(settings: AutoResumeSettings): boolean {
  return (
    settings.autoResumeLimitedThreads ||
    Object.values(settings.projectSettingsOverrides ?? {}).some(
      (entry) => entry.autoResumeLimitedThreads === true,
    )
  );
}

/** Whether an account signed in after a run hit its limit. That run's limit may be another account's. */
export function signedInSince(signedInAt: string | undefined, failedAt: DateTime.Utc): boolean {
  return signedInAt !== undefined && Date.parse(signedInAt) > DateTime.toEpochMillis(failedAt);
}

/** Whether a snooze still holds. One that only waits for the limit's reset ends with the limit. */
export function snoozedPast(
  snoozedUntil: DateTime.Utc | null | undefined,
  nowMs: number,
  lifted: { readonly snooze?: boolean | undefined; readonly resetAt: string } | null,
): boolean {
  if (snoozedUntil == null) return false;
  const untilMs = DateTime.toEpochMillis(snoozedUntil);
  if (lifted?.snooze === true && untilMs === Date.parse(lifted.resetAt)) return false;
  return untilMs > nowMs;
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  signedInAt?: string,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  const early =
    resetMs > nowMs && signedInSince(signedInAt, thread.latestRunCompletedAt ?? thread.updatedAt);
  if (
    !recovery.autoResume ||
    (resetMs > nowMs && !early) ||
    snoozedPast(thread.snoozedUntil, nowMs, early ? recovery : null)
  )
    return null;
  // Its own identity, so a refused early attempt leaves the one at the reset free to run.
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}${early ? `:${signedInAt}` : ""}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    ...(early ? { usageLimitSignedInAt: signedInAt! } : {}),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
