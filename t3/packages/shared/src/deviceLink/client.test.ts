// oxlint-disable effecttsgo/node-builtin-import -- the link is a plain Node module.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { TestRelay } from "../testing/linkRelay.ts";
import { DeviceLinkClient, type DeviceLinkClientOptions } from "./client.ts";
import { Link, type LinkStorage, type LinkTiming } from "./link.ts";
import { PeerStreams } from "./streams.ts";

const quick: Partial<LinkTiming> = {
  reconnectMin: 20,
  reconnectMax: 100,
  retry: 150,
  retryMax: 600,
  lost: 40,
  pairing: 1000,
  signIn: 1000,
};
const APP = "quotient://app";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

class Memory implements LinkStorage {
  text: string | undefined;
  broken = false;
  load(): string | undefined {
    if (this.broken) throw new Error("locked");
    return this.text;
  }
  save(text: string): void {
    if (this.broken) throw new Error("locked");
    this.text = text;
  }
}

async function relay(): Promise<TestRelay> {
  const value = await new TestRelay().listen();
  cleanups.push(() => value.close());
  return value;
}

function client(options: Partial<DeviceLinkClientOptions> = {}): DeviceLinkClient {
  const value = new DeviceLinkClient({
    storage: new Memory(),
    name: "Laptop",
    allowedOrigins: [APP],
    timing: quick,
    channelWaitMs: 1500,
    ...options,
  });
  cleanups.push(() => value.close());
  return value;
}

/** Another computer: its server answers with its name and what it was sent. */
async function computer(server: TestRelay, name: string) {
  const web = NodeHttp.createServer((request, response) => {
    if (request.url === "/hang") return;
    response.end(JSON.stringify({ name, url: request.url, headers: request.headers }));
  });
  web.on("upgrade", (_request, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  const { port } = web.address() as NodeNet.AddressInfo;
  const link = new Link({ storage: new Memory(), name, relay: server.url, timing: quick });
  const streams = new PeerStreams({
    send: (address, data) => link.send(address, data),
    connect: () => NodeNet.connect({ host: "127.0.0.1", port, allowHalfOpen: true }),
  });
  link.on("message", (address, data) => streams.receive(address, data));
  cleanups.push(() => {
    link.close();
    streams.close();
    web.closeAllConnections();
    web.close();
  });
  const invite = async () => {
    const text = await link.createInvitation();
    await vi.waitFor(() => expect(server.holds(text)).toBe(true));
    return text;
  };
  return { link, invite };
}

function get(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: NodeHttp.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    NodeHttp.get(url, { headers, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode!, body, headers: response.headers }),
      );
      response.on("error", reject);
    }).on("error", reject);
  });
}

const base = ({ port, path }: { port: number; path: string }) => `http://127.0.0.1:${port}${path}`;

describe("DeviceLinkClient", () => {
  it("pairs, reaches the other server, and is reopened from its storage on a new port", async () => {
    const server = await relay();
    const desk = await computer(server, "Desk");
    const storage = new Memory();
    const first = client({ storage });
    const paired = await first.pair(await desk.invite());
    expect(paired).toMatchObject({ address: desk.link.address, name: "Desk" });
    expect(desk.link.list()).toMatchObject([{ name: "Laptop" }]);

    const answer = await get(`${base(paired)}api/x?y=1`, { origin: APP, cookie: "a=b" });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ name: "Desk", url: "/api/x?y=1" });
    expect(JSON.parse(answer.body).headers).not.toHaveProperty("cookie");
    expect(answer.headers["content-security-policy"]).toBe("sandbox");
    first.close();

    const second = client({ storage });
    const opened = await second.open(paired.address);
    expect(opened.path).not.toBe(paired.path);
    // Asked at once: the request waits for the channel.
    expect((await get(base(opened))).status).toBe(200);
    expect((await get(`http://127.0.0.1:${opened.port}${paired.path}`)).status).toBe(404);
  });

  it("carries a WebSocket upgrade both ways", async () => {
    const desk = await computer(await relay(), "Desk");
    const paired = await client().pair(await desk.invite());
    const echoed = await new Promise<string>((resolve, reject) => {
      const request = NodeHttp.request(`${base(paired)}ws`, {
        headers: { connection: "Upgrade", upgrade: "websocket" },
      });
      request.on("upgrade", (_response, socket: NodeStream.Duplex) => {
        socket.once("data", (data: Buffer) => {
          resolve(data.toString());
          socket.destroy();
        });
        socket.write("ping");
      });
      request.on("error", reject);
      request.end();
    });
    expect(echoed).toBe("ping");
  });

  it("keeps two computers apart and forgets only one", async () => {
    const server = await relay();
    const [desk, tower] = [await computer(server, "Desk"), await computer(server, "Tower")];
    const storage = new Memory();
    const value = client({ storage });
    const one = await value.pair(await desk.invite());
    const two = await value.pair(await tower.invite());
    expect(two.port).toBe(one.port);
    expect(JSON.parse((await get(base(one))).body).name).toBe("Desk");
    expect(JSON.parse((await get(base(two))).body).name).toBe("Tower");

    value.forget(one.address);
    expect((await get(base(one))).status).toBe(404);
    expect((await get(base(two))).status).toBe(200);
    expect(value.list().map((peer) => peer.name)).toEqual(["Tower"]);
    expect(storage.text).not.toContain(one.address);
    await expect(value.open(one.address)).rejects.toMatchObject({ code: "ERR_LINK_UNKNOWN" });
    expect(() => value.forget(one.address)).toThrow(
      expect.objectContaining({ code: "ERR_LINK_UNKNOWN" }),
    );
  });

  it("refuses other web pages, other names for this computer and wrong secrets", async () => {
    const desk = await computer(await relay(), "Desk");
    const paired = await client().pair(await desk.invite());
    const url = base(paired);
    expect((await get(url, { origin: "https://evil.example" })).status).toBe(403);
    expect((await get(url, { origin: "null" })).status).toBe(403);
    expect((await get(url, { host: `evil.example:${paired.port}` })).status).toBe(403);
    expect((await get(url, { host: `localhost:${paired.port}` })).status).toBe(403);
    expect((await get(`http://127.0.0.1:${paired.port}/`)).status).toBe(404);
    const wrong = `/device-link/${"A".repeat(43)}/`;
    expect((await get(`http://127.0.0.1:${paired.port}${wrong}`)).status).toBe(404);
    const upgrade = await new Promise<number>((resolve, reject) => {
      NodeHttp.get(
        url,
        {
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            origin: "https://evil.example",
          },
        },
        (response) => resolve(response.statusCode!),
      ).on("error", reject);
    });
    expect(upgrade).toBe(403);
  });

  it("lets a paired computer open nothing here", async () => {
    const desk = await computer(await relay(), "Desk");
    const value = client();
    await value.pair(await desk.invite());
    await vi.waitFor(() => expect(desk.link.list()[0]?.open).toBe(true));
    const answer = new Promise<Buffer>((resolve) =>
      desk.link.on("message", (_address, data) => resolve(data)),
    );
    await desk.link.send(desk.link.list()[0]!.address, Buffer.from([1, 0x80, 0, 0, 1]));
    // A reset.
    expect((await answer).readUInt8(0)).toBe(4);
  });

  it("tells a damaged, a used and a relayless invitation apart, and keeps none", async () => {
    const server = await relay();
    const desk = await computer(server, "Desk");
    const storage = new Memory();
    const value = client({ storage });
    const error = await value.pair("quotient-link:c2VjcmV0").catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "ERR_LINK_INVALID" });
    expect(String(error)).not.toContain("c2VjcmV0");

    const used = await desk.invite();
    await client().pair(used);
    await expect(value.pair(used)).rejects.toMatchObject({ code: "ERR_LINK_REFUSED" });

    const lost = await desk.invite();
    server.close();
    await expect(value.pair(lost)).rejects.toMatchObject({ code: "ERR_LINK_RELAY" });
    expect(value.list()).toEqual([]);
    expect(JSON.parse(storage.text!).peers).toEqual([]);
  });

  it("times out when the other computer never answers", async () => {
    const server = await relay();
    const desk = await computer(server, "Desk");
    const invitation = await desk.invite();
    // The relay lets this one in, but nobody holds the pairing key it needs.
    const value = JSON.parse(Buffer.from(invitation.slice(14), "base64url").toString());
    value.key = Buffer.alloc(32, 7).toString("base64url");
    const altered = `quotient-link:${Buffer.from(JSON.stringify(value)).toString("base64url")}`;
    await expect(client().pair(altered)).rejects.toMatchObject({ code: "ERR_LINK_TIMEOUT" });
  });

  it("says when its storage cannot be used", async () => {
    const storage = new Memory();
    storage.broken = true;
    expect(() => client({ storage })).toThrow(
      expect.objectContaining({ code: "ERR_LINK_STORAGE" }),
    );
    storage.broken = false;
    storage.text = '{"addressKey":"secret"';
    expect(() => client({ storage })).toThrow("The saved pairings cannot be used.");

    storage.text = undefined;
    const value = client({ storage });
    const desk = await computer(await relay(), "Desk");
    storage.broken = true;
    await expect(value.pair(await desk.invite())).rejects.toMatchObject({
      code: "ERR_LINK_STORAGE",
    });
    expect(value.list()).toEqual([]);
  });

  it("ends what was under way and connects again after a wake", async () => {
    const desk = await computer(await relay(), "Desk");
    const value = client();
    const paired = await value.pair(await desk.invite());
    expect((await get(base(paired))).status).toBe(200);
    const hanging = get(`${base(paired)}hang`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    value.reconnect();
    expect((await hanging).status).toBe(502);
    expect((await get(base(paired))).status).toBe(200);
  });

  it("answers 502 while the other computer is away", async () => {
    const desk = await computer(await relay(), "Desk");
    const value = client({ channelWaitMs: 100 });
    const paired = await value.pair(await desk.invite());
    desk.link.close();
    await vi.waitFor(() => expect(value.list()[0]?.open).toBe(false));
    expect((await get(base(paired))).status).toBe(502);
  });
});
