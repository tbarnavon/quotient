import { quotientProviderAppearance } from "@t3tools/client-runtime/provider-clients";
import type { ModelCheatSheetCard, DelegationBrief, PromptGuideProposal, PromptingView } from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function providerLabel(provider: string): string {
  return quotientProviderAppearance(provider)?.label ?? provider;
}

/** Labels a raw worker or turn status from the Quotient core; unknown ones show as sent. */
export function statusLabel(status: string, resolve: MessageResolver): string {
  switch (status) {
    case "ok":
      return resolve(msg({ context: "delegation outcome" })`OK`);
    case "queued":
      return resolve(msg({ context: "delegation outcome" })`Queued`);
    case "running":
      return resolve(msg({ context: "delegation outcome" })`Running`);
    case "error":
      return resolve(msg({ context: "delegation outcome" })`Failed`);
    case "cancelled":
      return resolve(msg({ context: "delegation outcome" })`Cancelled`);
    case "interrupted":
      return resolve(msg({ context: "delegation outcome" })`Interrupted`);
    case "timed_out":
      return resolve(msg({ context: "delegation outcome" })`Timed out`);
    case "quota_hit":
      return resolve(msg({ context: "delegation outcome" })`Rate limited`);
    case "budget_exhausted":
      return resolve(msg({ context: "delegation outcome" })`Out of budget`);
    case "escalated":
      return resolve(msg({ context: "delegation outcome" })`Escalated`);
    case "escalated:blocked":
      return resolve(msg("Escalated: blocked"));
    case "escalated:needs_decision":
      return resolve(msg("Escalated: needs a decision"));
    case "escalated:scope_too_large":
      return resolve(msg("Escalated: task too large"));
    default:
      return status;
  }
}

export function briefModelName(
  providers: PromptingView["providers"],
  brief: Pick<DelegationBrief, "provider" | "model">,
): string {
  const provider = providers.find((entry) => entry.provider === brief.provider);
  return provider?.models.find((entry) => entry.model === brief.model)?.name ?? brief.model;
}

/** What Approve saves: the operator's draft whenever it differs from the proposed text. */
export function proposalApproval(
  proposal: Pick<PromptGuideProposal, "id" | "proposedText">,
  draft: string | null,
) {
  const edited = draft !== null && draft !== proposal.proposedText;
  return {
    edited,
    blocked: edited && draft.trim().length === 0,
    action: edited
      ? ({ action: "proposal.approve", id: proposal.id, text: draft } as const)
      : ({ action: "proposal.approve", id: proposal.id } as const),
  };
}

export function relativeCostLabel(
  cost: ModelCheatSheetCard["cost"],
  resolve: MessageResolver,
): string | undefined {
  if (cost.relativeCost === null) return undefined;
  const value = cost.relativeCost.toLocaleString(undefined, { maximumSignificantDigits: 3 });
  return cost.basis === "measured"
    ? resolve(msg`${{ cost: value }}× cost (measured)`)
    : resolve(msg`${{ cost: value }}× cost (estimate)`);
}
