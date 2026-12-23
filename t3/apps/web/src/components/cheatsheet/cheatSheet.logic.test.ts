import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { briefModelName, proposalApproval, providerLabel, statusLabel } from "./cheatSheet.logic";

const proposal = { id: "proposal", proposedText: "Proposed" };

describe("proposalApproval", () => {
  it("approves the edited text whenever the draft differs", () => {
    expect(proposalApproval(proposal, "Mine").action).toEqual({
      action: "proposal.approve",
      id: "proposal",
      text: "Mine",
    });
  });

  it("approves the original when there is no edit", () => {
    for (const draft of [null, "Proposed"]) {
      expect(proposalApproval(proposal, draft).action).toEqual({
        action: "proposal.approve",
        id: "proposal",
      });
    }
  });

  it("blocks approving empty text", () => {
    expect(proposalApproval(proposal, "  \n").blocked).toBe(true);
    expect(proposalApproval(proposal, null).blocked).toBe(false);
  });
});

describe("cheat sheet labels", () => {
  it("names providers, models and statuses", () => {
    expect(providerLabel("claude")).toBe("Claude");
    expect(providerLabel("other")).toBe("other");
    expect(statusLabel("escalated:needs_decision", mSource)).toBe("Escalated: needs a decision");
    expect(statusLabel("new_status", mSource)).toBe("new_status");
    expect(briefModelName([], { provider: "claude", model: "sonnet" })).toBe("sonnet");
  });
});
