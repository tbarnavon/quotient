import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2RunStatus,
  RunId,
} from "@t3tools/contracts";

import type { ThreadStructure } from "./models.ts";

export type TaskListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

const TASK_LIST_LIVE_RUN_STATUSES = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

// Snapshots do not load plans in run order, so the run ordinal decides which list is newest.
// The server never closes a todo list when its run ends, so a step of an ended run that was
// still running is shown as not started. A later turn can update a list an earlier run wrote;
// lists from older servers do not name that run, so they count as live while any run is.
export function findLatestTaskList(projection: ThreadStructure | null): TaskListPlan | null {
  if (projection === null) return null;
  const runOrdinals = new Map<RunId | null, number>(
    projection.runs.map((run) => [run.id, run.ordinal]),
  );
  let latest: TaskListPlan | null = null;
  for (const plan of projection.plans) {
    if (plan.kind !== "todo_list" || plan.status === "superseded") continue;
    if (
      latest === null ||
      (runOrdinals.get(plan.runId) ?? -1) >= (runOrdinals.get(latest.runId) ?? -1)
    ) {
      latest = plan;
    }
  }
  if (latest === null || latest.steps.length === 0) return null;
  const isLive = (run: { readonly status: OrchestrationV2RunStatus }) =>
    TASK_LIST_LIVE_RUN_STATUSES.has(run.status);
  const reporterId = latest.reportedByRunId ?? latest.runId;
  const reporter = projection.runs.find((run) => run.id === reporterId);
  if (reporter === undefined || isLive(reporter)) return latest;
  if (latest.reportedByRunId === undefined && projection.runs.some(isLive)) return latest;
  return {
    ...latest,
    steps: latest.steps.map((step) =>
      step.status === "running" ? { ...step, status: "pending" } : step,
    ),
  };
}
