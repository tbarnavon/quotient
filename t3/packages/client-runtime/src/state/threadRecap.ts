import * as DateTime from "effect/DateTime";

import { threadTitleTextFromPrompt } from "../operations/threadTitle.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";
import { findLatestTaskList } from "./taskList.ts";

/** A shorter absence needs no reminder. */
const RECAP_AFTER_MS = 6 * 60 * 60_000;
const REQUEST_LENGTH = 200;

export type ThreadRecapOutcome = "needsYou" | "working" | "completed" | "failed" | "stopped";

export interface ThreadRecap {
  readonly request: string;
  readonly tasks: {
    readonly done: number;
    readonly total: number;
    readonly next: string | null;
  } | null;
  readonly outcome: ThreadRecapOutcome;
  /** When the last run ended; null while it goes on. */
  readonly endedAt: string | null;
}

/**
 * When the user last saw the thread. The visit watermark follows the thread's own updates, so a
 * quiet thread opened again only shows in `opens`.
 */
export function threadLastSeenAt(
  thread: Pick<EnvironmentThreadShell, "lastVisitedAt" | "opens"> | null,
): number | null {
  const visitedAt = thread?.lastVisitedAt == null ? 0 : Date.parse(thread.lastVisitedAt) || 0;
  return Math.max(visitedAt, thread?.opens?.openedAt ?? 0) || null;
}

/** Where a thread stood when the user comes back to it after hours away. No model is asked. */
export function resolveThreadRecap(input: {
  readonly projection: ThreadStructure | null;
  /** When the user last saw the thread, read before this opening counted as a visit. */
  readonly lastSeenAt: number | null;
  readonly openedAt: number;
}): ThreadRecap | null {
  const { projection, lastSeenAt, openedAt } = input;
  if (projection === null || lastSeenAt === null || openedAt - lastSeenAt < RECAP_AFTER_MS) {
    return null;
  }
  let request: ThreadStructure["messages"][number] | null = null;
  for (const message of projection.messages) {
    if (message.role !== "user" || message.createdBy !== "user" || !message.text.trim()) continue;
    if (
      request === null ||
      DateTime.toEpochMillis(message.createdAt) >= DateTime.toEpochMillis(request.createdAt)
    ) {
      request = message;
    }
  }
  // A new message means the user is back at work.
  if (request === null || DateTime.toEpochMillis(request.createdAt) > openedAt) return null;

  let run: ThreadStructure["runs"][number] | null = null;
  for (const candidate of projection.runs) {
    if (run === null || candidate.ordinal > run.ordinal) run = candidate;
  }
  if (run === null) return null;
  const outcome: ThreadRecapOutcome = projection.runtimeRequests.some(
    (pending) => pending.status === "pending",
  )
    ? "needsYou"
    : run.status === "completed"
      ? "completed"
      : run.status === "failed"
        ? "failed"
        : run.status === "interrupted" || run.status === "cancelled" || run.status === "rolled_back"
          ? "stopped"
          : "working";

  const list = findLatestTaskList(projection);
  const next = list?.steps.find((step) => step.status !== "completed")?.text ?? null;
  // Files and other references read as their names, not as links.
  const text = threadTitleTextFromPrompt(request.text);
  return {
    request: text.length > REQUEST_LENGTH ? `${text.slice(0, REQUEST_LENGTH).trimEnd()}…` : text,
    tasks:
      list === null
        ? null
        : {
            done: list.steps.filter((step) => step.status === "completed").length,
            total: list.steps.length,
            next,
          },
    outcome,
    endedAt:
      outcome === "working" || outcome === "needsYou" || run.completedAt === null
        ? null
        : DateTime.formatIso(run.completedAt),
  };
}
