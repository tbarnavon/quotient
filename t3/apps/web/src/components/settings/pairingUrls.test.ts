import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveAdvertisedEndpointPairingUrl } from "./ConnectionsSettings.logic";
import { resolveDesktopPairingUrl, resolveHostedPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    expect(resolveHostedPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  it("never sends a pairing code through a web app this build was not set up with", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    const endpoint = "https://quotient.example";
    expect(resolveHostedPairingUrl(endpoint, "PAIRCODE")).toBeNull();
    expect(
      resolveAdvertisedEndpointPairingUrl(
        { httpBaseUrl: endpoint, compatibility: { hostedHttpsApp: "compatible" } } as never,
        "PAIRCODE",
      ),
    ).toBe("https://quotient.example/pair#token=PAIRCODE");
  });

  it("uses this build's own web app for HTTPS endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE")).toBe(
      "https://preview.t3.codes/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A3773#token=PAIRCODE",
    );
  });
});
