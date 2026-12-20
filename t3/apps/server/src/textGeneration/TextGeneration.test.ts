import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { QuotientDriver } from "@t3tools/provider-quotient/server/driver";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";

it.effect("routes only to the selected enabled Quotient instance without a fallback", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("quotient-writing");
    const base = yield* QuotientDriver.create({
      instanceId,
      displayName: undefined,
      enabled: true,
      environment: [],
      config: { connectionFile: "", cliPath: "", nodePath: "" },
    });
    const calls: string[] = [];
    const instance = {
      ...base,
      textGeneration: {
        ...base.textGeneration,
        generateThreadTitle: (input: TextGeneration.ThreadTitleGenerationInput) =>
          Effect.sync(() => {
            calls.push(input.modelSelection.model);
            return { title: "Chosen title" };
          }),
      },
    };
    const registry = ProviderInstanceRegistry.ProviderInstanceRegistry.of({
      getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
      listInstances: Effect.succeed([instance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    });
    yield* Effect.gen(function* () {
      const generation = yield* TextGeneration.TextGeneration;
      expect(calls).toEqual([]);
      const input = {
        cwd: "/unused",
        message: "User-requested title",
        modelSelection: { instanceId, model: "selected-account-model" },
      };
      expect(yield* generation.generateThreadTitle(input)).toEqual({ title: "Chosen title" });
      expect(calls).toEqual(["selected-account-model"]);
      for (const selection of [
        { instanceId: ProviderInstanceId.make("missing"), model: "selected-account-model" },
        input.modelSelection,
      ]) {
        instance.enabled = false;
        const error = yield* Effect.flip(
          generation.generateThreadTitle({ ...input, modelSelection: selection }),
        );
        expect(error.detail).toContain("unavailable");
        expect(calls).toHaveLength(1);
      }
    }).pipe(
      Effect.provide(TextGeneration.layer),
      Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, registry),
    );
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);
