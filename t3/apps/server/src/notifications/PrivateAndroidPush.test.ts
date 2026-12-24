import {
  EventId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  nextUsageLevel,
  privatePushData,
  privatePushJob,
  quotaNotification,
} from "./PrivateAndroidPush.ts";

const threadId = ThreadId.make("thread-id");
const runId = RunId.make("run-id");
const requestId = RuntimeRequestId.make("request-id");
const finishedAt = DateTime.makeUnsafe("2026-01-01T10:00:00Z");
const resetAt = "2026-01-01T11:00:00.000Z";
const base = { id: EventId.make("event-id"), threadId, runId, occurredAt: finishedAt };

it("keeps an approval push scoped to the exact pending request and excludes its contents", () => {
  const approval = {
    ...base,
    type: "runtime-request.updated",
    payload: {
      id: requestId,
      status: "pending",
      kind: "permission",
      createdAt: finishedAt,
      responseCapability: { type: "live" },
      feedback: "sensitive operation",
    },
  } as OrchestrationV2DomainEvent;
  const job = privatePushJob(approval);
  expect(job?.request_id).toBe(requestId);
  expect(privatePushData(job!, "pairing-id")).toEqual({
    t3_kind: "quotient_private_push",
    eventId: "approval:request-id",
    kind: "approval",
    environmentId: "pairing-id",
    threadId,
    requestId,
  });
  if (approval.type !== "runtime-request.updated") throw new Error("Expected approval event");
  expect(
    privatePushJob({ ...approval, payload: { ...approval.payload, status: "resolved" } }),
  ).toBeNull();
  expect(
    privatePushJob({ ...approval, payload: { ...approval.payload, kind: "user_input" } }),
  ).toBeNull();
});

it("uses the original completion timestamp to deduplicate later updates and skips delegated runs", () => {
  const event = {
    ...base,
    type: "run.updated",
    payload: { id: runId, status: "completed", completedAt: finishedAt, startedAt: finishedAt },
  } as OrchestrationV2DomainEvent;
  const job = privatePushJob(event);
  expect(job?.kind).toBe("completed");
  expect(privatePushJob({ ...event, occurredAt: DateTime.makeUnsafe(resetAt) })).toEqual(job);
  expect(privatePushJob({ ...event, cleanup: true })).toBeNull();
  if (event.type !== "run.updated") throw new Error("Expected run event");
  expect(
    privatePushJob({
      ...event,
      payload: { ...event.payload, delegatedTaskId: NodeId.make("worker") },
    }),
  ).toBeNull();
});

it("uses the current run's reset and distinguishes manual from automatic resumes", () => {
  const event = {
    ...base,
    type: "run.updated",
    payload: { id: runId, status: "failed", completedAt: finishedAt, startedAt: finishedAt },
  } as OrchestrationV2DomainEvent;
  const job = privatePushJob(event)!;
  const thread = {
    latestRunId: runId,
    status: "failed",
    latestRunCompletedAt: finishedAt,
    lastErrorClass: "usage_limit",
    usageLimitResetAt: resetAt,
    limitRecovery: null,
    pendingRuntimeRequest: null,
  } as const;
  expect(quotaNotification(job, thread, false)).toEqual({
    automatic: false,
    reset: Date.parse(resetAt),
  });
  expect(quotaNotification(job, thread, true)?.automatic).toBe(true);
  expect(
    quotaNotification(
      job,
      {
        ...thread,
        limitRecovery: { runId, resetAt, autoResume: true },
      },
      false,
    )?.automatic,
  ).toBe(true);
  expect(
    quotaNotification(job, { ...thread, latestRunId: RunId.make("newer-run") }, false),
  ).toBeNull();
  expect(quotaNotification(job, { ...thread, usageLimitResetAt: null }, false)).toBeNull();
});

it("alerts once per level, rearms after a reset and ignores a reading that wobbles", () => {
  let level = 0;
  const levels = [79, 80, 78, 81, 96, 92, 97, 3, 85].map(
    (percent) => (level = nextUsageLevel(level, percent)),
  );
  expect(levels).toEqual([0, 80, 80, 80, 95, 95, 95, 0, 80]);
});
