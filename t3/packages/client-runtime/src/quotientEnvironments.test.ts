import { describe, expect, it } from "vite-plus/test";

import {
  invitationCountdown,
  linkedTaskStatusLabels,
  peerText,
  sortedLinkedTasks,
} from "./quotientEnvironments.ts";

const task = {
  address: "abc",
  environment: "Laptop",
  title: "Fix it",
  project: null,
  model: "m",
  finishedAt: null,
};

describe("device display", () => {
  it("counts an invitation down until it expires", () => {
    expect(invitationCountdown(600_000, 0)).toBe("10:00");
    expect(invitationCountdown(61_500, 0)).toBe("1:02");
    expect(invitationCountdown(3_723_000, 0)).toBe("1:02:03");
    expect(invitationCountdown(1000, 1000)).toBeNull();
  });

  it("orders received work", () => {
    expect(
      sortedLinkedTasks([
        { ...task, id: "old", status: "ok", startedAt: 1 },
        { ...task, id: "new", status: "error", startedAt: 3 },
        { ...task, id: "live", status: "running", startedAt: 2 },
      ]).map((entry) => entry.id),
    ).toEqual(["live", "new", "old"]);
  });

  it("keeps device text on one bounded line", () => {
    expect(peerText(" a\n\u202eb ")).toBe("a b");
    expect(peerText("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
  });

  it("names every task status", () => {
    expect(Object.keys(linkedTaskStatusLabels)).toHaveLength(5);
  });
});
