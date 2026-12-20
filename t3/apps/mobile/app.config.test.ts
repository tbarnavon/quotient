import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow("Invalid APP_VARIANT");
});

it.each([
  [undefined, "dev.quotient.app"],
  ["production", "dev.quotient.app"],
  ["development", "dev.quotient.app.development"],
  ["preview", "dev.quotient.app.preview"],
])("builds a direct-connect Android app for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.platforms).toEqual(["android"]);
  expect(config.ios).toBeUndefined();
  expect(config.android?.package).toBe(identifier);
  expect(config.android?.intentFilters).toBeUndefined();
  expect(config.extra?.relay).toEqual({ url: null });
  expect(config.extra?.clerk).toEqual({ publishableKey: null, jwtTemplate: null });
});

it("enables direct Android push only for a Firebase-configured build", async () => {
  vi.stubEnv("QUOTIENT_ANDROID_GOOGLE_SERVICES_FILE", " ");
  const plain = await loadConfig("production");
  expect(plain.android?.googleServicesFile).toBeUndefined();
  expect(plain.extra?.privateAndroidPush).toBe(false);
  vi.stubEnv("QUOTIENT_ANDROID_GOOGLE_SERVICES_FILE", "/build/quotient-google-services.json");
  const configured = await loadConfig("production");
  expect(configured.android?.googleServicesFile).toBe("/build/quotient-google-services.json");
  expect(configured.extra?.privateAndroidPush).toBe(true);
});
