import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeLinkedEndpoints } from "./linkedEndpoints";
import type { QuotientLinkNative } from "./quotientLink";

const ADDRESS = "yo1BncToMViNHFjt84KdWHO2koBa8Fh9wZkfcXa8dtE";
const saved = {
  link: ADDRESS,
  httpBaseUrl: "http://127.0.0.1:41234",
  wsBaseUrl: "ws://127.0.0.1:41234",
};

function native(ports: number[], open = true): QuotientLinkNative & { open: ReturnType<typeof vi.fn> } {
  let index = 0;
  return {
    pair: vi.fn(),
    open: vi.fn(async () => ({ port: ports[Math.min(index++, ports.length - 1)]! })),
    forget: vi.fn(),
    list: vi.fn(async () => [{ address: ADDRESS, name: "Desk", port: null, online: open, open }]),
    addListener: vi.fn(() => ({ remove: () => undefined })),
  };
}

describe("makeLinkedEndpoints", () => {
  it("asks the link for its port before every connect", async () => {
    const link = native([41234, 50001]);
    const endpoints = makeLinkedEndpoints(link, 50);
    expect(await Effect.runPromise(endpoints.resolve(saved))).toEqual({
      httpBaseUrl: "http://127.0.0.1:41234",
      wsBaseUrl: "ws://127.0.0.1:41234",
    });
    // The port taken after a restart, when the old one was busy.
    expect(await Effect.runPromise(endpoints.resolve(saved))).toEqual({
      httpBaseUrl: "http://127.0.0.1:50001",
      wsBaseUrl: "ws://127.0.0.1:50001",
    });
    expect(link.open).toHaveBeenCalledTimes(2);
    expect(link.open).toHaveBeenCalledWith(ADDRESS);
  });

  it("fails as transient while the computer is away, and blocked without the module", async () => {
    const away = await Effect.runPromiseExit(makeLinkedEndpoints(native([1], false), 20).resolve(saved));
    expect(Exit.isFailure(away) && JSON.stringify(away.cause)).toContain("ConnectionTransientError");
    const missing = await Effect.runPromiseExit(makeLinkedEndpoints(null, 20).resolve(saved));
    expect(Exit.isFailure(missing) && JSON.stringify(missing.cause)).toContain("unsupported");
  });

  it("asks for a new QR code when the phone forgot the computer", async () => {
    const link = native([1]);
    link.open.mockImplementation(async () => {
      throw Object.assign(new Error("gone"), { code: "ERR_LINK_UNKNOWN" });
    });
    const exit = await Effect.runPromiseExit(makeLinkedEndpoints(link, 20).resolve(saved));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("configuration");
  });
});
