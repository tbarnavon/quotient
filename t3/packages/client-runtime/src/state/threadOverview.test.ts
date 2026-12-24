import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { groupThreadOverview } from "./threadOverview.ts";

const now = Date.parse("2026-06-02T12:00:00.000Z");
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

function thread(id: string, overrides: Record<string, unknown> = {}): EnvironmentThreadShell {
  return {
    id,
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: null },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    latestRun: { runId: id, status: "completed", requestedAt: ago(3), completedAt: ago(2) },
    runtime: null,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const running = (requestedAt: string) => ({
  latestRun: { runId: "r", status: "running", requestedAt, completedAt: null },
  runtime: { status: "running", activeRunId: "r" },
});

describe("groupThreadOverview", () => {
  it("sorts chats by what they ask of the user", () => {
    const groups = groupThreadOverview(
      [
        thread("old", { latestRun: { status: "completed", completedAt: ago(30) } }),
        thread("done"),
        thread("older-work", running(ago(5))),
        thread("newer-work", running(ago(1))),
        thread("approval", { ...running(ago(1)), hasPendingApprovals: true }),
        thread("archived", { archivedAt: ago(1) }),
        thread("subagent", { ...running(ago(1)), lineage: { relationshipToParent: "subagent" } }),
      ],
      now,
    );
    const ids = (threads: ReadonlyArray<EnvironmentThreadShell>) => threads.map(({ id }) => id);
    expect(ids(groups.needsYou)).toEqual(["approval"]);
    expect(ids(groups.working)).toEqual(["newer-work", "older-work"]);
    expect(ids(groups.finished)).toEqual(["done"]);
  });
});
