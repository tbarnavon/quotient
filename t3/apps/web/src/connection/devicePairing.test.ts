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
