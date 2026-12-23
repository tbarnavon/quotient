import { quotientProviderAppearance } from "@t3tools/client-runtime/provider-clients";
import type { ModelCheatSheetCard } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export function providerLabel(provider: string): string {
  return quotientProviderAppearance(provider)?.label ?? provider;
}

/** A raw worker status as text, keeping why it ended that way. Null means still running. */
export function workerStatusLabel(
  status: string | null,
  resolve: MessageResolver = mSource,
): string {
  if (status === null || status === "running") {
    return resolve(msg({ context: "delegation outcome" })`Running`);
  }
  if (status === "ok") return resolve(msg({ context: "delegation outcome" })`OK`);
  if (status === "cancelled") return resolve(msg({ context: "delegation outcome" })`Cancelled`);
  if (status === "interrupted") return resolve(msg("Cancelled · interrupted"));
  if (status === "error") return resolve(msg({ context: "delegation outcome" })`Failed`);
  if (status === "quota_hit") return resolve(msg("Failed · quota reached"));
  if (status === "budget_exhausted") return resolve(msg("Failed · budget used up"));
  if (status === "timed_out") return resolve(msg("Failed · timed out"));
  if (status === "escalated") return resolve(msg({ context: "delegation outcome" })`Escalated`);
  if (status === "escalated:blocked") return resolve(msg("Escalated · blocked"));
  if (status === "escalated:needs_decision") return resolve(msg("Escalated · needs a decision"));
  if (status === "escalated:scope_too_large") return resolve(msg("Escalated · task too large"));
  if (status.startsWith("escalated:")) {
    return resolve(msg`Escalated · ${{ reason: status.slice("escalated:".length) }}`);
  }
  return status;
}

/** What approving a proposal saves. `draft` is null until the text is edited. */
export function proposalApproval(
  proposal: { readonly id: string; readonly proposedText: string },
  draft: string | null,
) {
  const text = draft ?? proposal.proposedText;
  const edited = text !== proposal.proposedText;
  return {
    text,
    edited,
    blank: text.trim() === "",
    change: {
      action: "proposal.approve" as const,
      id: proposal.id,
      ...(edited ? { text } : {}),
    },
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
