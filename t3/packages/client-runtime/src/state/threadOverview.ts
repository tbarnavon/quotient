import { isThreadWorking } from "./threadInbox.ts";
import type { EnvironmentThreadShell } from "./models.ts";

const RECENTLY_FINISHED_MS = 24 * 60 * 60_000;

export interface ThreadOverview {
  readonly needsYou: ReadonlyArray<EnvironmentThreadShell>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  /** Ended within the last day, whatever the outcome. */
  readonly finished: ReadonlyArray<EnvironmentThreadShell>;
}

function needsUser(thread: EnvironmentThreadShell): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0
  );
}

const time = (value: string | null | undefined) => (value == null ? 0 : Date.parse(value) || 0);

/** Every chat that is going on, by what it asks of the user. */
export function groupThreadOverview(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  nowMs: number,
): ThreadOverview {
  const needsYou: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const finished: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    // A subagent shows through the chat that started it.
    if (thread.lineage.relationshipToParent === "subagent") continue;
    if (needsUser(thread)) needsYou.push(thread);
    else if (isThreadWorking(thread)) working.push(thread);
    else if (nowMs - time(thread.latestRun?.completedAt) < RECENTLY_FINISHED_MS)
      finished.push(thread);
  }
  // By start rather than last update, so rows do not swap places while agents write.
  const byStart = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
    time(right.latestRun?.requestedAt) - time(left.latestRun?.requestedAt) ||
    left.id.localeCompare(right.id);
  return {
    needsYou: needsYou.sort(byStart),
    working: working.sort(byStart),
    finished: finished.sort(
      (left, right) =>
        time(right.latestRun?.completedAt) - time(left.latestRun?.completedAt) ||
        left.id.localeCompare(right.id),
    ),
  };
}
