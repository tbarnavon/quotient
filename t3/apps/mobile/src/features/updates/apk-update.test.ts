import { describe, expect, it, vi } from "vite-plus/test";

import { type ApkUpdateDependencies, type AppUpdateChannel, createApkUpdateClient } from "./apk-update";

vi.mock("expo-application", () => ({ nativeBuildVersion: "1" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("../../../modules/t3-app-update", () => ({ appUpdate: null }));

const RELEASES = "https://github.com/tbarnavon/quotient/releases";
const manifest = {
  tag: "v0.1.17-nightly.20261225.7",
  version: "0.1.17-nightly.20261225.7",
  versionCode: 200,
  file: "Quotient-0.1.17-nightly.20261225.7-android-arm64.apk",
  size: 5,
  sha256: "a".repeat(64),
};

function setup(
  options: { body?: unknown; status?: number; channel?: AppUpdateChannel; installed?: number } = {},
) {
  const native = {
    canInstallSilently: vi.fn(() => false),
    isNetworkMetered: vi.fn(() => true),
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
  };
  const state = { channel: options.channel ?? ("preview" as AppUpdateChannel) };
  const fetched = vi.fn(async (_url: string) =>
    Response.json(options.body ?? manifest, { status: options.status ?? 200 }),
  );
  const client = createApkUpdateClient({
    native,
    published: true,
    installedVersionCode: options.installed ?? 100,
    channel: async () => state.channel,
    fetch: fetched as unknown as ApkUpdateDependencies["fetch"],
  });
  return { client, native, fetched, state };
}

describe("createApkUpdateClient", () => {
  it.each([
    ["release", `${RELEASES}/latest/download/quotient-android.json`],
    ["preview", `${RELEASES}/download/update-feed/quotient-android.json`],
  ] as const)("reads the %s channel from its own address", async (channel, url) => {
    const { client, fetched } = setup({ channel });
    expect((await client.checkForUpdateAsync()).isAvailable).toBe(true);
    expect(fetched.mock.calls[0]![0]).toBe(url);
  });

  it("downloads the offered build with its size and checksum, then installs it", async () => {
    const { client, native } = setup();
    await client.checkForUpdateAsync();
    expect((await client.fetchUpdateAsync()).isNew).toBe(true);
    expect(native.download).toHaveBeenCalledWith(
      `${RELEASES}/download/${manifest.tag}/${manifest.file}`,
      5,
      manifest.sha256,
    );
    await client.reloadAsync();
    expect(native.install).toHaveBeenCalledOnce();
    expect(client.canDownloadAutomatically?.()).toBe(false);
  });

  it.each([
    ["the channel has no build yet", { status: 404 }],
    ["the build is installed already", { installed: 200 }],
    ["the build is older than the installed one", { installed: 300 }],
  ])("offers nothing when %s", async (_case, options) => {
    const { client, native } = setup(options);
    expect((await client.checkForUpdateAsync()).isAvailable).toBe(false);
    expect((await client.fetchUpdateAsync()).isNew).toBe(false);
    expect(native.download).not.toHaveBeenCalled();
  });

  it("reports a failing server and refuses a file name that leaves the release", async () => {
    await expect(setup({ status: 500 }).client.checkForUpdateAsync()).rejects.toThrow("500");
    await expect(
      setup({ body: { ...manifest, file: "../../evil.apk" } }).client.checkForUpdateAsync(),
    ).rejects.toThrow("not valid");
  });

  it("does not install a download from the channel the user left", async () => {
    const { client, native, state } = setup();
    await client.checkForUpdateAsync();
    await client.fetchUpdateAsync();
    state.channel = "release";
    await expect(client.reloadAsync()).rejects.toThrow("channel changed");
    expect(native.install).not.toHaveBeenCalled();
  });
});
