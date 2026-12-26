import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  linkedConnectionId,
  makeLinkedEndpoints,
} from "@t3tools/client-runtime/connection";
import { type DesktopDeviceLinkBridge, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { forgetRemovedLinks, LINKED_ENDPOINT_TEXTS, makeDesktopLink } from "./desktopLink";

const peer = "peer-desk";

function bridge() {
  const value = {
    pair: vi.fn<DesktopDeviceLinkBridge["pair"]>(),
    open: vi.fn<DesktopDeviceLinkBridge["open"]>(async () => ({
      ok: true,
      value: { port: 41234, path: "/device-link/one/" },
    })),
    forget: vi.fn<DesktopDeviceLinkBridge["forget"]>(async () => ({ ok: true, value: null })),
    list: vi.fn<DesktopDeviceLinkBridge["list"]>(async () => ({
      ok: true,
      value: [{ address: peer, name: "Desk", port: 1, online: true, open: true }],
    })),
    onChange: vi.fn<DesktopDeviceLinkBridge["onChange"]>(() => () => undefined),
  };
  return { value, native: makeDesktopLink(value) };
}

const saved = {
  link: peer,
  httpBaseUrl: "http://127.0.0.1:41234/device-link/",
  wsBaseUrl: "ws://127.0.0.1:41234/device-link/",
};

describe("linked endpoints of the desktop app", () => {
  it("follow the port and the secret of the current run", async () => {
    const { value, native } = bridge();
    const { resolve } = makeLinkedEndpoints(native, LINKED_ENDPOINT_TEXTS, 20);
    expect(await Effect.runPromise(resolve(saved))).toEqual({
      httpBaseUrl: "http://127.0.0.1:41234/device-link/one/",
      wsBaseUrl: "ws://127.0.0.1:41234/device-link/one/",
    });
    value.open.mockResolvedValue({ ok: true, value: { port: 50001, path: "/device-link/two/" } });
    expect(await Effect.runPromise(resolve(saved))).toEqual({
      httpBaseUrl: "http://127.0.0.1:50001/device-link/two/",
      wsBaseUrl: "ws://127.0.0.1:50001/device-link/two/",
    });
  });

  it("tell a lost pairing, locked storage and a computer that is away apart", async () => {
    const { value, native } = bridge();
    const { resolve } = makeLinkedEndpoints(native, LINKED_ENDPOINT_TEXTS, 20);
    const problem = () => Effect.runPromise(Effect.flip(resolve(saved)));
    value.open.mockResolvedValueOnce({ ok: false, code: "ERR_LINK_UNKNOWN" });
    expect(await problem()).toMatchObject({
      _tag: "ConnectionBlockedError",
      ...LINKED_ENDPOINT_TEXTS.unknown,
    });
    value.open.mockResolvedValueOnce({ ok: false, code: "ERR_LINK_STORAGE" });
    expect(await problem()).toMatchObject({
      _tag: "ConnectionBlockedError",
      ...LINKED_ENDPOINT_TEXTS.storage,
    });
    value.list.mockResolvedValue({ ok: true, value: [] });
    expect(await problem()).toMatchObject({
      _tag: "ConnectionTransientError",
      ...LINKED_ENDPOINT_TEXTS.offline,
    });
  });
});

describe("forgetRemovedLinks", () => {
  function entry(name: string, options: { link?: string; via?: string } = {}) {
    const environmentId = EnvironmentId.make(name);
    const connectionId =
      options.link === undefined
        ? `bearer:${name}`
        : linkedConnectionId(environmentId, options.link);
    return {
      target: new BearerConnectionTarget({ environmentId, label: name, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: name,
          httpBaseUrl: saved.httpBaseUrl,
          wsBaseUrl: saved.wsBaseUrl,
          ...(options.link === undefined ? {} : { link: options.link }),
          ...(options.via === undefined ? {} : { via: EnvironmentId.make(options.via) }),
        }),
      ),
      enabled: true,
    } as unknown as ConnectionCatalogEntry;
  }

  it("forgets the link of a removed environment, even if the list still shows it", async () => {
    const { value, native } = bridge();
    const desk = entry("desk", { link: peer });
    await forgetRemovedLinks(native, { entry: desk }, [desk, entry("other")]);
    expect(value.forget).toHaveBeenCalledExactlyOnceWith(peer);
  });

  it("keeps a link another environment or route uses", async () => {
    const { value, native } = bridge();
    const desk = entry("desk", { link: peer });
    await forgetRemovedLinks(native, { entry: desk }, [entry("twin", { link: peer })]);
    const direct = entry("desk");
    const both = {
      ...direct,
      alternateRoutes: [{ target: desk.target, profile: desk.profile }],
    } as ConnectionCatalogEntry;
    const routeId = "bearer:desk";
    await forgetRemovedLinks(native, { entry: direct, routeId }, [both]);
    expect(value.forget).not.toHaveBeenCalled();
    // Now the link's own route goes.
    const linkRoute = linkedConnectionId(desk.target.environmentId, peer);
    await forgetRemovedLinks(native, { entry: desk, routeId: linkRoute }, [both]);
    expect(value.forget).toHaveBeenCalledExactlyOnceWith(peer);
  });

  it("leaves pairings of a server alone, and does nothing in a browser", async () => {
    const { value, native } = bridge();
    const attached = entry("desk", { link: peer, via: "here" });
    await forgetRemovedLinks(native, { entry: attached }, []);
    expect(value.forget).not.toHaveBeenCalled();
    // A server's own pairing does not keep this app's one alive.
    await forgetRemovedLinks(native, { entry: entry("desk", { link: peer }) }, [attached]);
    expect(value.forget).toHaveBeenCalledOnce();
    await forgetRemovedLinks(null, { entry: entry("desk", { link: peer }) }, []);
  });
});
