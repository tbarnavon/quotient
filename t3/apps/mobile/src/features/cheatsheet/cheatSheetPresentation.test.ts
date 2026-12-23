import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import { proposalApproval, relativeCostLabel, workerStatusLabel } from "./cheatSheetPresentation";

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

it("labels measured relative costs and treats old payloads as estimates", () => {
  const cost = { relativeCost: 2, creditMultiplier: null };
  expect(relativeCostLabel(cost, mSource)).toBe("2× cost (estimate)");
  expect(relativeCostLabel({ ...cost, basis: "measured", cases: 3 }, mSource)).toBe(
    "2× cost (measured)",
  );
  expect(relativeCostLabel({ ...cost, relativeCost: null }, mSource)).toBeUndefined();
});
