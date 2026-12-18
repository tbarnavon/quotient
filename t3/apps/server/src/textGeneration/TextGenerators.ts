import {
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ProviderInstanceId,
  TextGeneratorError,
} from "@t3tools/contracts";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("quotient-t3/textGeneration/TextGenerators") {}

export const make = Effect.succeed(
  TextGenerators.of({
    runner: Effect.fn("TextGenerators.runner")(() => Effect.undefined),
    listModels: Effect.fn("TextGenerators.listModels")(() =>
      Effect.fail(
        new TextGeneratorError({ detail: "Text generators are disabled in Quotient v0." }),
      ),
    ),
  }),
);
export const layer = Layer.effect(TextGenerators, make);
