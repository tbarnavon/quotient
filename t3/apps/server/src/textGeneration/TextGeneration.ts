import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TextGenerationError } from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerators from "./TextGenerators.ts";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";
export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "quotient-t3/textGeneration/TextGeneration",
) {}
const disabled = (operation: TextGenerationError["operation"]) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Automatic text generation is disabled in Quotient v0.",
    }),
  );
export const make = Effect.succeed(
  TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(() =>
      disabled("generateCommitMessage"),
    ),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(() =>
      disabled("generatePrContent"),
    ),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(() =>
      disabled("generateBranchName"),
    ),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(() =>
      disabled("generateThreadTitle"),
    ),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(() =>
      disabled("generateReviewGuide"),
    ),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(() => disabled("generateTranscriptionPostProcessing")),
  }),
);
export const layer = Layer.merge(Layer.effect(TextGeneration, make), TextGenerators.layer);
