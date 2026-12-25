import { describe, expect, it } from "vite-plus/test";

import { devicePairingFailureText } from "./devicePairingMessages";

const CODES = [
  "ERR_LINK_INVALID",
  "ERR_LINK_REFUSED",
  "ERR_LINK_TIMEOUT",
  "ERR_LINK_RELAY",
  "ERR_LINK_UNKNOWN",
  "ERR_LINK_STORAGE",
] as const;

describe("devicePairingFailureText", () => {
  it("gives each native error its own message", () => {
    const texts = CODES.map((code) => devicePairingFailureText({ kind: "link", code }));
    for (const text of texts) expect(text).toMatch(/\w/);
    expect(new Set(texts).size).toBe(CODES.length);
    expect(devicePairingFailureText({ kind: "link", code: null })).toMatch(/new QR code/);
  });

  it("says to update or use an address when the module is missing", () => {
    expect(devicePairingFailureText({ kind: "unavailable" })).toMatch(/Update the app.*address/);
  });

  it("shows the pairing flow's own message, and nothing when a dialog already spoke", () => {
    expect(devicePairingFailureText({ kind: "redeem", message: "Code expired." })).toBe(
      "Code expired.",
    );
    expect(devicePairingFailureText({ kind: "redeem", message: null })).toBeNull();
  });
});
