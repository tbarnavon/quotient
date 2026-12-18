import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("ignores hosted configuration from both environment and desktop", () => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
  vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
  vi.stubGlobal("window", {
    desktopBridge: {
      connectConfig: {
        clerkPublishableKey: "pk_test_example",
        relayUrl: "https://relay.example.test",
      },
    },
  });
  expect(hasCloudPublicConfig()).toBe(false);
  expect(resolveCloudPublicConfig()).toMatchObject({
    clerkPublishableKey: null,
    clerkJwtTemplate: null,
    relayUrl: null,
  });
  expect(relayTelemetryEnabled()).toBe(false);
  expect(resolveRelayTracingConfig()).toBeNull();
});
