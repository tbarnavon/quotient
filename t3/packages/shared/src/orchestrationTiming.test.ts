import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveQuietThinkingMs,
  deriveSubagentElapsedMs,
  deriveThinkingQuietSince,
  deriveWorkerQuietSince,
  formatDuration,
} from "./orchestrationTiming.ts";

describe("formatDuration", () => {
  it.each([
    [736_000, "12m 16s"],
    [3_660_000, "1h 1m 0s"],
  ])("formats %i milliseconds as %s", (durationMs, expected) => {
    expect(formatDuration(durationMs)).toBe(expected);
  });
});

describe("deriveSubagentElapsedMs", () => {
  const startedAt = "2026-09-21T12:00:00.000Z";
  const completedAt = "2026-09-21T12:00:10.000Z";
  const now = Date.parse("2026-09-21T13:00:00.000Z");
  it.each(["completed"] as const)(
    "does not count the age of %s work with unknown completion timing",
    (status) => {
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt: null }, now)).toBeNull();
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt }, now)).toBe(10_000);
    },
  );
  it("counts a resumed activation despite a stale previous completion timestamp", () => {
    expect(deriveSubagentElapsedMs({ status: "running", startedAt, completedAt }, now)).toBe(
      3_600_000,
    );
    expect(
      deriveSubagentElapsedMs({ status: "running", startedAt: null, completedAt: null }, now),
    ).toBeNull();
  });
});

describe("thinking time", () => {
  const start = "2026-12-26T10:00:00.000Z";
  const item = (type: string, updatedAt: string, extra: object = {}) => ({
    item: {
      type,
      updatedAt: DateTime.makeUnsafe(updatedAt),
      status: "completed",
      ...extra,
    } as unknown as OrchestrationV2TurnItem,
  });

  it("appears after ten quiet seconds", () => {
    const at = Date.parse(start);
    expect(deriveQuietThinkingMs(start, at + 9_999)).toBeNull();
    expect(deriveQuietThinkingMs(start, at + 120_000)).toBe(120_000);
    expect(deriveQuietThinkingMs(null, at + 120_000)).toBeNull();
  });

  it("counts from the latest visible text or tool call of the turn", () => {
    expect(
      deriveThinkingQuietSince(start, [
        item("command_execution", "2026-12-26T09:00:00.000Z"),
        item("command_execution", "2026-12-26T10:01:00.000Z"),
        { updatedAt: "2026-12-26T10:02:00.000Z" },
        item("reasoning", "2026-12-26T10:05:00.000Z", { text: "  " }),
      ]),
    ).toBe("2026-12-26T10:02:00.000Z");
    expect(deriveThinkingQuietSince(start, [])).toBe(start);
    expect(deriveThinkingQuietSince(null, [])).toBeNull();
  });

  it("continues timing from persisted activity after a reload", () => {
    const persistedTurn = {
      startedAt: start,
      entries: [{ updatedAt: "2026-12-26T10:01:00.000Z" }],
    };
    const lastActivity = Date.parse("2026-12-26T10:01:00.000Z");
    const quietSince = deriveThinkingQuietSince(persistedTurn.startedAt, persistedTurn.entries);
    expect(deriveQuietThinkingMs(quietSince, lastActivity + 110_000)).toBe(110_000);

    const restoredTurn: typeof persistedTurn = JSON.parse(JSON.stringify(persistedTurn));
    const restoredQuietSince = deriveThinkingQuietSince(restoredTurn.startedAt, restoredTurn.entries);
    expect(deriveQuietThinkingMs(restoredQuietSince, lastActivity + 120_000)).toBe(120_000);
  });

  it("claims nothing while an approval or a question waits for the user", () => {
    for (const type of ["approval_request", "user_input_request"]) {
      const waiting = item(type, "2026-12-26T10:01:00.000Z", { status: "waiting" });
      expect(deriveThinkingQuietSince(start, [waiting])).toBeNull();
      const answered = item(type, "2026-12-26T10:01:00.000Z");
      expect(deriveThinkingQuietSince(start, [answered])).toBe("2026-12-26T10:01:00.000Z");
    }
  });

  it("times only running workers whose card follows their activity", () => {
    const worker = {
      status: "running",
      origin: "provider_native",
      updatedAt: DateTime.makeUnsafe(start),
    } as const;
    expect(deriveWorkerQuietSince(worker)).toBe(start);
    expect(deriveWorkerQuietSince({ ...worker, status: "waiting" })).toBeNull();
    expect(deriveWorkerQuietSince({ ...worker, status: "completed" })).toBeNull();
    expect(deriveWorkerQuietSince({ ...worker, origin: "app_owned" })).toBeNull();
  });
});
