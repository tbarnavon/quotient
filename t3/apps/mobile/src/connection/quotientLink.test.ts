import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import { BearerConnectionProfile } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { parsePairingUrl } from "../features/connection/pairing";
import {
  classifyPairingText,
  connectDevicePairing,
  entryLinkAddress,
  forgetUnusedLink,
  openLink,
  withLinkPort,
  type QuotientLinkNative,
} from "./quotientLink";

const LINK = "quotient-link:eyJ2IjoxfQ";
const ADDRESS = "yo1BncToMViNHFjt84KdWHO2koBa8Fh9wZkfcXa8dtE";

function coded(code: string): Error {
  return Object.assign(new Error("native failure"), { code });
}

function fakeNative(overrides: Partial<QuotientLinkNative> = {}) {
  const listeners = new Set<() => void>();
  const native = {
    pair: vi.fn(async () => ({ address: ADDRESS, name: "Desk", port: 41234 })),
    open: vi.fn(async () => ({ port: 41234 })),
    forget: vi.fn(async () => undefined),
    list: vi.fn(async () => [
      { address: ADDRESS, name: "Desk", port: 41234, online: true, open: true },
    ]),
    addListener: vi.fn((_event: "onChange", listener: () => void) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    }),
    ...overrides,
  };
  return { native, emit: () => listeners.forEach((listener) => listener()), listeners };
}

function bearerEntry(link?: string) {
  const environmentId = EnvironmentId.make("env-1");
  const profile = new BearerConnectionProfile({
    connectionId: "bearer:env-1:http://127.0.0.1:41234",
    environmentId,
    label: "Desk",
    httpBaseUrl: "http://127.0.0.1:41234",
    wsBaseUrl: "ws://127.0.0.1:41234",
    ...(link === undefined ? {} : { link }),
  });
  return {
    target: { _tag: "BearerConnectionTarget", environmentId, label: "Desk", connectionId: profile.connectionId },
    profile: Option.some(profile),
    enabled: true,
  } as never;
}

describe("classifyPairingText", () => {
  it("recognises a computer's QR text, also with spaces around it", () => {
    const text = formatDevicePairing({ link: LINK, token: "one-time-code" });
    expect(classifyPairingText(`  ${text}\n`)).toEqual({
      kind: "device",
      pairing: { link: LINK, token: "one-time-code" },
    });
  });

  it("refuses a damaged device text instead of treating it as an address", () => {
    expect(classifyPairingText("quotient-device:not-json")).toEqual({ kind: "invalid-device" });
    const text = formatDevicePairing({ link: LINK, token: "one-time-code" });
    expect(classifyPairingText(text.slice(0, -4))).toEqual({ kind: "invalid-device" });
  });

  it("keeps old pairing URLs and app links working", () => {
    expect(classifyPairingText("http://192.168.1.4:3773/pair#token=abc")).toEqual({
      kind: "pairing-url",
      pairingUrl: "http://192.168.1.4:3773/pair#token=abc",
    });
    expect(
      classifyPairingText(
        `quotient://pair?pairingUrl=${encodeURIComponent("https://desk.example/pair#token=abc")}`,
      ),
    ).toEqual({ kind: "pairing-url", pairingUrl: "https://desk.example/pair#token=abc" });
  });

  it("throws for an empty scan", () => {
    expect(() => classifyPairingText("   ")).toThrow();
  });
});

describe("withLinkPort", () => {
  it("replaces only the port", () => {
    expect(withLinkPort("http://127.0.0.1:41234", 5000)).toBe("http://127.0.0.1:5000");
    expect(withLinkPort("ws://127.0.0.1:41234/ws?x=1", 5000)).toBe("ws://127.0.0.1:5000/ws?x=1");
    expect(withLinkPort("http://127.0.0.1", 7)).toBe("http://127.0.0.1:7");
    expect(withLinkPort("http://[::1]:1/", 2)).toBe("http://[::1]:2/");
  });
});

describe("connectDevicePairing", () => {
  const pairing = { link: LINK, token: "one-time-code" };

  it("pairs the link, then redeems the code at its loopback port with the link saved", async () => {
    const { native } = fakeNative();
    const redeem = vi.fn(async () => ({ ok: true, error: null }));
    const result = await connectDevicePairing(pairing, {
      native,
      phoneName: "Pixel",
      redeem,
      linkInUse: () => false,
    });
    expect(result).toEqual({ ok: true });
    expect(native.pair).toHaveBeenCalledWith(LINK, "Pixel");
    const [{ pairingUrl, link }] = redeem.mock.calls[0] as unknown as [
      { pairingUrl: string; link: string },
    ];
    expect(link).toBe(ADDRESS);
    expect(parsePairingUrl(pairingUrl)).toEqual({
      host: "http://127.0.0.1:41234",
      code: "one-time-code",
    });
    expect(native.forget).not.toHaveBeenCalled();
  });

  it("forgets the new link when the code is refused", async () => {
    const { native } = fakeNative();
    const result = await connectDevicePairing(pairing, {
      native,
      phoneName: "Pixel",
      redeem: async () => ({ ok: false, error: "The pairing code was already used." }),
      linkInUse: () => false,
    });
    expect(result).toEqual({
      ok: false,
      failure: { kind: "redeem", message: "The pairing code was already used." },
    });
    expect(native.forget).toHaveBeenCalledWith(ADDRESS);
  });

  it("forgets the link when redeeming throws, and reports a generic failure", async () => {
    const { native } = fakeNative();
    const result = await connectDevicePairing(pairing, {
      native,
      phoneName: "Pixel",
      redeem: async () => {
        throw new Error("boom");
      },
      linkInUse: () => false,
    });
    expect(result).toEqual({ ok: false, failure: { kind: "link", code: null } });
    expect(native.forget).toHaveBeenCalledWith(ADDRESS);
  });

  it("keeps a link another saved environment already uses", async () => {
    const { native } = fakeNative();
    await connectDevicePairing(pairing, {
      native,
      phoneName: "Pixel",
      redeem: async () => ({ ok: false, error: null }),
      linkInUse: (address) => address === ADDRESS,
    });
    expect(native.forget).not.toHaveBeenCalled();
  });

  it("passes the native error code on and redeems nothing", async () => {
    const { native } = fakeNative({
      pair: vi.fn(async () => {
        throw coded("ERR_LINK_REFUSED");
      }),
    });
    const redeem = vi.fn();
    const result = await connectDevicePairing(pairing, {
      native,
      phoneName: "Pixel",
      redeem,
      linkInUse: () => false,
    });
    expect(result).toEqual({ ok: false, failure: { kind: "link", code: "ERR_LINK_REFUSED" } });
    expect(redeem).not.toHaveBeenCalled();
  });

  it("says the module is missing on iOS and older builds", async () => {
    expect(
      await connectDevicePairing(pairing, {
        native: null,
        phoneName: "Pixel",
        redeem: vi.fn(),
        linkInUse: () => false,
      }),
    ).toEqual({ ok: false, failure: { kind: "unavailable" } });
  });
});

describe("openLink", () => {
  it("returns the port at once when the channel is open", async () => {
    const { native } = fakeNative({ open: vi.fn(async () => ({ port: 5555 })) });
    expect(await openLink(native, ADDRESS, 1000)).toEqual({ ok: true, port: 5555 });
    expect(native.open).toHaveBeenCalledWith(ADDRESS);
  });

  it("waits for the channel to open", async () => {
    let open = false;
    const { native, emit, listeners } = fakeNative({
      list: vi.fn(async () => [{ address: ADDRESS, name: "Desk", port: 1, online: true, open }]),
    });
    const pending = openLink(native, ADDRESS, 5000);
    await vi.waitFor(() => expect(listeners.size).toBe(1));
    open = true;
    emit();
    expect(await pending).toEqual({ ok: true, port: 41234 });
    expect(listeners.size).toBe(0);
  });

  it("reports the computer away when the channel stays closed", async () => {
    const { native, listeners } = fakeNative({
      list: vi.fn(async () => [
        { address: ADDRESS, name: "Desk", port: 1, online: false, open: false },
      ]),
    });
    expect(await openLink(native, ADDRESS, 30)).toEqual({
      ok: false,
      reason: "offline",
      code: null,
    });
    expect(listeners.size).toBe(0);
  });

  it("tells a forgotten pairing apart from other failures", async () => {
    const unknown = fakeNative({
      open: vi.fn(async () => {
        throw coded("ERR_LINK_UNKNOWN");
      }),
    });
    expect(await openLink(unknown.native, ADDRESS, 30)).toEqual({
      ok: false,
      reason: "unknown",
      code: "ERR_LINK_UNKNOWN",
    });
    const relay = fakeNative({
      open: vi.fn(async () => {
        throw coded("ERR_LINK_RELAY");
      }),
    });
    expect(await openLink(relay.native, ADDRESS, 30)).toEqual({
      ok: false,
      reason: "failed",
      code: "ERR_LINK_RELAY",
    });
    expect(await openLink(null, ADDRESS, 30)).toEqual({
      ok: false,
      reason: "unavailable",
      code: null,
    });
  });
});

describe("removal", () => {
  it("finds the link of a saved environment", () => {
    expect(entryLinkAddress(bearerEntry(ADDRESS))).toBe(ADDRESS);
    expect(entryLinkAddress(bearerEntry())).toBeNull();
    expect(entryLinkAddress(undefined)).toBeNull();
  });

  it("forgets the link once no saved environment uses it", async () => {
    const { native } = fakeNative();
    await forgetUnusedLink(native, ADDRESS, [bearerEntry(ADDRESS)]);
    expect(native.forget).not.toHaveBeenCalled();
    await forgetUnusedLink(native, ADDRESS, [bearerEntry()]);
    expect(native.forget).toHaveBeenCalledWith(ADDRESS);
  });

  it("accepts a link the module no longer knows, and reports other failures", async () => {
    const unknown = fakeNative({
      forget: vi.fn(async () => {
        throw coded("ERR_LINK_UNKNOWN");
      }),
    });
    await expect(forgetUnusedLink(unknown.native, ADDRESS, [])).resolves.toBeUndefined();
    const storage = fakeNative({
      forget: vi.fn(async () => {
        throw coded("ERR_LINK_STORAGE");
      }),
    });
    await expect(forgetUnusedLink(storage.native, ADDRESS, [])).rejects.toThrow();
    await expect(forgetUnusedLink(null, ADDRESS, [])).resolves.toBeUndefined();
  });
});
