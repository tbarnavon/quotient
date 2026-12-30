// oxlint-disable effecttsgo/node-builtin-import -- the host and the link are plain Node modules.
// oxlint-disable effecttsgo/global-timers -- waiting on real sockets, outside any runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  deriveAuthClientMetadata,
  isDirectRouteRequest,
  isTailscalePeerRequest,
  DEVICE_LINK_CLIENT_ADDRESS,
} from "../auth/utils.ts";
import { DeviceLinkHost, phoneName, type DeviceLinkHostOptions } from "./host.ts";
import { Link, type LinkTiming } from "@t3tools/shared/deviceLink/link";
import { frame, FRAME } from "@t3tools/shared/deviceLink/streams";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import { registerTunnelSocket } from "./tunnelSockets.ts";

const quick: Partial<LinkTiming> = {
  reconnectMin: 20,
  reconnectMax: 100,
  retry: 150,
  retryMax: 600,
  lost: 40,
  pairing: 2000,
  signIn: 2000,
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function temporaryDirectory(): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "phone-link-test-"));
  cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function relay(): Promise<TestRelay> {
  const server = await new TestRelay().listen();
  cleanups.push(() => server.close());
  return server;
}

function host(options: Partial<DeviceLinkHostOptions> = {}): DeviceLinkHost {
  const value = new DeviceLinkHost({
    directory: temporaryDirectory(),
    name: "Computer",
    target: { host: "127.0.0.1", port: 9 },
    defaultRelayUrl: undefined,
    unavailable: null,
    timing: quick,
    ...options,
  });
  cleanups.push(() => value.close());
  return value;
}

const until = (check: () => boolean) =>
  vi.waitFor(() => expect(check()).toBe(true), { timeout: 5000, interval: 5 });

describe("phoneName", () => {
  it("removes control and direction characters, bounds the length and never ends up empty", () => {
    expect(phoneName("  Ann's\u0000 Pi\u202exel\n ")).toBe("Ann's Pixel");
    expect([...phoneName("📱".repeat(200))]).toHaveLength(80);
    expect(phoneName(" \u200b\u0007 ")).toBe("Phone");
  });
});

describe("relay settings", () => {
  it("saves the relay, prefers it over the server's, and goes back to it when cleared", () => {
    const directory = temporaryDirectory();
    const first = host({ directory, defaultRelayUrl: "https://server.example.com" });
    expect(first.status()).toMatchObject({
      relayUrl: "https://server.example.com",
      relaySource: "server",
    });

    first.setRelayUrl("  https://mine.example.com/relay/  ");
    const second = host({ directory, defaultRelayUrl: "https://server.example.com" });
    expect(second.status()).toMatchObject({
      relayUrl: "https://mine.example.com/relay",
      relaySource: "settings",
    });

    expect(() => second.setRelayUrl("http://example.com")).toThrow(/relay URL/);
    expect(second.status().relayUrl).toBe("https://mine.example.com/relay");

    second.setRelayUrl(null);
    expect(second.status()).toMatchObject({
      relayUrl: "https://server.example.com",
      relaySource: "server",
    });
  });

  it("reports no relay, and an unusable server relay as an error", () => {
    expect(host().status()).toMatchObject({ relayUrl: null, relaySource: null, error: null });
    expect(host({ defaultRelayUrl: "ftp://example.com" }).status().error).toMatch(/relay URL/);
  });
});

describe("invitations", () => {
  it("discards a cancelled invitation exactly once", async () => {
    const server = await relay();
    const value = host({ defaultRelayUrl: server.url });
    const discard = vi.fn();
    const invitation = await value.createInvitation(discard);
    expect(value.status().invitation).toEqual({
      id: invitation.id,
      expiresAt: invitation.expiresAt,
    });

    value.cancelInvitation("another");
    expect(discard).not.toHaveBeenCalled();
    value.cancelInvitation(invitation.id);
    value.cancelInvitation(invitation.id);
    value.cancelInvitation();
    value.close();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(value.status()).toMatchObject({ invitation: null, connection: "off" });
  });

  it("discards a replaced invitation exactly once, and the open one on close", async () => {
    const server = await relay();
    const value = host({ defaultRelayUrl: server.url });
    const first = vi.fn();
    const second = vi.fn();
    const replaced = await value.createInvitation(first);
    const current = await value.createInvitation(second);
    value.cancelInvitation(replaced.id);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(value.status().invitation?.id).toBe(current.id);
    value.close();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("discards an expired invitation exactly once", async () => {
    const server = await relay();
    const value = host({ defaultRelayUrl: server.url, timing: { ...quick, invitation: 150 } });
    const discard = vi.fn();
    await value.createInvitation(discard);
    await until(() => value.status().invitation === null);
    value.cancelInvitation();
    value.close();
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("discards exactly once when there is no invitation to give", async () => {
    const server = await relay();
    const none = vi.fn();
    await expect(host().createInvitation(none)).rejects.toThrow("Set a relay address first.");
    expect(none).toHaveBeenCalledTimes(1);

    const unavailable = vi.fn();
    await expect(
      host({ defaultRelayUrl: server.url, unavailable: "policy" }).createInvitation(unavailable),
    ).rejects.toThrow(/not available/);
    expect(unavailable).toHaveBeenCalledTimes(1);

    const cancelled = vi.fn();
    const value = host({ defaultRelayUrl: server.url });
    const pending = value.createInvitation(cancelled);
    value.cancelInvitation();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });
});

/** What this server's request checks make of one request. */
function classify(request: NodeHttp.IncomingMessage) {
  const input = {
    source: request,
    headers: request.headers as Record<string, string>,
  } as unknown as HttpServerRequest.HttpServerRequest;
  return {
    direct: isDirectRouteRequest(input),
    tailscale: isTailscalePeerRequest(input),
    address: deriveAuthClientMetadata({ request: input }).ipAddress,
  };
}

async function webServer(): Promise<number> {
  const server = NodeHttp.createServer((request, response) => {
    response.end(JSON.stringify(classify(request)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as NodeNet.AddressInfo).port;
}

const request = (port: number) =>
  `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Forwarded-For: 100.100.1.1\r\nConnection: close\r\n\r\n`;

describe("a paired phone", () => {
  it("pairs through the relay, is treated as remote over a stream, and can be removed", async () => {
    const server = await relay();
    const port = await webServer();
    const value = host({ defaultRelayUrl: server.url, target: { host: "127.0.0.1", port } });
    const discard = vi.fn();
    const invitation = await value.createInvitation(discard);
    await until(() => server.holds(invitation.link));

    const phone = new Link({
      directory: temporaryDirectory(),
      name: "Ann's\u202e Pixel",
      timing: quick,
    });
    cleanups.push(() => phone.close());
    const frames: Array<Buffer> = [];
    phone.on("message", (_address, data) => frames.push(data));
    const computer = await phone.acceptInvitation(invitation.link);
    await until(() => value.status().devices[0]?.connected === true);
    await until(() => phone.list()[0]?.open === true);

    expect(value.status()).toMatchObject({
      invitation: null,
      connection: "ready",
      paired: { invitationId: invitation.id, name: "Ann's Pixel" },
      devices: [
        {
          name: "Ann's Pixel",
          kind: "phone",
          online: true,
          connected: true,
          allowed: true,
          allowsThis: null,
          environmentId: null,
          orchestrator: null,
        },
      ],
    });
    expect(discard).not.toHaveBeenCalled();

    await phone.send(computer, frame(FRAME.open, 1));
    await phone.send(computer, frame(FRAME.data, 1, Buffer.from(request(port))));
    await until(() => frames.some((bytes) => bytes.readUInt8(0) === FRAME.end));
    const response = Buffer.concat(
      frames.filter((bytes) => bytes.readUInt8(0) === FRAME.data).map((bytes) => bytes.subarray(5)),
    ).toString();
    expect(response).toContain("200 OK");
    expect(JSON.parse(response.slice(response.indexOf("{"), response.lastIndexOf("}") + 1))).toEqual(
      { direct: false, tailscale: false, address: DEVICE_LINK_CLIENT_ADDRESS },
    );

    // The same request from a real local client keeps its local treatment.
    const local = await new Promise<string>((resolve, reject) => {
      NodeHttp.get(
        { host: "127.0.0.1", port, headers: { "x-forwarded-for": "100.100.1.1" } },
        (incoming) => {
          let body = "";
          incoming.on("data", (chunk) => (body += chunk));
          incoming.on("end", () => resolve(body));
        },
      ).on("error", reject);
    });
    expect(JSON.parse(local)).toMatchObject({ direct: true, address: "100.100.1.1" });

    await value.removeDevice(value.status().devices[0]!.address);
    expect(value.status()).toMatchObject({ devices: [], paired: null, connection: "off" });
    expect(discard).not.toHaveBeenCalled();
  });

  it("is not taken for a tailnet peer when the server listens on a tailnet address", () => {
    const server = { address: "100.100.0.1", port: 3773 };
    const socket = {
      localAddress: "100.100.0.1",
      localPort: 4000,
      remoteAddress: server.address,
      remotePort: server.port,
      once: () => socket,
    };
    registerTunnelSocket(socket as unknown as NodeNet.Socket);
    const from = (remotePort: number) =>
      ({
        source: {
          socket: {
            remoteAddress: "::ffff:100.100.0.1",
            remotePort,
            localAddress: `::ffff:${server.address}`,
            localPort: server.port,
          },
        },
        headers: {},
      }) as unknown as HttpServerRequest.HttpServerRequest;
    expect(isTailscalePeerRequest(from(4001))).toBe(true);
    expect(isTailscalePeerRequest(from(4000))).toBe(false);
    expect(isDirectRouteRequest(from(4000))).toBe(false);
  });
});
