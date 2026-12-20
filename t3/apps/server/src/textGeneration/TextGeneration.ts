import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TextGenerationError, type ModelSelection } from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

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
const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const resolve = Effect.fn("TextGeneration.resolve")(function* (
    operation: keyof ProviderTextGeneration,
    selection: ModelSelection,
  ) {
    const instance = yield* registry.getInstance(selection.instanceId);
    if (!instance || !instance.enabled || instance.driverKind !== "quotient")
      return yield* new TextGenerationError({
        operation,
        detail: "The selected Quotient instance is unavailable",
      });
    return instance.textGeneration;
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")((input) =>
      resolve("generateCommitMessage", input.modelSelection).pipe(
        Effect.flatMap((generation) => generation.generateCommitMessage(input)),
      ),
    ),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")((input) =>
      resolve("generatePrContent", input.modelSelection).pipe(
        Effect.flatMap((generation) => generation.generatePrContent(input)),
      ),
    ),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")((input) =>
      resolve("generateBranchName", input.modelSelection).pipe(
        Effect.flatMap((generation) => generation.generateBranchName(input)),
      ),
    ),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")((input) =>
      resolve("generateThreadTitle", input.modelSelection).pipe(
        Effect.flatMap((generation) => generation.generateThreadTitle(input)),
      ),
    ),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")((input) =>
      resolve("generateReviewGuide", input.modelSelection).pipe(
        Effect.flatMap((generation) => generation.generateReviewGuide(input)),
      ),
    ),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )((input) =>
      resolve("generateTranscriptionPostProcessing", input.modelSelection).pipe(
        Effect.flatMap((generation) => generation.generateTranscriptionPostProcessing(input)),
      ),
    ),
  });
});
export const layer = Layer.effect(TextGeneration, make);
