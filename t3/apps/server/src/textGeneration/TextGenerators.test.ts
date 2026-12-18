import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

it.effect("provides disabled generators alongside automatic text generation", () =>
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const generation = yield* TextGeneration.TextGeneration;
    expect(generation.generateThreadTitle).toBeDefined();
    expect(yield* generators.runner(ProviderInstanceId.make("router"))).toBeUndefined();
    const error = yield* Effect.flip(
      generators.listModels({ id: ProviderInstanceId.make("router") }),
    );
    expect(error.detail).toContain("disabled");
  }).pipe(Effect.provide(TextGeneration.layer)),
);
