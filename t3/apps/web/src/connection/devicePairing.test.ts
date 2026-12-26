import type { DeviceLinkNative } from "@t3tools/client-runtime/connection";
import { DeviceLinkError, EnvironmentId, type DeviceAccess } from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { checkPastedLink, connectDevice, type DevicePairingActions } from "./devicePairing";

const primary = { environmentId: EnvironmentId.make("here"), httpBaseUrl: "http://127.0.0.1:3773/" };
const desk = EnvironmentId.make("desk");
const access: DeviceAccess = {
  address: "peer-desk",
  name: "Desk",
  environmentId: desk,
  path: "/device-link/s3cret/",
  credential: "one-time",
};
const text = formatDevicePairing({ link: "quotient-link:abc", token: "TOKEN" });

function actions() {
  return {
    join: vi.fn<DevicePairingActions["join"]>(async () => AsyncResult.success(access)),
    open: vi.fn<DevicePairingActions["open"]>(async () => AsyncResult.success(access)),
    register: vi.fn<DevicePairingActions["register"]>(async () => AsyncResult.success(desk)),
  };
}

describe("checkPastedLink", () => {
  it("tells an empty, a damaged and a foreign text apart", () => {
    expect(checkPastedLink("  ")).toBe("empty");
    expect(checkPastedLink("https://desk.example/pair#token=x")).toBe("not-a-link");
    expect(checkPastedLink(`${text.slice(0, -6)}!!`)).toBe("damaged");
    expect(checkPastedLink(` ${text}\n`)).toBeNull();
  });
});

describe("connectDevice", () => {
  it("joins through this client's server, then saves the computer like any other", async () => {
    const run = actions();
    const confirmKnown = async () => true;
    const outcome = await connectDevice(
      { _tag: "Join", text: ` ${text} `, allow: true },
      primary,
      run,
      confirmKnown,
    );
    expect(outcome).toEqual({ _tag: "Connected", environmentId: desk, name: "Desk" });
    expect(run.join).toHaveBeenCalledExactlyOnceWith({
      environmentId: primary.environmentId,
      input: { text, allow: true },
    });
    expect(run.register).toHaveBeenCalledExactlyOnceWith({
      host: "http://127.0.0.1:3773/device-link/s3cret/",
      pairingCode: "one-time",
      link: "peer-desk",
      via: primary.environmentId,
      // Saved without the secret, which changes when the server restarts.
      savedHttpBaseUrl: "http://127.0.0.1:3773/device-link/",
      confirmKnown,
    });
  });

  it("passes the switch on, off included", async () => {
    const run = actions();
    await connectDevice({ _tag: "Join", text, allow: false }, primary, run);
    expect(run.join.mock.calls[0]![0].input.allow).toBe(false);
  });

  it("sends nothing for a text that is not a pairing link", async () => {
    const run = actions();
    expect(await connectDevice({ _tag: "Join", text: "hello", allow: true }, primary, run)).toEqual(
      { _tag: "Invalid", problem: "not-a-link" },
    );
    expect(run.join).not.toHaveBeenCalled();
  });

  it("needs a server of its own", async () => {
    const run = actions();
    expect(await connectDevice({ _tag: "Join", text, allow: true }, null, run)).toEqual({
      _tag: "NoPrimary",
    });
    expect(run.join).not.toHaveBeenCalled();
  });

  it("saves nothing when joining fails", async () => {
    const failure = AsyncResult.failure<never, unknown>(
      Cause.fail(new DeviceLinkError({ detail: "This link has expired" })),
    );
    const run = actions();
    run.join.mockResolvedValue(failure);
    const outcome = await connectDevice({ _tag: "Join", text, allow: true }, primary, run);
    expect(outcome).toEqual({ _tag: "PairingFailed", result: failure });
    expect(run.register).not.toHaveBeenCalled();
  });

  it("reports a pairing that could not be saved here, such as one the user declined", async () => {
    const failure = AsyncResult.failure<never, unknown>(Cause.fail(new Error("Pairing cancelled.")));
    const run = actions();
    run.register.mockResolvedValue(failure);
    const outcome = await connectDevice(
      { _tag: "Join", text, allow: true },
      primary,
      run,
      async () => false,
    );
    expect(outcome).toEqual({ _tag: "SaveFailed", name: "Desk", result: failure });
  });

  it("refuses a path outside the device link", async () => {
    const run = actions();
    run.open.mockResolvedValue(AsyncResult.success({ ...access, path: "/api/other/" }));
    expect(
      await connectDevice({ _tag: "Open", address: "peer-desk" }, primary, run),
    ).toEqual({ _tag: "BadAddress" });
    expect(run.register).not.toHaveBeenCalled();
  });

  it("opens a computer paired already with a fresh code", async () => {
    const run = actions();
    const outcome = await connectDevice({ _tag: "Open", address: "peer-desk" }, primary, run);
    expect(outcome._tag).toBe("Connected");
    expect(run.open).toHaveBeenCalledExactlyOnceWith({
      environmentId: primary.environmentId,
      input: { address: "peer-desk" },
    });
    expect(run.join).not.toHaveBeenCalled();
  });
});

describe("connectDevice without a server", () => {
  const address = "peer-desk";
  function own(inUse = false) {
    const native = {
      pair: vi.fn<DeviceLinkNative["pair"]>(async () => ({
        address,
        name: "Desk",
        port: 41234,
        path: "/device-link/s3cret/",
      })),
      open: vi.fn<DeviceLinkNative["open"]>(),
      forget: vi.fn<DeviceLinkNative["forget"]>(async () => undefined),
      list: vi.fn<DeviceLinkNative["list"]>(async () => []),
      addListener: vi.fn<DeviceLinkNative["addListener"]>(),
    };
    return { native, inUse: () => inUse };
  }
  const join = { _tag: "Join", text, allow: true } as const;

  it("pairs over the app's own link and saves the computer without the secret", async () => {
    const run = actions();
    const link = own();
    const confirmKnown = async () => true;
    expect(await connectDevice(join, null, run, confirmKnown, link)).toEqual({
      _tag: "Connected",
      environmentId: desk,
      name: "Desk",
    });
    expect(link.native.pair.mock.calls[0]![0]).toBe("quotient-link:abc");
    expect(run.join).not.toHaveBeenCalled();
    expect(run.register).toHaveBeenCalledExactlyOnceWith({
      host: "http://127.0.0.1:41234/device-link/s3cret/",
      pairingCode: "TOKEN",
      link: address,
      savedHttpBaseUrl: "http://127.0.0.1:41234/device-link/",
      confirmKnown,
    });
    expect(link.native.forget).not.toHaveBeenCalled();
  });

  it("prefers this client's server", async () => {
    const run = actions();
    const link = own();
    await connectDevice(join, primary, run, undefined, link);
    expect(run.join).toHaveBeenCalledOnce();
    expect(link.native.pair).not.toHaveBeenCalled();
  });

  it("passes the link's reason on and saves nothing", async () => {
    const run = actions();
    const link = own();
    link.native.pair.mockRejectedValue(Object.assign(new Error(), { code: "ERR_LINK_RELAY" }));
    expect(await connectDevice(join, null, run, undefined, link)).toEqual({
      _tag: "LinkFailed",
      code: "ERR_LINK_RELAY",
    });
    expect(run.register).not.toHaveBeenCalled();
  });

  it("forgets the link when the computer could not be saved, unless one uses it", async () => {
    const failure = AsyncResult.failure<never, unknown>(Cause.fail(new Error("Pairing cancelled.")));
    for (const inUse of [false, true]) {
      const run = actions();
      run.register.mockResolvedValue(failure);
      const link = own(inUse);
      expect(await connectDevice(join, null, run, async () => false, link)).toEqual({
        _tag: "PairingFailed",
        result: failure,
      });
      expect(link.native.forget).toHaveBeenCalledTimes(inUse ? 0 : 1);
    }
  });

  it("refuses a damaged text and a path outside the link", async () => {
    const run = actions();
    const link = own();
    expect(
      await connectDevice({ ...join, text: `${text.slice(0, -6)}!!` }, null, run, undefined, link),
    ).toEqual({ _tag: "Invalid", problem: "damaged" });
    expect(link.native.pair).not.toHaveBeenCalled();
    link.native.pair.mockResolvedValue({ address, name: "Desk", port: 1, path: "/api/" });
    expect(await connectDevice(join, null, run, undefined, link)).toEqual({ _tag: "BadAddress" });
    expect(link.native.forget).toHaveBeenCalledExactlyOnceWith(address);
  });
});
