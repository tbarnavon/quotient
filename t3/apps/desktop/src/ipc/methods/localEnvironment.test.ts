import { vi } from "vite-plus/test";
vi.mock("electron", () => ({}));
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { getLocalEnvironmentEnabled } from "./localEnvironment.ts";
import { nativeBackendEnabled } from "../../settings/DesktopAppSettings.ts";
it.effect("keeps native execution disabled and reports no Docker session", () =>
  Effect.gen(function* () {
    assert.isFalse(nativeBackendEnabled);
    assert.isFalse(yield* getLocalEnvironmentEnabled.handler());
  }),
);
