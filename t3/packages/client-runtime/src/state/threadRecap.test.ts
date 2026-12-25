import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadStructure } from "./models.ts";
import { resolveThreadRecap, threadLastSeenAt } from "./threadRecap.ts";

const hour = 3_600_000;
const openedAt = Date.parse("2026-06-02T12:00:00.000Z");
const at = (hoursAgo: number) => DateTime.makeUnsafe(openedAt - hoursAgo * hour);

function projection(overrides: Record<string, unknown> = {}): ThreadStructure {
  return {
    runs: [{ id: "run-1", ordinal: 1, status: "completed", completedAt: at(20) }],
    messages: [
      { role: "user", createdBy: "user", text: "Fix  the\nlogin", createdAt: at(21) },
      { role: "user", createdBy: "agent", text: "A wake", createdAt: at(20.5) },
      { role: "assistant", createdBy: "agent", text: "Done", createdAt: at(20) },
    ],
    plans: [],
    runtimeRequests: [],
    ...overrides,
  } as unknown as ThreadStructure;
}

describe("resolveThreadRecap", () => {
  it("tells the last request and how it ended after hours away", () => {
    expect(
      resolveThreadRecap({ projection: projection(), lastSeenAt: openedAt - 10 * hour, openedAt }),
    ).toEqual({
      request: "Fix the login",
      tasks: null,
      outcome: "completed",
      endedAt: "2026-06-01T16:00:00.000Z",
    });
  });

  it("names an attached file instead of showing its link", () => {
    const text = "[pasted-text.txt](t3-context://v1/file/file_d7678bc6-6e57-40c0-8bc2-8) It crashes";
    const recap = resolveThreadRecap({
      projection: projection({
        messages: [{ role: "user", createdBy: "user", text, createdAt: at(21) }],
      }),
      lastSeenAt: openedAt - 10 * hour,
      openedAt,
    });
    expect(recap?.request).toBe("pasted-text.txt It crashes");
  });

  it("stays away after a short absence, on a first visit and once the user writes again", () => {
    const recap = (lastSeenAt: number | null, value = projection()) =>
      resolveThreadRecap({ projection: value, lastSeenAt, openedAt });
    expect(recap(openedAt - 2 * hour)).toBeNull();
    expect(recap(null)).toBeNull();
    const answered = projection({
      messages: [{ role: "user", createdBy: "user", text: "Next", createdAt: at(-0.1) }],
    });
    expect(recap(openedAt - 10 * hour, answered)).toBeNull();
  });

  it("counts the tasks and names the next one", () => {
    const recap = resolveThreadRecap({
      projection: projection({
        runs: [{ id: "run-1", ordinal: 1, status: "failed", completedAt: at(20) }],
        plans: [
          {
            kind: "todo_list",
            status: "active",
            runId: "run-1",
            steps: [
              { id: "1", text: "Read", status: "completed" },
              { id: "2", text: "Write", status: "running" },
              { id: "3", text: "Check", status: "pending" },
            ],
          },
        ],
      }),
      lastSeenAt: openedAt - 10 * hour,
      openedAt,
    });
    expect(recap?.tasks).toEqual({ done: 1, total: 3, next: "Write" });
    expect(recap?.outcome).toBe("failed");
  });

  it("puts an open question before the state of the run", () => {
    const recap = resolveThreadRecap({
      projection: projection({
        runs: [{ id: "run-1", ordinal: 1, status: "waiting", completedAt: null }],
        runtimeRequests: [{ status: "pending" }],
      }),
      lastSeenAt: openedAt - 10 * hour,
      openedAt,
    });
    expect(recap).toMatchObject({ outcome: "needsYou", endedAt: null });
  });
});

describe("threadLastSeenAt", () => {
  it("takes the later of the visit watermark and the last open", () => {
    const lastVisitedAt = "2026-06-01T00:00:00.000Z";
    const visited = Date.parse(lastVisitedAt);
    expect(threadLastSeenAt({ lastVisitedAt, opens: null })).toBe(visited);
    expect(
      threadLastSeenAt({ lastVisitedAt, opens: { openedAt: visited + 5, score: 1, picks: [] } }),
    ).toBe(visited + 5);
    expect(threadLastSeenAt({ lastVisitedAt: null, opens: null })).toBeNull();
  });
});
