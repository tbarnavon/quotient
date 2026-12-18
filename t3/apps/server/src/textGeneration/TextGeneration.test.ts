import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import * as TextGeneration from "./TextGeneration.ts";

it.effect("rejects automatic title generation without a provider call", () =>
  Effect.gen(function* () {
    const generation = yield* TextGeneration.TextGeneration;
    const error = yield* Effect.flip(
      generation.generateThreadTitle({
        cwd: "/unused",
        message: "Name this thread",
        modelSelection: { instanceId: ProviderInstanceId.make("quotient"), model: "claude-haiku" },
      }),
    );
    expect(error.operation).toBe("generateThreadTitle");
    expect(error.detail).toContain("disabled");
  }).pipe(Effect.provide(TextGeneration.layer)),
);
