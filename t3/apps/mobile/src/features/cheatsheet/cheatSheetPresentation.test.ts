import { describe, expect, it } from "vite-plus/test";

import { proposalApproval, workerStatusLabel } from "./cheatSheetPresentation";

describe("cheat sheet presentation", () => {
  it("approves the edited text whenever it differs from the proposal", () => {
    const proposal = { id: "p", proposedText: "original" };
    expect(proposalApproval(proposal, null).change).toEqual({
      action: "proposal.approve",
      id: "p",
    });
    expect(proposalApproval(proposal, "edited").change).toEqual({
      action: "proposal.approve",
      id: "p",
      text: "edited",
    });
    expect(proposalApproval(proposal, "  ").blank).toBe(true);
  });

  it("labels raw worker statuses and keeps the escalation reason", () => {
    expect(workerStatusLabel(null)).toBe("Running");
    expect(workerStatusLabel("ok")).toBe("OK");
    expect(workerStatusLabel("escalated:needs_decision")).toBe("Escalated · needs a decision");
    expect(workerStatusLabel("escalated:other")).toBe("Escalated · other");
  });
});
