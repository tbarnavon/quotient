import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it } from "vite-plus/test";

import { formatDevicePairing, isDevicePairingText, parseDevicePairing } from "./phoneLink.ts";

const pairing = { link: "quotient-link:eyJ2IjoxfQ_-", token: "ABCD2345efgh" };
const encoded = (value: unknown) => `quotient-device:${Base64Url.encode(JSON.stringify(value))}`;

describe("device pairing text", () => {
  it("round trips, also with surrounding whitespace", () => {
    const text = formatDevicePairing(pairing);
    expect(isDevicePairingText(`  ${text}\n`)).toBe(true);
    expect(parseDevicePairing(`  ${text}\n`)).toEqual(pairing);
  });

  it("accepts a text that a terminal broke over several lines", () => {
    const text = formatDevicePairing(pairing);
    const broken = text.replace(/.{30}/g, "$&\r\n  ");
    expect(broken).toContain("\n");
    expect(isDevicePairingText(broken)).toBe(true);
    expect(parseDevicePairing(broken)).toEqual(pairing);
  });

  it("rejects malformed input", () => {
    const rejected = [
      "",
      "https://example.com/pair#token=abc",
      "quotient-device:",
      "quotient-device:***",
      "quotient-device:bm90IGpzb24",
      encoded(null),
      encoded("text"),
      encoded({ ...pairing, v: 2 }),
      encoded({ v: 1, link: pairing.link }),
      encoded({ v: 1, token: pairing.token }),
      encoded({ v: 1, ...pairing, link: "https://example.com" }),
      encoded({ v: 1, ...pairing, token: "two words" }),
      encoded({ v: 1, ...pairing, token: "x".repeat(513) }),
      encoded({ v: 1, ...pairing, link: `quotient-link:${"a".repeat(9000)}` }),
    ];
    for (const text of rejected) expect(parseDevicePairing(text), text).toBeNull();
  });
});
