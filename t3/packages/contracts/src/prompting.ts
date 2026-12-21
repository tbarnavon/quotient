import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Timestamp = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 }));
const Count = NonNegativeInt;

export const PromptInstructionName = Schema.Literals(["rewrite", "delegate", "routing"]);
export type PromptInstructionName = typeof PromptInstructionName.Type;

/** What a guide applies to: a provider, one of its models, or an orchestrator instruction file. */
export const PromptGuideTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("provider"), provider: TrimmedNonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("model"),
    provider: TrimmedNonEmptyString,
    model: TrimmedNonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal("instructions"), name: PromptInstructionName }),
]);
export type PromptGuideTarget = typeof PromptGuideTarget.Type;

const Author = Schema.Literals(["seed", "user", "research", "orchestrator"]);
export type PromptGuideAuthor = typeof Author.Type;

export const PromptGuideVersion = Schema.Struct({
  id: Schema.String,
  version: Count,
  text: Schema.String,
  author: Author,
  reason: Schema.NullOr(Schema.String),
  sourceUrls: Schema.Array(Schema.String),
  createdAt: Timestamp,
  reviewedAt: Schema.NullOr(Timestamp),
});
export type PromptGuideVersion = typeof PromptGuideVersion.Type;

export const PromptGuideHistoryEntry = Schema.Struct({
  ...PromptGuideVersion.fields,
  status: Schema.Literals(["active", "superseded"]),
});
export type PromptGuideHistoryEntry = typeof PromptGuideHistoryEntry.Type;

/** Outcomes of finished delegations whose brief used one version of a guide. */
export const PromptGuideStats = Schema.Struct({
  version: Count,
  runs: Count,
  ok: Count,
  escalated: Count,
  failed: Count,
  avgFailures: Schema.Number,
  avgTokens: Schema.NullOr(Count),
  enough: Schema.Boolean,
  byTask: Schema.Array(Schema.Struct({ taskType: Schema.String, runs: Count, ok: Count })),
});
export type PromptGuideStats = typeof PromptGuideStats.Type;

export const PromptDiffLine = Schema.Struct({
  op: Schema.Literals([" ", "+", "-"]),
  text: Schema.String,
});
export type PromptDiffLine = typeof PromptDiffLine.Type;

export const PromptGuideProposal = Schema.Struct({
  id: Schema.String,
  target: PromptGuideTarget,
  author: Author,
  /** "append" adds text to the end of the active guide; "replace" proposes a full text. */
  mode: Schema.Literals(["replace", "append"]),
  text: Schema.String,
  reason: Schema.NullOr(Schema.String),
  sourceUrls: Schema.Array(Schema.String),
  sourceChat: Schema.NullOr(Schema.String),
  sourcePrompt: Schema.NullOr(Schema.String),
  sourceWorker: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  baseVersion: Schema.NullOr(Count),
  currentVersion: Schema.NullOr(Count),
  stale: Schema.Boolean,
  proposedText: Schema.String,
  diff: Schema.Array(PromptDiffLine),
});
export type PromptGuideProposal = typeof PromptGuideProposal.Type;

export const PromptingProvider = Schema.Struct({
  provider: Schema.String,
  offered: Schema.Boolean,
  guide: Schema.NullOr(PromptGuideVersion),
  hasDefault: Schema.Boolean,
  stats: Schema.Array(PromptGuideStats),
  researchedAt: Schema.NullOr(Timestamp),
  researchDue: Schema.Boolean,
  models: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      name: Schema.String,
      catalogIds: Schema.Array(Schema.String),
      offered: Schema.Boolean,
      addition: Schema.NullOr(PromptGuideVersion),
      stats: Schema.Array(PromptGuideStats),
    }),
  ),
});
export type PromptingProvider = typeof PromptingProvider.Type;

export const PromptingView = Schema.Struct({
  generatedAt: Timestamp,
  pendingCount: Count,
  limits: Schema.Struct({
    providerChars: Count,
    modelChars: Count,
    instructionChars: Count,
    promptChars: Count,
    additionChars: Count,
    pendingProposals: Count,
    minRuns: Count,
    briefsKept: Count,
    briefDays: Count,
    researchDueDays: Count,
  }),
  providers: Schema.Array(PromptingProvider),
  instructions: Schema.Array(
    Schema.Struct({
      name: PromptInstructionName,
      guide: Schema.NullOr(PromptGuideVersion),
      hasDefault: Schema.Boolean,
      stats: Schema.Array(PromptGuideStats),
    }),
  ),
  /** Fixed rules always sent after the guides. Read-only. */
  boundaries: Schema.String,
  pending: Schema.Array(PromptGuideProposal),
  projects: Schema.Array(Schema.String),
  research: Schema.Struct({ dueGuides: Count, running: Schema.Boolean }),
});
export type PromptingView = typeof PromptingView.Type;

export const DelegationOutcome = Schema.Literals(["ok", "escalated", "failed", "cancelled"]);
export type DelegationOutcome = typeof DelegationOutcome.Type;

export const DelegationBrief = Schema.Struct({
  workerId: Schema.String,
  promptId: Schema.String,
  chatId: Schema.String,
  project: Schema.NullOr(Schema.String),
  provider: Schema.String,
  model: Schema.String,
  modelId: Schema.String,
  taskType: Schema.String,
  task: Schema.String,
  context: Schema.String,
  reason: Schema.NullOr(Schema.String),
  original: Schema.String,
  guideVersions: Schema.Struct({
    provider: Schema.NullOr(Count),
    model: Schema.NullOr(Count),
    rewrite: Schema.NullOr(Count),
    delegate: Schema.NullOr(Count),
    routing: Schema.NullOr(Count),
  }),
  /** Raw worker status; null while the worker runs. */
  status: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(DelegationOutcome),
  failures: Schema.NullOr(Count),
  tokens: Schema.NullOr(Count),
  createdAt: Timestamp,
  finishedAt: Schema.NullOr(Timestamp),
});
export type DelegationBrief = typeof DelegationBrief.Type;

export const DelegationBriefFilter = Schema.Struct({
  cursor: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.Literals(["running", "ok", "escalated", "failed", "cancelled"])),
});
export type DelegationBriefFilter = typeof DelegationBriefFilter.Type;

export const DelegationBriefPage = Schema.Struct({
  items: Schema.Array(DelegationBrief),
  nextCursor: Schema.NullOr(Schema.String),
});
export type DelegationBriefPage = typeof DelegationBriefPage.Type;

const GuideText = Schema.String.check(Schema.isMaxLength(16000));

/** One change to the prompting guides. The core server validates and applies it. */
export const PromptingAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("guide.save"),
    target: PromptGuideTarget,
    text: GuideText,
    baseVersion: Schema.NullOr(Count),
  }),
  Schema.Struct({ action: Schema.Literal("guide.revert"), id: TrimmedNonEmptyString }),
  Schema.Struct({ action: Schema.Literal("guide.reset"), target: PromptGuideTarget }),
  Schema.Struct({ action: Schema.Literal("guide.clear"), target: PromptGuideTarget }),
  Schema.Struct({
    action: Schema.Literal("proposal.approve"),
    id: TrimmedNonEmptyString,
    text: Schema.optional(GuideText),
  }),
  Schema.Struct({ action: Schema.Literal("proposal.dismiss"), id: TrimmedNonEmptyString }),
]);
export type PromptingAction = typeof PromptingAction.Type;

export class PromptingError extends Schema.TaggedError<PromptingError>()("PromptingError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
