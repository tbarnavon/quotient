// Two whole computers pairing through an in-process relay, each with its own HTTP server.
// oxlint-disable effecttsgo/node-builtin-import -- the hosts and the link are plain Node modules.
// oxlint-disable effecttsgo/global-timers -- waiting on real sockets, outside any runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  QuotientEnvironmentsChange,
  QuotientEnvironmentsView,
  QuotientLinkedEnvironment,
} from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEVICE_LINK_CLIENT_ADDRESS, deriveAuthClientMetadata } from "../auth/utils.ts";
import type { CoreEnvironments } from "./corePairing.ts";
import { DeviceLinkHost, type DeviceLinkHostOptions } from "./host.ts";
import { Link, type LinkTiming } from "@t3tools/shared/deviceLink/link";
import { frame, FRAME } from "@t3tools/shared/deviceLink/streams";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import { isTunnelPeer, registerTunnelSocket, requestDevice } from "./tunnelSockets.ts";

const quick: Partial<LinkTiming> = {
  reconnectMin: 20,
  reconnectMax: 100,
  retry: 150,
  retryMax: 600,
  lost: 40,
  pairing: 3000,
  signIn: 2000,
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function temporaryDirectory(): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "device-link-test-"));
  cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function relay(): Promise<TestRelay> {
  const server = await new TestRelay().listen();
  cleanups.push(() => server.close());
  return server;
}

const until = (check: () => boolean, timeout = 8000) =>
  vi.waitFor(() => expect(check()).toBe(true), { timeout, interval: 10 });

/** Directories of two computers, the one with the lower device address first. */
function orderedDirectories(): [string, string] {
  const [low, high] = [temporaryDirectory(), temporaryDirectory()]
    .map((directory) => {
      const link = new Link({ directory, relay: null, name: "x", timing: quick });
      const { address } = link;
      link.close();
      return { directory, address };
    })
    .toSorted((a, b) => (a.address < b.address ? -1 : 1));
  return [low!.directory, high!.directory];
}

/** A Quotient core, as far as its environment settings go. Pairs with other fakes directly. */
class FakeCore implements CoreEnvironments {
  static readonly invitations = new Map<string, FakeCore>();
  static readonly all = new Map<string, FakeCore>();
  /** The channels between the cores are closed, though the pairings are fine. */
  static cut = false;
  /** Holds up the answer to an acceptance until it resolves. */
  gate: Promise<void> | undefined;
  /** How long forgetting takes, as over HTTP. */
  slow = 0;
  view: QuotientEnvironmentsView;
  ready = true;
  readonly changes: Array<QuotientEnvironmentsChange> = [];

  constructor(address: string, environments: Array<QuotientLinkedEnvironment> = []) {
    this.view = {
      enabled: false,
      name: "Quotient",
      relay: null,
      address,
      relays: [],
      invitation: null,
      environments,
      tasks: [],
    };
    FakeCore.all.set(address, this);
    FakeCore.cut = false;
  }

  /** Pairs two cores, as their users would by hand. */
  static pairByHand(a: FakeCore, b: FakeCore): void {
    a.add(b.view.address!);
    b.add(a.view.address!);
  }

  read = async (): Promise<QuotientEnvironmentsView> => {
    if (!this.ready) throw new Error("Quotient is starting.");
    return this.shown();
  };

  update = async (change: QuotientEnvironmentsChange): Promise<QuotientEnvironmentsView> => {
    if (!this.ready) throw new Error("Quotient is starting.");
    this.changes.push(change);
    switch (change.action) {
      case "configure":
        this.view = {
          ...this.view,
          ...(change.name === undefined ? {} : { name: change.name }),
          ...(change.relay === undefined ? {} : { relay: change.relay }),
        };
        break;
      case "enable":
        this.view = { ...this.view, enabled: change.enabled };
        break;
      case "invite": {
        if (this.view.relay === null) {
          throw new Error("Set a relay before inviting another environment");
        }
        const link = `quotient-link:${Buffer.from(this.view.address! + Math.random()).toString("base64url")}`;
        FakeCore.invitations.set(link, this);
        this.view = { ...this.view, invitation: { expiresAt: Date.now() + 60_000 } };
        return { ...this.shown(), invitation: { expiresAt: this.view.invitation!.expiresAt, link } };
      }
      case "cancel_invitation":
        this.view = { ...this.view, invitation: null };
        break;
      case "accept": {
        const inviter = FakeCore.invitations.get(change.link);
        if (inviter === undefined || inviter.view.invitation === null) throw new Error("Expired");
        FakeCore.invitations.delete(change.link);
        inviter.view = { ...inviter.view, invitation: null };
        FakeCore.pairByHand(inviter, this);
        await this.gate;
        break;
      }
      case "forget":
        if (this.slow > 0) await new Promise((resolve) => setTimeout(resolve, this.slow));
        this.view = {
          ...this.view,
          environments: this.view.environments.filter((env) => env.address !== change.address),
        };
        break;
      case "allow_work":
        this.view = {
          ...this.view,
          environments: this.view.environments.map((env) =>
            env.address === change.address ? { ...env, allowWork: change.allowed } : env,
          ),
        };
        break;
      default:
        break;
    }
    return this.shown();
  };

  allowsWorkFrom(address: string | null | undefined): boolean | undefined {
    return this.view.environments.find((env) => env.address === address)?.allowWork;
  }

  count(action: QuotientEnvironmentsChange["action"]): number {
    return this.changes.filter((change) => change.action === action).length;
  }

  add(address: string, allowWork = false): void {
    this.view = {
      ...this.view,
      environments: [
        ...this.view.environments.filter((env) => env.address !== address),
        { address, name: "Other", relay: "x", online: true, open: true, allowWork },
      ],
    };
  }

  private shown(): QuotientEnvironmentsView {
    return {
      ...this.view,
      address: this.view.enabled ? this.view.address : null,
      // A channel needs both cores running, each with the other in its list.
      environments: this.view.environments.map((env) => {
        const other = FakeCore.all.get(env.address);
        const open =
          !FakeCore.cut &&
          other?.ready === true &&
          other.view.environments.some((entry) => entry.address === this.view.address);
        return { ...env, open };
      }),
    };
  }
}

const coreAddress = (letter: string) => letter.repeat(43);

interface Machine {
  readonly host: DeviceLinkHost;
  readonly port: number;
  readonly directory: string;
  readonly revoked: Array<string>;
  readonly codes: Array<ReadonlyArray<string>>;
  readonly requests: Array<NodeHttp.IncomingMessage>;
  /** Revokes a session of this server, as the session store would report it. */
  readonly invalidate: (sessionId: string) => void;
  readonly watched: Set<string>;
}

const SCOPES = ["orchestration:read", "orchestration:operate"];
/** How long a core pairing is doubted here before it is dropped. */
const GONE = 400;
/** A direct client of a server, such as its own browser. */
const ADMIN = { sessionId: "admin-session", scopes: SCOPES };

async function machine(
  name: string,
  relayUrl: string | undefined,
  options: Omit<Partial<DeviceLinkHostOptions>, "core"> & {
    readonly core?: FakeCore;
    readonly directory?: string;
  } = {},
): Promise<Machine> {
  const { core, directory: given, ...rest } = options;
  const directory = given ?? temporaryDirectory();
  const revoked: Array<string> = [];
  const codes: Array<ReadonlyArray<string>> = [];
  const requests: Array<NodeHttp.IncomingMessage> = [];
  const watchers = new Map<string, () => void>();
  let host: DeviceLinkHost | undefined;
  const server = NodeHttp.createServer((request, response) => {
    if (host?.handleRequest(request, response)) return;
    requests.push(request);
    const device = requestDevice(request);
    if (request.url?.startsWith("/login") && device !== undefined) {
      const session = new URL(request.url, "http://x").searchParams.get("session");
      host?.recordSession(device, session ?? `${name}-session`, false, host.grantOf(device));
    }
    if (request.url === "/echo") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      request.pipe(response);
      return;
    }
    request.resume();
    request.once("end", () => {
      response.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "t3_session=stolen; Path=/",
        "service-worker-allowed": "/",
        "content-security-policy": "default-src *",
        "x-own": "kept",
      });
      response.end(
        JSON.stringify({
          name,
          url: request.url,
          headers: request.headers,
          device: device ?? null,
          address: deriveAuthClientMetadata({
            request: {
              source: request,
              headers: request.headers,
            } as unknown as HttpServerRequest.HttpServerRequest,
          }).ipAddress,
        }),
      );
    });
  });
  server.on("upgrade", (request, socket, head) => {
    if (host?.handleUpgrade(request, socket, head)) return;
    requests.push(request);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: a=b\r\nX-Path: ${request.url}\r\n\r\n`,
    );
    if (head.length > 0) socket.write(head);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as NodeNet.AddressInfo).port;
  host = new DeviceLinkHost({
    directory,
    name,
    target: { host: "127.0.0.1", port },
    defaultRelayUrl: relayUrl,
    unavailable: null,
    timing: quick,
    environmentId: `environment-${name}`,
    issueCode: async (scopes) => {
      codes.push(scopes);
      return `code-${name}-${codes.length}`;
    },
    revokeSessions: async (ids) => {
      revoked.push(...ids);
    },
    core: async () => core,
    coreTiming: { retryMin: 20, retryMax: 200, idle: 100, settle: 2000, gone: GONE },
    channelWait: 4000,
    watchSession: (sessionId, _proof, invalid) => {
      watchers.set(sessionId, invalid);
      return () => watchers.delete(sessionId);
    },
    ...rest,
  });
  host.start();
  cleanups.push(() => {
    host.close();
    server.closeAllConnections();
    server.close();
  });
  const invalidate = (sessionId: string) => {
    const invalid = watchers.get(sessionId);
    watchers.delete(sessionId);
    invalid?.();
  };
  return {
    host,
    port,
    directory,
    revoked,
    codes,
    requests,
    invalidate,
    get watched() {
      return new Set(watchers.keys());
    },
  };
}

/** B joins A's invitation, as the web client of B would. */
async function pair(server: TestRelay, a: Machine, b: Machine, allow = true) {
  const invitation = await a.host.createInvitation(() => undefined, SCOPES);
  await until(() => server.holds(invitation.link));
  const text = formatDevicePairing({ link: invitation.link, token: "token-of-a" });
  const access = await b.host.joinDevice(text, allow, ADMIN);
  const addressOfB = a.host.status().devices[0]!.address;
  await until(() => a.host.status().devices[0]?.kind === "computer");
  return { access, addressOfA: access.address, addressOfB };
}

function get(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    NodeHttp.get({ host: "127.0.0.1", port, path, headers, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
      );
    }).on("error", reject);
  });
}

function post(port: number, path: string, body: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.request(
      { host: "127.0.0.1", port, path, method: "POST", agent: false },
      (response) => {
        const parts: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => parts.push(chunk));
        response.on("end", () => resolve(Buffer.concat(parts)));
      },
    );
    request.on("error", reject);
    // Written in pieces, so neither side holds the whole body first.
    let offset = 0;
    const next = () => {
      while (offset < body.length) {
        const piece = body.subarray(offset, offset + 64 * 1024);
        offset += piece.length;
        if (!request.write(piece)) return void request.once("drain", next);
      }
      request.end();
    };
    next();
  });
}

describe("two computers", () => {
  it("pair once and learn each other", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access, addressOfA, addressOfB } = await pair(server, a, b);

    expect(access).toMatchObject({
      name: "Alpha",
      environmentId: "environment-Alpha",
      credential: "token-of-a",
    });
    expect(access.path).toMatch(/^\/device-link\/[A-Za-z0-9_-]{43}\/$/);
    await until(() => a.host.status().devices[0]?.environmentId === "environment-Beta");
    expect(a.host.status().devices).toEqual([
      expect.objectContaining({
        address: addressOfB,
        name: "Beta",
        kind: "computer",
        allowed: true,
        allowsThis: true,
        orchestrator: "unavailable",
      }),
    ]);
    expect(b.host.status().devices).toEqual([
      expect.objectContaining({
        address: addressOfA,
        kind: "computer",
        allowed: true,
        allowsThis: true,
        environmentId: "environment-Alpha",
      }),
    ]);

    // A fresh code, with no more than the invitation's creator held.
    const opened = await b.host.openDevice(addressOfA, ADMIN);
    expect(opened.credential).toBe("code-Alpha-1");
    expect(a.codes).toEqual([SCOPES]);
    // And the other way round.
    expect((await a.host.openDevice(addressOfB, ADMIN)).credential).toBe("code-Beta-1");
    expect(b.codes).toEqual([SCOPES]);
  });

  it("serves the other computer at the path, filtered, in both directions at once", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access, addressOfB } = await pair(server, a, b);
    const toA = access.path;
    const toB = (await a.host.resolveEndpoint(addressOfB, ADMIN)).path;

    const response = await get(b.port, `${toA}api/thing?x=1`, {
      cookie: "t3_session=mine",
      authorization: "Bearer secret-token",
      origin: "http://evil.example",
      "x-forwarded-for": "100.100.1.1",
    });
    expect(response.status).toBe(200);
    const seen = JSON.parse(response.body) as {
      name: string;
      url: string;
      headers: Record<string, string>;
      device: string;
      address: string;
    };
    expect(seen).toMatchObject({
      name: "Alpha",
      url: "/api/thing?x=1",
      device: a.host.status().devices[0]!.address,
      address: DEVICE_LINK_CLIENT_ADDRESS,
    });
    expect(seen.headers.authorization).toBe("Bearer secret-token");
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers.origin).toBeUndefined();
    expect(seen.headers["x-forwarded-for"]).toBeUndefined();
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["service-worker-allowed"]).toBeUndefined();
    expect(response.headers["content-security-policy"]).toBe("sandbox");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-own"]).toBe("kept");
    // The desktop app and the hosted website call from another origin.
    expect(response.headers["access-control-allow-origin"]).toBe("*");
    expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
    const preflight = await fetch(`http://127.0.0.1:${b.port}${toA}api/thing`, {
      method: "OPTIONS",
      headers: {
        origin: "quotient://app",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");

    // Many requests both ways at the same time, with bodies streamed through.
    const body = Buffer.alloc(3 * 1024 * 1024, 7);
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, index) =>
        get(b.port, `${toA}n${index}`).then((value) => JSON.parse(value.body).name as string),
      ),
      ...Array.from({ length: 8 }, (_, index) =>
        get(a.port, `${toB}n${index}`).then((value) => JSON.parse(value.body).name as string),
      ),
      post(b.port, `${toA}echo`, body).then((value) => (value.equals(body) ? "echoed" : "bad")),
      post(a.port, `${toB}echo`, body).then((value) => (value.equals(body) ? "echoed" : "bad")),
    ]);
    expect(results).toEqual([
      ...Array<string>(8).fill("Alpha"),
      ...Array<string>(8).fill("Beta"),
      "echoed",
      "echoed",
    ]);

    // An unknown secret says nothing.
    const unknown = await get(b.port, `/device-link/${"x".repeat(43)}/api`);
    expect(unknown).toMatchObject({ status: 404, body: "" });
    expect((await get(b.port, "/device-link/short/api")).status).toBe(404);
  });

  it("passes WebSocket upgrades through, without the prefix and with the forced headers", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access } = await pair(server, a, b);

    const socket = NodeNet.connect({ host: "127.0.0.1", port: b.port });
    cleanups.push(() => socket.destroy());
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString()));
    socket.write(
      `GET ${access.path}ws?ticket=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: t3_session=mine\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    await until(() => received.includes("\r\n\r\n"));
    const head = received.slice(0, received.indexOf("\r\n\r\n")).toLowerCase();
    expect(head).toContain("101 switching protocols");
    expect(head).toContain("x-path: /ws?ticket=1");
    expect(head).toContain("content-security-policy: sandbox");
    expect(head).toContain("x-content-type-options: nosniff");
    expect(head).not.toContain("set-cookie");
    socket.write("ping over the link");
    await until(() => received.endsWith("ping over the link"));
    const upgrade = a.requests.find((request) => request.url === "/ws?ticket=1");
    expect(upgrade?.headers.cookie).toBeUndefined();
  });

  it("answers the device API only over a tunnel, whatever a request claims", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const forged = await get(a.port, "/device-peer/v1/hello", {
      "x-forwarded-for": "quotient-link",
      "x-quotient-device": "anything",
    });
    expect(forged.status).toBe(404);
    const posted = await new Promise<number>((resolve) => {
      const request = NodeHttp.request(
        { host: "127.0.0.1", port: a.port, path: "/device-peer/v1/code", method: "POST" },
        (response) => resolve(response.statusCode ?? 0),
      );
      request.end("{}");
    });
    expect(posted).toBe(404);
    // The application never saw them.
    expect(a.requests).toHaveLength(0);
  });

  it("refuses a computer that is not allowed, signs it out and tells it", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access, addressOfA, addressOfB } = await pair(server, a, b);

    // B signs in on A through the path: A remembers the session for B.
    await get(b.port, `${access.path}login`);
    await a.host.setAllowed(addressOfB, false);
    expect(a.revoked).toEqual(["Alpha-session"]);
    await until(() => b.host.status().devices[0]?.allowsThis === false);
    expect(a.host.status().devices[0]).toMatchObject({ allowed: false, allowsThis: true });

    await expect(b.host.openDevice(addressOfA, ADMIN)).rejects.toThrow(/does not let this one/);
    const refused = await get(b.port, `${access.path}api`);
    expect(refused.status).toBe(403);
    expect(refused.headers["content-security-policy"]).toBe("sandbox");
    // A may still open B, which allows it.
    expect((await get(a.port, `${(await a.host.resolveEndpoint(addressOfB, ADMIN)).path}x`)).status).toBe(
      200,
    );

    await a.host.setAllowed(addressOfB, true);
    await until(() => b.host.status().devices[0]?.allowsThis === true);
    expect((await get(b.port, `${access.path}api`)).status).toBe(200);
  });

  it("signs out the oldest sessions past the limit and never loses track of a live one", async () => {
    const server = await relay();
    const ended = new Set<string>();
    const a = await machine("Alpha", server.url, {
      revokeSessions: async (ids) => ids.forEach((id) => ended.add(id)),
      sessionState: async (id) => (ended.has(id) ? "ended" : id === "expired" ? "gone" : "active"),
    });
    const b = await machine("Beta", server.url);
    const { addressOfB } = await pair(server, a, b);
    const issue = (id: string, environmentLink = false) =>
      a.host.recordSession(addressOfB, id, environmentLink, a.host.grantOf(addressOfB));

    issue("link", true);
    issue("expired");
    const ids = Array.from({ length: 230 }, (_, index) => `session-${index}`);
    for (const id of ids) issue(id);
    // The link and the newest 199 stay. The expired one only leaves the list.
    await until(() => ended.size >= 31);
    expect([...ended]).toEqual(ids.slice(0, 31));

    await a.host.setAllowed(addressOfB, false);
    expect([...ended].toSorted()).toEqual([...ids, "link"].toSorted());
  });

  it("gives out no session under a permission that is over", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { addressOfB } = await pair(server, a, b);
    const before = a.host.grantOf(addressOfB);
    expect(a.host.recordSession(addressOfB, "in-time", false, before)).toBe(true);
    await a.host.setAllowed(addressOfB, false);
    await a.host.setAllowed(addressOfB, true);
    // Issued by a request from before, and ready only now.
    expect(a.host.recordSession(addressOfB, "too-late", true, before)).toBe(false);
    expect(a.revoked).toEqual(["in-time", "too-late"]);
  });

  it("stays closed to a device it could not sign out, and can try again", async () => {
    const server = await relay();
    const ended: Array<string> = [];
    let failing = true;
    const a = await machine("Alpha", server.url, {
      revokeSessions: async (ids) => {
        if (failing) throw new Error("database is locked");
        ended.push(...ids);
      },
    });
    const b = await machine("Beta", server.url);
    const { addressOfB } = await pair(server, a, b);
    a.host.recordSession(addressOfB, "session", false, a.host.grantOf(addressOfB));
    await expect(a.host.setAllowed(addressOfB, false)).rejects.toThrow(/could not be signed out/);
    await expect(a.host.removeDevice(addressOfB)).rejects.toThrow(/could not be signed out/);
    expect(a.host.status().devices).toMatchObject([{ address: addressOfB, allowed: false }]);
    failing = false;
    await a.host.removeDevice(addressOfB);
    expect(ended).toEqual(["session"]);
    expect(a.host.status().devices).toEqual([]);
  });

  it("joins without letting the other computer in, when asked", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { addressOfB } = await pair(server, a, b, false);
    await until(() => a.host.status().devices[0]?.allowsThis === false);
    await expect(a.host.openDevice(addressOfB, ADMIN)).rejects.toThrow(/does not let this one/);
    expect(b.codes).toEqual([]);
  });

  it("removes a computer on both sides", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access, addressOfA, addressOfB } = await pair(server, a, b);
    await get(a.port, `${(await a.host.resolveEndpoint(addressOfB, ADMIN)).path}login`);

    await b.host.removeDevice(addressOfA);
    expect(b.revoked).toEqual(["Beta-session"]);
    expect(b.host.status().devices).toEqual([]);
    // A shows it can no longer use B, rather than failing silently.
    expect(a.host.status().devices[0]).toMatchObject({ address: addressOfB, allowsThis: false });
    await expect(a.host.openDevice(addressOfB, ADMIN)).rejects.toThrow(/ended the pairing/);
    expect((await get(b.port, `${access.path}x`)).status).toBe(404);
  });

  it("keeps what it learned over a restart, and loads stored phones as allowed", async () => {
    const server = await relay();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    const a = await machine("Alpha", server.url, { core: coreA });
    const b = await machine("Beta", server.url, { core: coreB });
    const { addressOfA, addressOfB } = await pair(server, a, b, false);
    await until(() => coreA.view.environments.length === 1 && coreB.view.environments.length === 1);
    const invites = [...coreA.changes, ...coreB.changes].filter((c) => c.action === "invite").length;
    a.host.close();
    b.host.close();
    const mode = NodeFS.statSync(NodePath.join(a.directory, "devices.json")).mode & 0o777;
    expect(mode).toBe(0o600);

    const again = await machine("Alpha", server.url, { core: coreA, directory: a.directory });
    const againB = await machine("Beta", server.url, { core: coreB, directory: b.directory });
    expect(again.host.status().devices[0]).toMatchObject({
      address: addressOfB,
      kind: "computer",
      allowed: true,
      allowsThis: false,
      environmentId: "environment-Beta",
    });
    expect(againB.host.status().devices[0]).toMatchObject({
      address: addressOfA,
      kind: "computer",
      allowed: false,
    });
    await until(() => again.host.status().devices[0]?.connected === true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(coreA.view.environments).toHaveLength(1);
    expect(coreB.view.environments).toHaveLength(1);
    expect([...coreA.changes, ...coreB.changes].filter((c) => c.action === "invite")).toHaveLength(
      invites,
    );

    // A pairing stored by an earlier release, with no devices.json, is an allowed phone.
    NodeFS.rmSync(NodePath.join(again.directory, "devices.json"));
    again.host.close();
    const legacy = await machine("Alpha", server.url, { directory: again.directory });
    expect(legacy.host.status().devices[0]).toMatchObject({
      kind: "phone",
      allowed: true,
      orchestrator: null,
    });
  });
});

describe("the orchestrators of two paired computers", () => {
  it("pair, allow work as allowed, retry while a core is not ready, and stop work on disallow", async () => {
    const server = await relay();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    coreB.ready = false;
    // Paired by hand before: left alone.
    const manual = { address: coreAddress("m"), name: "Mine", relay: "x", online: true, open: true, allowWork: true };
    coreA.view = { ...coreA.view, enabled: true, relay: "https://own.example", environments: [manual] };
    const a = await machine("Alpha", server.url, { core: coreA });
    const b = await machine("Beta", server.url, { core: coreB });
    const { addressOfA, addressOfB } = await pair(server, a, b);
    expect(a.host.status().devices[0]?.orchestrator).toBe("pending");

    coreB.ready = true;
    await until(() => a.host.status().devices[0]?.orchestrator === "ready");
    await until(() => b.host.status().devices[0]?.orchestrator === "ready");
    expect(coreA.allowsWorkFrom(coreAddress("b"))).toBe(true);
    expect(coreB.allowsWorkFrom(coreAddress("a"))).toBe(true);
    // Configured with the server's name and the device relay, then turned on.
    expect(coreB.view).toMatchObject({ enabled: true, name: "Beta", relay: server.url });
    expect(coreA.view.relay).toBe("https://own.example");
    expect(coreA.view.environments).toContainEqual(manual);

    await a.host.setAllowed(addressOfB, false);
    expect(coreA.allowsWorkFrom(coreAddress("b"))).toBe(false);
    await until(() => b.host.status().devices[0]?.orchestrator === "not-allowed");
    expect(coreB.allowsWorkFrom(coreAddress("a"))).toBe(true);

    coreA.view = {
      ...coreA.view,
      tasks: [
        {
          id: "task-1",
          address: coreAddress("b"),
          environment: "Beta",
          title: "Work",
          project: null,
          model: "m",
          status: "running",
          startedAt: 1,
          finishedAt: null,
        },
      ],
    };
    const unsubscribe = a.host.subscribe(() => undefined);
    await until(() => a.host.status().tasks.length === 1);
    unsubscribe();
    await a.host.stopTask("task-1");
    expect(coreA.changes.at(-1)).toEqual({ action: "stop_task", id: "task-1" });

    // Removing forgets the pairing made for it, and nothing else.
    await a.host.removeDevice(addressOfB);
    expect(coreA.view.environments).toEqual([manual]);
    expect(addressOfA).toBeTypeOf("string");
  });

  const ready = (...machines: ReadonlyArray<Machine>) =>
    until(() => machines.every((m) => m.host.status().devices[0]?.orchestrator === "ready"));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it.each([
    { inviter: "lower", first: 0 },
    { inviter: "higher", first: 1 },
  ])("pair with a relay on the $inviter computer only", async ({ first }) => {
    const server = await relay();
    const directories = orderedDirectories();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    const a = await machine("Alpha", server.url, { core: coreA, directory: directories[first]! });
    const b = await machine("Beta", undefined, { core: coreB, directory: directories[1 - first]! });
    await pair(server, a, b);
    await ready(a, b);
    expect(coreA.allowsWorkFrom(coreAddress("b"))).toBe(true);
    expect(coreB.allowsWorkFrom(coreAddress("a"))).toBe(true);
  });

  it("gives a core that is on without a relay one, once, and only to invite", async () => {
    const server = await relay();
    const [low, high] = orderedDirectories();
    const cores = [new FakeCore(coreAddress("a")), new FakeCore(coreAddress("b"))] as const;
    for (const core of cores) core.view = { ...core.view, enabled: true, name: "Chosen" };
    const a = await machine("Alpha", server.url, { core: cores[0], directory: high });
    const b = await machine("Beta", undefined, { core: cores[1], directory: low });
    await pair(server, a, b);
    await ready(a, b);
    await pause(300);
    expect(cores[1].changes.filter((change) => change.action === "configure")).toEqual([
      { action: "configure", relay: server.url },
    ]);
    expect(cores[1].view.name).toBe("Chosen");
    expect(cores[0].count("configure")).toBe(0);
  });

  it.each([
    { remover: "lower", inviter: "remover", low: true, again: true },
    { remover: "lower", inviter: "other", low: true, again: false },
    { remover: "higher", inviter: "remover", low: false, again: true },
    { remover: "higher", inviter: "other", low: false, again: false },
  ])(
    "pair again after the $remover computer removed the other, invited by the $inviter",
    async ({ low, again }) => {
      const server = await relay();
      const directories = orderedDirectories();
      const coreA = new FakeCore(coreAddress("a"));
      const coreB = new FakeCore(coreAddress("b"));
      const a = await machine("Alpha", server.url, {
        core: coreA,
        directory: directories[low ? 0 : 1],
      });
      const b = await machine("Beta", server.url, {
        core: coreB,
        directory: directories[low ? 1 : 0],
      });
      const { addressOfB } = await pair(server, a, b);
      await ready(a, b);
      await a.host.removeDevice(addressOfB);
      expect(coreA.view.environments).toEqual([]);
      expect(coreB.view.environments).toHaveLength(1);

      await (again ? pair(server, a, b) : pair(server, b, a));
      await until(() => coreA.view.environments.length === 1);
      await ready(a, b);
      expect(coreA.allowsWorkFrom(coreAddress("b"))).toBe(true);
      expect(coreB.allowsWorkFrom(coreAddress("a"))).toBe(true);
      // Once, without a loop.
      await pause(2 * GONE);
      expect(coreB.count("forget")).toBe(1);
      expect(coreA.count("invite") + coreB.count("invite")).toBe(2);
    },
  );

  it("replace a hand-made pairing that the other lost, with work as the switch says", async () => {
    const server = await relay();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    coreB.add(coreAddress("a"), true);
    const a = await machine("Alpha", server.url, { core: coreA });
    const b = await machine("Beta", server.url, { core: coreB });
    await pair(server, a, b, false);
    await until(() => coreA.allowsWorkFrom(coreAddress("b")) === true);
    await until(() => b.host.status().devices[0]?.orchestrator === "ready");
    expect(coreB.allowsWorkFrom(coreAddress("a"))).toBe(false);
  });

  it("keep a healthy pairing while its channel is closed", async () => {
    const server = await relay();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    // Paired by hand before, so the first hello of a computer wrongly says that they are not.
    FakeCore.pairByHand(coreA, coreB);
    FakeCore.cut = true;
    const a = await machine("Alpha", server.url, { core: coreA });
    const b = await machine("Beta", server.url, { core: coreB });
    await pair(server, a, b);
    await pause(3 * GONE);
    FakeCore.cut = false;
    await ready(a, b);
    for (const core of [coreA, coreB]) {
      expect(core.count("forget") + core.count("invite")).toBe(0);
      expect(core.view.environments).toHaveLength(1);
    }
  });

  it("keep a new pairing that a computer has not seen, its core having stopped", async () => {
    const server = await relay();
    const [low, high] = orderedDirectories();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    // The user's own invitation keeps the two from being paired automatically.
    const invitation = { expiresAt: Date.now() + 60_000 };
    coreA.view = { ...coreA.view, enabled: true, relay: server.url, invitation };
    const a = await machine("Alpha", server.url, { core: coreA, directory: low });
    const b = await machine("Beta", server.url, { core: coreB, directory: high });
    await pair(server, a, b);
    await until(() => coreB.view.enabled);
    await pause(100);
    coreA.ready = false;
    FakeCore.pairByHand(coreA, coreB);
    await pause(4 * GONE);
    expect(coreB.count("forget")).toBe(0);
    coreA.ready = true;
    await ready(a, b);
    expect(coreA.count("forget") + coreB.count("forget") + coreA.count("invite")).toBe(0);
  });

  it("stay told of a removal that comes while they are being paired", async () => {
    const server = await relay();
    const [low, high] = orderedDirectories();
    const coreA = new FakeCore(coreAddress("a"));
    const coreB = new FakeCore(coreAddress("b"));
    let release = () => {};
    coreB.gate = new Promise((resolve) => (release = resolve));
    const a = await machine("Alpha", server.url, { core: coreA, directory: low });
    const b = await machine("Beta", server.url, { core: coreB, directory: high });
    const { addressOfA, addressOfB } = await pair(server, a, b);
    await until(() => coreB.view.environments.length === 1);
    coreA.slow = 100;
    const removed = a.host.removeDevice(addressOfB);
    await until(() => b.host.status().devices[0]?.allowsThis === false);
    release();
    await removed;
    await pause(100);
    await expect(b.host.openDevice(addressOfA, ADMIN)).rejects.toThrow(/ended the pairing/);
    // The pairing of the cores made meanwhile is undone too.
    expect(coreA.view.environments).toEqual([]);
  });

  it("says unavailable when one side has no orchestrator", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url, { core: new FakeCore(coreAddress("a")) });
    const b = await machine("Beta", server.url);
    await pair(server, a, b);
    await until(() => a.host.status().devices[0]?.orchestrator === "unavailable");
    await until(() => b.host.status().devices[0]?.orchestrator === "unavailable");
  });
});

describe("tunnel identity", () => {
  it("names the device only while its socket is open", () => {
    const listeners: Array<() => void> = [];
    const socket = {
      localAddress: "127.0.0.1",
      localPort: 40001,
      remoteAddress: "127.0.0.1",
      remotePort: 3773,
      once: (_event: string, listener: () => void) => listeners.push(listener),
    };
    registerTunnelSocket(socket as unknown as NodeNet.Socket, "device-x");
    const caller = { remoteAddress: "::ffff:127.0.0.1", remotePort: 40001 };
    const source = { socket: { ...caller, localAddress: "::ffff:127.0.0.1", localPort: 3773 } };
    expect(requestDevice(source)).toBe("device-x");
    expect(isTunnelPeer(source.socket)).toBe(true);
    // Another program may get the same port towards another address or port of this machine.
    for (const other of [{ localAddress: "127.0.0.2" }, { localPort: 3774 }]) {
      const socket = { ...source.socket, ...other };
      expect(requestDevice({ socket })).toBeUndefined();
      expect(isTunnelPeer(socket)).toBe(false);
    }
    // A closed socket does not know its own end: it names no device, and still counts as remote.
    expect(requestDevice({ socket: caller })).toBeUndefined();
    expect(isTunnelPeer(caller)).toBe(true);
    for (const listener of listeners) listener();
    expect(requestDevice(source)).toBeUndefined();
    expect(isTunnelPeer(source.socket)).toBe(true);
  });

  it("a phone's link behaves as before: it dials anywhere and is never dialed", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const invitation = await a.host.createInvitation(() => undefined, SCOPES);
    await until(() => server.holds(invitation.link));
    const phone = new Link({ directory: temporaryDirectory(), name: "Pixel", timing: quick });
    cleanups.push(() => phone.close());
    await phone.acceptInvitation(invitation.link);
    await until(() => a.host.status().devices[0]?.connected === true);
    const address = a.host.status().devices[0]!.address;
    await expect(a.host.openDevice(address, ADMIN)).rejects.toThrow(/phone/);
    await expect(a.host.resolveEndpoint(address, ADMIN)).rejects.toThrow(/phone/);
    await a.host.setAllowed(address, false);
    expect(a.host.status().devices[0]).toMatchObject({ kind: "phone", allowed: false });
  });
});

/** A raw HTTP exchange over one stream a phone opens on its link. */
async function phoneRequest(phone: Link, computer: string, text: string): Promise<string> {
  const id = 7 + Math.floor(Math.random() * 1000);
  const frames: Array<Buffer> = [];
  const listener = (_address: string, data: Buffer) => {
    if (data.readUInt32BE(1) === id) frames.push(data);
  };
  phone.on("message", listener);
  try {
    await phone.send(computer, frame(FRAME.open, id));
    await phone.send(computer, frame(FRAME.data, id, Buffer.from(text)));
    await until(() => frames.some((bytes) => bytes.readUInt8(0) === FRAME.end || bytes.readUInt8(0) === FRAME.reset));
    return Buffer.concat(
      frames.filter((bytes) => bytes.readUInt8(0) === FRAME.data).map((bytes) => bytes.subarray(5)),
    ).toString();
  } finally {
    phone.off("message", listener);
  }
}

describe("reaching the computers a computer is paired with", () => {
  it("lets a phone paired with A open B through A, with no more than its own scopes", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { addressOfB } = await pair(server, a, b);

    const invitation = await a.host.createInvitation(() => undefined, SCOPES);
    await until(() => server.holds(invitation.link));
    const phone = new Link({ directory: temporaryDirectory(), name: "Pixel", timing: quick });
    cleanups.push(() => phone.close());
    const computer = await phone.acceptInvitation(invitation.link);
    await until(() => phone.list()[0]?.open === true);
    const phoneAddress = a.host.status().devices.find((device) => device.kind === "phone")!.address;

    // The phone signs in on A over its tunnel, then asks A, as any client may, to open B.
    const login = await phoneRequest(
      phone,
      computer,
      "GET /login?session=phone-session HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n",
    );
    expect(login).toContain("200 OK");
    const caller = { sessionId: "phone-session", scopes: ["orchestration:read"] };
    expect(a.host.statusFor(caller).devices.map((device) => device.kind).sort()).toEqual([
      "computer",
      "phone",
    ]);
    const access = await a.host.openDevice(addressOfB, caller);
    expect(b.codes.at(-1)).toEqual(["orchestration:read"]);

    const answer = await phoneRequest(
      phone,
      computer,
      `GET ${access.path}api/x HTTP/1.1\r\nHost: a\r\nCookie: t3_session=no\r\nConnection: close\r\n\r\n`,
    );
    expect(answer).toContain("200 OK");
    expect(answer.toLowerCase()).toContain("content-security-policy: sandbox");
    const seen = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)) as {
      name: string;
      url: string;
      device: string;
      headers: Record<string, string>;
    };
    // B sees A: the phone counts as device A there.
    expect(seen).toMatchObject({ name: "Beta", url: "/api/x" });
    expect(seen.device).toBe(b.host.status().devices[0]!.address);
    expect(seen.headers.cookie).toBeUndefined();

    // Another client's path is not the phone's to use, and a direct client cannot use the phone's
    // path over another tunnel.
    const other = (await a.host.resolveEndpoint(addressOfB, ADMIN)).path;
    const refused = await phoneRequest(
      phone,
      computer,
      `GET ${other}api HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`,
    );
    expect(refused).toContain("404");

    // Disallowing the phone on A signs it out, which ends its path.
    await a.host.setAllowed(phoneAddress, false);
    expect(a.revoked).toContain("phone-session");
    a.invalidate("phone-session");
    expect((await get(a.port, `${access.path}api`)).status).toBe(404);
  });

  it("ends a client's path, with its open WebSockets, when its session ends", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access } = await pair(server, a, b);
    expect(b.watched.has(ADMIN.sessionId)).toBe(true);

    const socket = NodeNet.connect({ host: "127.0.0.1", port: b.port });
    cleanups.push(() => socket.destroy());
    let received = "";
    let closed = false;
    socket.on("data", (chunk) => (received += chunk.toString()));
    socket.on("close", () => (closed = true));
    socket.on("error", () => undefined);
    socket.write(
      `GET ${access.path}ws HTTP/1.1\r\nHost: b\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    await until(() => received.includes("101"));

    // Another session's path to the same computer stays.
    const other = { sessionId: "other-session", scopes: SCOPES };
    const kept = (await b.host.resolveEndpoint(b.host.status().devices[0]!.address, other)).path;
    expect(kept).not.toBe(access.path);

    b.invalidate(ADMIN.sessionId);
    await until(() => closed);
    expect((await get(b.port, `${access.path}api`)).status).toBe(404);
    expect((await get(b.port, `${kept}api`)).status).toBe(200);
    // A path asked for again is a new one.
    const again = (await b.host.resolveEndpoint(b.host.status().devices[0]!.address, ADMIN)).path;
    expect(again).not.toBe(access.path);
  });

  it("goes one hop only: clients that came through another computer reach no further", async () => {
    const server = await relay();
    const a = await machine("Alpha", server.url);
    const b = await machine("Beta", server.url);
    const { access, addressOfA, addressOfB } = await pair(server, a, b);

    // A client of A that came through B's tunnel (a session A issued over it).
    await get(b.port, `${access.path}login?session=through-b`);
    const throughB = { sessionId: "through-b", scopes: SCOPES };
    expect(a.host.statusFor(throughB).devices).toEqual([]);
    expect(a.host.statusFor(ADMIN).devices).toHaveLength(1);
    await expect(a.host.openDevice(addressOfB, throughB)).rejects.toThrow(/through another/);
    await expect(a.host.resolveEndpoint(addressOfB, throughB)).rejects.toThrow(/through another/);
    // It may introduce a third computer, which gets what the caller itself has and no more. That
    // does not let the caller see or open it.
    const c = await machine("Gamma", server.url);
    const invitation = await c.host.createInvitation(() => undefined, SCOPES);
    await until(() => server.holds(invitation.link));
    const joined = await a.host.joinDevice(
      formatDevicePairing({ link: invitation.link, token: "token-of-c" }),
      true,
      { sessionId: "through-b", scopes: ["orchestration:read", "access:admin"] },
    );
    expect(a.host.statusFor(throughB).devices).toEqual([]);
    await expect(a.host.openDevice(joined.address, throughB)).rejects.toThrow(/through another/);
    await until(() => c.host.status().devices[0]?.allowsThis === true);
    await c.host.openDevice(c.host.status().devices[0]!.address, ADMIN);
    expect(a.codes.at(-1)).toEqual(["orchestration:read"]);
    // B gave its own clients paths to A; none of them works from A's side of the tunnel.
    const toA = (await b.host.resolveEndpoint(addressOfA, ADMIN)).path;
    const toB = (await a.host.resolveEndpoint(addressOfB, ADMIN)).path;
    expect((await get(a.port, `${toB}${toA.slice(1)}x`)).status).toBe(404);
  });
});
