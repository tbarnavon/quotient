// The desktop app without a server of its own, against a real host: what the other computer sees
// of it, and what a request through its loopback port looks like there.
// oxlint-disable effecttsgo/node-builtin-import -- the host and the link are plain Node modules.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DeviceLinkClient } from "@t3tools/shared/deviceLink/client";
import type { LinkTiming } from "@t3tools/shared/deviceLink/link";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { isDirectRouteRequest } from "../auth/utils.ts";
import { DeviceLinkHost } from "./host.ts";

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

const until = (check: () => boolean) =>
  vi.waitFor(() => expect(check()).toBe(true), { timeout: 5000, interval: 5 });

async function webServer(): Promise<number> {
  const server = NodeHttp.createServer((request, response) => {
    const source = { source: request, headers: request.headers };
    response.end(
      JSON.stringify({
        url: request.url,
        authorization: request.headers.authorization,
        direct: isDirectRouteRequest(source as unknown as HttpServerRequest.HttpServerRequest),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as NodeNet.AddressInfo).port;
}

it("pairs the desktop app as a device that only opens this computer", async () => {
  const relay = await new TestRelay().listen();
  cleanups.push(() => relay.close());
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-link-test-"));
  cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  const host = new DeviceLinkHost({
    directory,
    name: "Desk",
    target: { host: "127.0.0.1", port: await webServer() },
    defaultRelayUrl: relay.url,
    unavailable: null,
    timing: quick,
  });
  cleanups.push(() => host.close());

  let stored: string | undefined;
  const start = () => {
    const client = new DeviceLinkClient({
      storage: { load: () => stored, save: (text) => void (stored = text) },
      name: "Laptop",
      allowedOrigins: ["quotient://app"],
      timing: quick,
      channelWaitMs: 3000,
    });
    cleanups.push(() => client.close());
    return client;
  };

  const invitation = await host.createInvitation(() => undefined);
  await until(() => relay.holds(invitation.link));
  const first = start();
  const paired = await first.pair(invitation.link);
  expect(paired.name).toBe("Desk");
  await until(() => host.status().devices[0]?.connected === true);
  const [device] = host.status().devices;
  // Nothing to open here and nobody to send work to.
  expect(device).toMatchObject({
    name: "Laptop",
    kind: "phone",
    allowed: true,
    allowsThis: null,
    environmentId: null,
    orchestrator: null,
  });

  const ask = async ({ port, path }: { port: number; path: string }) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}api/x`, {
      headers: { authorization: "Bearer token" },
    });
    return response.ok ? ((await response.json()) as unknown) : response.status;
  };
  const answer = { url: "/api/x", authorization: "Bearer token", direct: false };
  expect(await ask(paired)).toEqual(answer);
  first.close();
  await until(() => host.status().devices[0]?.connected === false);

  const second = start();
  expect(await ask(await second.open(paired.address))).toEqual(answer);
  expect(host.status().devices).toHaveLength(1);

  // Removed on the other computer: the relay connection stays, the way in is gone.
  await host.removeDevice(device!.address);
  await until(() => second.list()[0]?.open === false);
  second.forget(paired.address);
  expect(second.list()).toEqual([]);
});
