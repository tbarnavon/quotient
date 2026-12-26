import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export function deriveSubagentElapsedMs(
  agent: {
    readonly status: OrchestrationV2Subagent["status"];
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  },
  nowMs: number,
): number | null {
  if (agent.startedAt === null) return null;
  const end = isOrchestrationV2WorkActive(agent.status)
    ? nowMs
    : agent.completedAt === null
      ? null
      : Date.parse(agent.completedAt);
  if (end === null) return null;
  const start = Date.parse(agent.startedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;
  if (durationMs < 10_000) return `${Math.round(durationMs / 100) / 10}s`;
  const totalSeconds = Math.round(durationMs / 1_000);
  // Choose the unit after rounding so 59.5 seconds never renders as "60s".
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || minutes > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** How long nothing new may arrive before a running turn or worker says how long it has been. */
const THINKING_QUIET_MS = 10_000;

/** The time spent thinking since `since`, or null while something arrived recently. */
export function deriveQuietThinkingMs(since: string | null, nowMs: number): number | null {
  if (since === null) return null;
  const quietMs = nowMs - Date.parse(since);
  return quietMs >= THINKING_QUIET_MS ? quietMs : null;
}

export interface ThinkingActivity {
  readonly item?: OrchestrationV2TurnItem | undefined;
  /** For entries that carry no turn item, such as a message. */
  readonly updatedAt?: string | undefined;
}

/**
 * When something visible last reached a running turn, from server timestamps, so it survives a
 * reload. Null while an approval or a question waits for the user: nothing is thinking then.
 */
export function deriveThinkingQuietSince(
  turnStartedAt: string | null,
  entries: Iterable<ThinkingActivity>,
): string | null {
  if (turnStartedAt === null) return null;
  let latest = turnStartedAt;
  let latestMs = Date.parse(turnStartedAt);
  for (const { item, updatedAt } of entries) {
    if (
      (item?.type === "approval_request" || item?.type === "user_input_request") &&
      isOrchestrationV2WorkActive(item.status)
    ) {
      return null;
    }
    // Reasoning without text is not shown, so it does not end the silence.
    if (item?.type === "reasoning" && !item.text?.trim() && !item.textOmitted) continue;
    const at = item?.updatedAt ? DateTime.formatIso(item.updatedAt) : updatedAt;
    if (at === undefined) continue;
    const atMs = Date.parse(at);
    if (atMs > latestMs) {
      latest = at;
      latestMs = atMs;
    }
  }
  return latest;
}

/**
 * The same for a worker's card, which changes when the provider updates the worker. An app-owned
 * worker runs in its own thread and leaves its card untouched while busy, so it claims nothing.
 */
export function deriveWorkerQuietSince(
  worker: Pick<OrchestrationV2Subagent, "status" | "origin" | "updatedAt" | "workflow">,
): string | null {
  return worker.status === "running" &&
    worker.origin === "provider_native" &&
    worker.workflow === undefined
    ? DateTime.formatIso(worker.updatedAt)
    : null;
}
