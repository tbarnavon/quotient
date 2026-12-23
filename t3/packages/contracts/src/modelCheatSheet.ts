import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Timestamp = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 }));
const Count = NonNegativeInt;
const ReviewStatus = Schema.Literals(["pending", "approved", "dismissed"]);
export type ModelCheatSheetReviewStatus = typeof ReviewStatus.Type;
export const ModelNoteKind = Schema.Literals(["failure", "strength", "quirk", "cost"]);
export type ModelNoteKind = typeof ModelNoteKind.Type;
export const ModelProfileItemKind = Schema.Literals([
  "strength",
  "weakness",
  "vision",
  "context_tokens",
]);
export type ModelProfileItemKind = typeof ModelProfileItemKind.Type;
export const ModelProfileItemLabel = Schema.Literals(["provisional", "evaluated"]);
export type ModelProfileItemLabel = typeof ModelProfileItemLabel.Type;

export const ModelCheatSheetModelKey = Schema.Struct({
  provider: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
});
export type ModelCheatSheetModelKey = typeof ModelCheatSheetModelKey.Type;

export const ModelProfileItem = Schema.Struct({
  id: Schema.String,
  kind: ModelProfileItemKind,
  text: Schema.String,
  sourceUrl: Schema.NullOr(Schema.String),
  label: ModelProfileItemLabel,
  author: Schema.Literals(["research", "user"]),
  status: ReviewStatus,
  createdAt: Timestamp,
  reviewedAt: Schema.NullOr(Timestamp),
});
export type ModelProfileItem = typeof ModelProfileItem.Type;

export const ModelNote = Schema.Struct({
  id: Schema.String,
  kind: ModelNoteKind,
  text: Schema.String,
  author: Schema.Literals(["orchestrator", "user"]),
  status: ReviewStatus,
  /** Project folder the note is limited to; null for every project. */
  scope: Schema.NullOr(Schema.String),
  scopeMissing: Schema.Boolean,
  sourceChat: Schema.NullOr(Schema.String),
  sourcePrompt: Schema.NullOr(Schema.String),
  cliVersion: Schema.NullOr(Schema.String),
  outdated: Schema.Boolean,
  edited: Schema.Boolean,
  createdAt: Timestamp,
  reviewedAt: Schema.NullOr(Timestamp),
});
export type ModelNote = typeof ModelNote.Type;

const ValueSource = Schema.Literals(["research", "user", "discovery"]);

const EvaluationSummaryFields = {
  samples: Count,
  gradedSamples: Count,
  passed: Count,
  averageTokens: Schema.NullOr(Schema.Number),
  averageDurationMs: Schema.Number,
};

export const ModelCheatSheetCard = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  name: Schema.String,
  offered: Schema.Boolean,
  blocked: Schema.Boolean,
  catalogIds: Schema.Array(Schema.String),
  accounts: Schema.Array(Schema.String),
  cliVersion: Schema.NullOr(Schema.String),
  loggedIn: Schema.NullOr(Schema.Boolean),
  canOrchestrate: Schema.Boolean,
  adapter: Schema.NullOr(
    Schema.Struct({
      nativeFiles: Schema.Boolean,
      nativeSubagents: Schema.Boolean,
      compact: Schema.Boolean,
      image: Schema.Boolean,
      audio: Schema.Boolean,
      webSearch: Schema.Boolean,
    }),
  ),
  cost: Schema.Struct({
    relativeCost: Schema.NullOr(Schema.Number),
    basis: Schema.optional(Schema.Literals(["configured", "measured"])),
    cases: Schema.optional(Count),
    creditMultiplier: Schema.NullOr(Schema.Number),
  }),
  vision: Schema.NullOr(Schema.Struct({ value: Schema.Boolean, source: ValueSource })),
  contextTokens: Schema.NullOr(Schema.Struct({ value: Count, source: ValueSource })),
  items: Schema.Array(ModelProfileItem),
  notes: Schema.Array(ModelNote),
  evaluation: Schema.optional(
    Schema.Struct({
      ...EvaluationSummaryFields,
      bySize: Schema.Array(
        Schema.Struct({
          size: Schema.Literals(["small", "medium", "large"]),
          ...EvaluationSummaryFields,
        }),
      ),
    }),
  ),
  measured: Schema.Struct({
    windowDays: Count,
    minRuns: Count,
    rateLimitHits: Count,
    byTask: Schema.Array(
      Schema.Struct({
        taskType: Schema.String,
        runs: Count,
        measuredRuns: Count,
        enoughData: Schema.Boolean,
        ok: Count,
        escalated: Count,
        failed: Count,
        rateLimited: Count,
        avgTokens: Schema.NullOr(Count),
      }),
    ),
  }),
  routing: Schema.Array(
    Schema.Struct({
      at: Timestamp,
      promptId: Schema.String,
      reason: Schema.String,
      status: Schema.String,
    }),
  ),
  researchedAt: Schema.NullOr(Timestamp),
  researchDue: Schema.Boolean,
});
export type ModelCheatSheetCard = typeof ModelCheatSheetCard.Type;

export const ModelCheatSheet = Schema.Struct({
  generatedAt: Timestamp,
  pendingCount: Count,
  /** Counts from the Prompting tab, so one badge covers both tabs. */
  prompting: Schema.Struct({ pendingCount: Count, dueGuides: Count }),
  projects: Schema.Array(
    Schema.Struct({ path: Schema.String, name: Schema.String, missing: Schema.Boolean }),
  ),
  limits: Schema.Struct({
    notesPerModel: Count,
    promptChars: Count,
    researchDueDays: Count,
  }),
  research: Schema.Struct({
    automatic: Schema.optionalKey(Schema.Boolean),
    dueModels: Count,
    running: Schema.Boolean,
    blockedReason: Schema.NullOr(Schema.String),
    lastRun: Schema.NullOr(
      Schema.Struct({
        startedAt: Timestamp,
        finishedAt: Schema.NullOr(Timestamp),
        status: Schema.String,
        models: Count,
        error: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  models: Schema.Array(ModelCheatSheetCard),
});
export type ModelCheatSheet = typeof ModelCheatSheet.Type;

const NoteText = TrimmedNonEmptyString.check(Schema.isMaxLength(500));
const ItemText = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const Scope = Schema.NullOr(TrimmedNonEmptyString);

/** One change to the cheat sheet. The core server validates and applies it. */
export const ModelCheatSheetAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("note.create"),
    provider: TrimmedNonEmptyString,
    model: TrimmedNonEmptyString,
    kind: ModelNoteKind,
    text: NoteText,
    scope: Scope,
  }),
  Schema.Struct({
    action: Schema.Literal("note.update"),
    id: TrimmedNonEmptyString,
    kind: Schema.optional(ModelNoteKind),
    text: Schema.optional(NoteText),
    status: Schema.optional(ReviewStatus),
    scope: Schema.optional(Scope),
  }),
  Schema.Struct({ action: Schema.Literal("note.delete"), id: TrimmedNonEmptyString }),
  Schema.Struct({
    action: Schema.Literal("item.create"),
    provider: TrimmedNonEmptyString,
    model: TrimmedNonEmptyString,
    kind: ModelProfileItemKind,
    text: ItemText,
    sourceUrl: Schema.NullOr(TrimmedNonEmptyString),
    label: ModelProfileItemLabel,
  }),
  Schema.Struct({
    action: Schema.Literal("item.update"),
    id: TrimmedNonEmptyString,
    text: Schema.optional(ItemText),
    label: Schema.optional(ModelProfileItemLabel),
    sourceUrl: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    status: Schema.optional(ReviewStatus),
  }),
  Schema.Struct({ action: Schema.Literal("item.delete"), id: TrimmedNonEmptyString }),
  Schema.Struct({
    action: Schema.Literal("copy"),
    from: ModelCheatSheetModelKey,
    to: ModelCheatSheetModelKey,
  }),
  Schema.Struct({
    action: Schema.Literal("research.start"),
    /** Researches just this model now, even if it was researched recently. */
    model: Schema.optional(ModelCheatSheetModelKey),
  }),
  Schema.Struct({
    action: Schema.Literal("model.block"),
    ...ModelCheatSheetModelKey.fields,
    blocked: Schema.Boolean,
  }),
]);
export type ModelCheatSheetAction = typeof ModelCheatSheetAction.Type;

export class ModelCheatSheetError extends Schema.TaggedError<ModelCheatSheetError>()(
  "ModelCheatSheetError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
