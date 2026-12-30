// Two whole environments, each with its own HTTP server, sign-in and database, paired through an
// in-process relay.
// oxlint-disable effecttsgo/node-builtin-import -- the hosts and the relay are plain Node modules.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";

import { NodeHttpServer } from "@effect/platform-node";
import {
  AuthStandardClientScopes,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  MCP_PEER_LINK_SOFTWARE_ID,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import { expect, it } from "@effect/vitest";
import { afterEach } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";
import {
  HttpBody,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  UrlParams,
} from "effect/http";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { linkIssuing } from "../phoneLink/DeviceLinks.ts";
import { DeviceLinkHost } from "../phoneLink/host.ts";
import { interceptDeviceLinkRequests, setDeviceLinkInterceptor } from "../phoneLink/intercept.ts";
import { PairedComputers, type PairedComputersShape } from "../phoneLink/pairedComputers.ts";
import * as PairedComputerHttp from "./pairedComputerHttp.ts";
import * as PeerAutoLinks from "./PeerAutoLinks.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { linkOverRelay } from "./pairedRelay.testkit.ts";

const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });
const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);
const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => ({
        caller: scope.client?.label ?? "none",
        modes: McpInvocationContext.clientModeCeiling(scope.client).runtimeMode,
      })),
    ),
  ),
});

/** Bodies larger than one frame, and an answer that never ends. */
const layerBodies = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/test/size",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      return HttpServerResponse.text(String((yield* request.arrayBuffer).byteLength));
    }),
  ),
  HttpRouter.add(
    "GET",
    "/test/endless",
    HttpServerResponse.stream(
      Stream.make(new TextEncoder().encode("first")).pipe(Stream.concat(Stream.never)),
    ),
  ),
);

const cleanups: Array<() => void> = [];
afterEach(() => {
  setDeviceLinkInterceptor(undefined);
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const quick = {
  reconnectMin: 20,
  reconnectMax: 100,
  retry: 150,
  retryMax: 600,
  lost: 40,
  pairing: 3000,
  signIn: 2000,
};
const OWNER = { sessionId: "owner", scopes: AuthStandardClientScopes };

const relay = Effect.gen(function* () {
  const server = yield* Effect.promise(() => new TestRelay().listen());
  cleanups.push(() => server.close());
  return server;
});

const hosts = new Map<number, Environment>();

/** The hooks are one per process, so they are given out by the port a request came in on. */
const installHooks = () => {
  const at = (request: NodeHttp.IncomingMessage) => hosts.get(request.socket.localPort ?? 0);
  setDeviceLinkInterceptor({
    handleRequest: (request, response) => {
      const environment = at(request);
      if (environment === undefined) return false;
      environment.requests.push(request.url ?? "");
      if (environment.answer?.(request, response) === true) return true;
      if (request.url === "/device-peer/v1/link") {
        environment.asked += 1;
        if (environment.old) {
          request.resume();
          response.writeHead(404).end();
          return true;
        }
      }
      return environment.host.handleRequest(request, response);
    },
    handleUpgrade: (request, socket, head) =>
      at(request)?.host.handleUpgrade(request, socket, head) ?? false,
  });
};

interface Environment {
  host: DeviceLinkHost;
  /** Answers like a version without the route that links. */
  old: boolean;
  /** How often it was asked for a link. */
  asked: number;
  /** The path of every request it got, over the relay or not. */
  readonly requests: Array<string>;
  /** Answers in its place, as a changed or hostile server would; false leaves it to the real one. */
  answer?: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => boolean;
  /** How often its paired computers were looked through. */
  listed: number;
}

/** An environment as it runs; `announcedAs` is what its device link says it is. */
const environment = Effect.fnUntraced(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  relayUrl: string,
  options: {
    readonly announcedAs?: string;
    readonly linksOff?: boolean;
    /** Serves the link routes at its address too, and links by address, as no server does. */
    readonly byAddress?: boolean;
  } = {},
) {
  installHooks();
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "auto-links-test-"));
  cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  const server = interceptDeviceLinkRequests(NodeHttp.createServer());
  const served = yield* servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
    layerBodies,
    { tunnelOnly: options.byAddress !== true },
  ).pipe(
    Effect.provideContext(
      yield* Layer.build(
        Layer.fresh(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })),
      ),
    ),
  );
  const start = (port: number) => {
    const host = new DeviceLinkHost({
      directory,
      name: descriptor.label,
      target: { host: "127.0.0.1", port },
      defaultRelayUrl: relayUrl,
      unavailable: null,
      timing: quick,
      environmentId: options.announcedAs ?? descriptor.environmentId,
      issueCode: () => Promise.resolve("unused"),
      ...linkIssuing(
        served.auth,
        served.authSessions,
        options.linksOff === true
          ? { organization: "Example", lockedSettings: [], limits: { linkedEnvironments: false } }
          : undefined,
        Effect.runPromise,
      ),
      channelWait: 4000,
    });
    for (const observer of observers) host.computers.observe(observer);
    host.start();
    return host;
  };
  const observers = new Set<() => void>();
  const firstPort = Number(new URL(served.url).port);
  const state: Environment = {
    host: start(firstPort),
    old: false,
    asked: 0,
    requests: [],
    listed: 0,
  };
  hosts.set(firstPort, state);
  cleanups.push(() => {
    state.host.close();
    hosts.clear();
  });
  let restarts = 0;
  // Follows the host over a restart, as a server started again gets a new one.
  const computers: PairedComputersShape = {
    list: () => {
      state.listed += 1;
      // A new host counts from the start again, and the offline moment between may go unseen.
      return state.host.computers.list()?.map((computer) => ({
        ...computer,
        connection: computer.connection + restarts * 1_000,
      }));
    },
    connect: (address) => state.host.computers.connect(address),
    requestLink: (address, held) => state.host.computers.requestLink(address, held),
    report: (address, reported) => state.host.computers.report(address, reported),
    observe: (listener) => {
      observers.add(listener);
      const stop = state.host.computers.observe(listener);
      return () => {
        observers.delete(listener);
        stop();
      };
    },
  };
  const context = yield* Layer.build(
    layerLinkingEnvironment(descriptor, undefined, undefined, undefined, {
      byAddress: options.byAddress === true,
    }),
  ).pipe(Effect.provideService(PairedComputers, computers));
  const links = Context.get(context, PeerLinks.PeerLinks);
  return Object.assign(state, {
    descriptor,
    served,
    links,
    /** Stops the device link and starts it again with this server on another port. */
    restart: Effect.promise(async () => {
      state.host.close();
      const moved = NodeHttp.createServer();
      moved.on("request", (request, response) => server.emit("request", request, response));
      await new Promise<void>((resolve) => moved.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => {
        moved.closeAllConnections();
        moved.close();
      });
      const { port } = moved.address() as NodeNet.AddressInfo;
      hosts.set(port, state);
      hosts.delete(firstPort);
      restarts += 1;
      state.host = start(port);
    }),
    autoLink: PeerAutoLinks.run.pipe(
      Effect.provideContext(context),
      Effect.provideService(PairedComputers, computers),
      Effect.forkScoped,
    ),
    call: (environmentId: EnvironmentId) =>
      Context.get(context, PeerMcpClient.PeerMcpClient).call({
        environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Probe,
      }),
  });
});
type Running = Effect.Success<ReturnType<typeof environment>>;

const until = <E>(what: string, check: Effect.Effect<boolean, E>) =>
  check.pipe(
    Effect.flatMap((done) => (done ? Effect.void : Effect.fail("not yet" as const))),
    Effect.retry(Schedule.spaced("20 millis")),
    Effect.timeoutOrElse({
      duration: "8 seconds",
      orElse: () => Effect.die(new Error(`Timed out waiting until ${what}`)),
    }),
  );

/** `b` joins `a`'s invitation, each knowing the other after. Returns the address each has there. */
const pair = Effect.fnUntraced(function* (server: TestRelay, a: Running, b: Running, allow = true) {
  yield* Effect.promise(async () => {
    const invitation = await a.host.createInvitation(() => undefined, OWNER.scopes);
    await Effect.runPromise(
      until(
        "the relay has it",
        Effect.sync(() => server.holds(invitation.link)),
      ),
    );
    await b.host.joinDevice(
      formatDevicePairing({ link: invitation.link, token: "unused" }),
      allow,
      OWNER,
    );
  });
  yield* until(
    "both know each other",
    Effect.sync(() => knows(a) && knows(b)),
  );
});
const deviceOf = (environment: Running) => environment.host.status().devices[0]!;
const knows = (environment: Running) =>
  environment.host.status().devices.some((device) => device.environmentId !== null);

const linkOf = (from: Running, to: Running) =>
  from.links.get(to.descriptor.environmentId).pipe(Effect.map(Option.getOrUndefined));
const linked = (from: Running, to: Running) =>
  until(
    `${from.descriptor.label} is linked to ${to.descriptor.label}`,
    linkOf(from, to).pipe(Effect.map((link) => link !== undefined)),
  );
const unlinked = (from: Running, to: Running) =>
  until(
    `${from.descriptor.label} is not linked to ${to.descriptor.label}`,
    linkOf(from, to).pipe(Effect.map((link) => link === undefined)),
  );
/** Waits until `to` was asked for a link once more, and the answer was worked through. */
const askedAgain = (to: Running, before: number) =>
  until(
    "it was asked for a link",
    Effect.sync(() => to.asked > before),
  ).pipe(Effect.andThen(Effect.sleep("200 millis")));

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");

it.live("paired computers link to each other over the relay, and keep that over a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* pair(server, a, b);
      // Paired before the links existed: nothing about the pairing is needed again.
      yield* a.autoLink;
      yield* b.autoLink;
      yield* linked(a, b);
      yield* linked(b, a);

      expect(yield* linkOf(a, b)).toMatchObject({
        label: "Box",
        urls: [],
        overRelay: true,
        access: "approval-required",
      });
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
      expect(yield* a.call(box.environmentId)).toEqual({
        caller: "Quotient · Laptop",
        modes: "approval-required",
      });
      expect((yield* b.call(laptop.environmentId)).caller).toBe("Quotient · Box");

      const resolved = yield* a.links.resolve(box.environmentId);
      const client = resolved.httpClient!;
      const uploaded = yield* client.execute(
        HttpClientRequest.post(`${resolved.url}/test/size`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(new Uint8Array(2 * 1024 * 1024))),
        ),
      );
      expect(yield* uploaded.text).toBe(String(2 * 1024 * 1024));
      const endless = yield* client.get(`${resolved.url}/test/endless`);
      expect(
        yield* endless.stream.pipe(Stream.decodeText, Stream.take(1), Stream.runCollect),
      ).toEqual(["first"]);

      yield* a.restart;
      yield* b.restart;
      yield* until(
        "Box answers again",
        Effect.sync(() => deviceOf(a).connected),
      );
      expect((yield* a.call(box.environmentId)).caller).toBe("Quotient · Laptop");
      expect(yield* b.served.linkedSessions).toHaveLength(1);
    }),
  ),
);

it.live("links only towards the computer that allows it, and follows Allowed off and on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* a.autoLink;
      yield* b.autoLink;
      // Laptop's invitation lets Box in; Box does not let Laptop in.
      yield* pair(server, a, b, false);
      yield* linked(b, a);
      expect(yield* linkOf(a, b)).toBeUndefined();
      expect(b.asked).toBe(0);

      const boxOnLaptop = deviceOf(a).address;
      yield* Effect.promise(() => a.host.setAllowed(boxOnLaptop, false));
      yield* unlinked(b, a);
      expect(yield* a.served.linkedSessions).toEqual([]);

      yield* Effect.promise(() => a.host.setAllowed(boxOnLaptop, true));
      yield* linked(b, a);
      expect((yield* b.call(laptop.environmentId)).caller).toBe("Quotient · Box");

      yield* Effect.promise(() => a.host.removeDevice(boxOnLaptop));
      yield* unlinked(b, a);
    }),
  ),
);

it.live("a link the user forgets or revokes stays gone until they pair or link again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* pair(server, a, b);
      yield* a.autoLink;
      yield* linked(a, b);

      // Forgotten here, and still so when the computers meet again.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      const laptopOnBox = deviceOf(b).address;
      yield* a.restart;
      yield* until(
        "they met again",
        Effect.sync(() => deviceOf(a).connected),
      );
      yield* Effect.sleep("300 millis");
      expect(yield* linkOf(a, b)).toBeUndefined();

      // Linked by hand it is the user's own, at the level they chose, with only the pairing to go by.
      const byHand = yield* b.served.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      yield* a.links.link({
        pairingCode: byHand.credential,
        access: "auto",
        expectedEnvironmentId: box.environmentId,
      });
      expect(yield* linkOf(a, b)).toMatchObject({ access: "auto", overRelay: true });
      yield* a.links.unlink(box.environmentId);

      // Paired again, it links again.
      yield* Effect.promise(() => b.host.removeDevice(laptopOnBox));
      yield* Effect.promise(() => a.host.removeDevice(deviceOf(a).address));
      yield* pair(server, a, b);
      yield* linked(a, b);

      // Revoked on Box: dropped here when next asked, and not made again.
      const [session] = yield* b.served.linkedSessions;
      yield* b.served.auth.revokeClient(session!.sessionId);
      let before = b.asked;
      yield* a.restart;
      yield* askedAgain(b, before);
      expect(yield* linkOf(a, b)).toBeUndefined();
      before = b.asked;
      yield* a.restart;
      yield* askedAgain(b, before);
      expect(yield* linkOf(a, b)).toBeUndefined();
      expect(yield* b.served.linkedSessions).toEqual([]);
    }),
  ),
);

it.live("never replaces a link the user made, and links by hand over the relay", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* pair(server, a, b);
      const code = (access: "auto" | "read-only") =>
        b.served.auth
          .issuePairingCredential({ access, purpose: "peer-link" })
          .pipe(Effect.map((pairing) => pairing.credential));

      yield* a.links.link({
        pairingCode: yield* code("read-only"),
        access: "read-only",
        expectedEnvironmentId: box.environmentId,
      });
      yield* a.autoLink;
      yield* Effect.sleep("300 millis");
      expect(b.asked).toBe(0);
      expect(yield* linkOf(a, b)).toMatchObject({ access: "read-only", overRelay: true });

      // Clients that still send addresses link over the relay all the same.
      const dockerOnly = ["http://10.0.11.6:4319", "http://10.0.12.3:4319"];
      yield* a.links.unlink(box.environmentId);
      yield* a.links.link({
        url: dockerOnly[0]!,
        alternateUrls: dockerOnly.slice(1),
        pairingCode: yield* code("auto"),
        access: "auto",
        expectedEnvironmentId: box.environmentId,
        expectedLabel: "Box",
      });
      expect(yield* linkOf(a, b)).toMatchObject({ access: "auto", urls: [], overRelay: true });
      expect((yield* a.call(box.environmentId)).modes).toBe("auto");

      // Without a paired environment to go to, an address is no way to link.
      for (const url of [b.served.url, "https://box.example", "http://device-link.invalid"]) {
        const refused = yield* a.links
          .link({ url, pairingCode: "unused", access: "auto" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "incompatible", message: PeerLinks.RELAY_ONLY });
      }
      const elsewhere = yield* a.links
        .link({
          url: dockerOnly[0]!,
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: descriptorOf("environment-other", "Other").environmentId,
        })
        .pipe(Effect.flip);
      expect(elsewhere.message).toContain(PeerLinks.RELAY_ONLY);
    }),
  ),
);

it.live("sends nothing to a computer that answers as another environment than it said", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url, { announcedAs: "environment-other" });
      yield* pair(server, a, b);
      yield* a.autoLink;
      yield* askedAgain(b, 0);
      expect(yield* a.links.list).toEqual([]);
      expect(yield* b.served.linkedSessions).toEqual([]);
      const refused = yield* a.links
        .link({
          pairingCode: "secret-code",
          access: "auto",
          expectedEnvironmentId: descriptorOf("environment-other", "Other").environmentId,
        })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "unreachable", answeredAs: "Box" });
    }),
  ),
);

it.live("asks an older or closed computer once per connection, and links after its update", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      b.old = true;
      const closed = yield* environment(descriptorOf("environment-closed", "Closed"), server.url, {
        linksOff: true,
      });
      yield* pair(server, a, b);
      yield* a.autoLink;
      yield* askedAgain(b, 0);
      yield* pair(server, closed, a);
      yield* askedAgain(closed, 0);
      expect([b.asked, closed.asked]).toEqual([1, 1]);
      expect(yield* a.links.list).toEqual([]);

      b.old = false;
      yield* b.restart;
      yield* linked(a, b);
    }),
  ),
);

it.live("shows and logs why a computer is not linked, once per change, and tries again soon", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      let status = 500;
      b.answer = (request, response) => {
        if (request.url !== "/device-peer/v1/link" || status === 200) return false;
        b.asked += 1;
        request.resume();
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "Words of the other computer" }));
        return true;
      };
      /** What the status stream would push: read only when told of a change. */
      const pushed: Array<string | null | undefined> = [];
      const watch = () =>
        a.host.subscribe(() => {
          const state = a.host.status().devices[0]?.environmentLink;
          if (pushed.at(-1) !== state) pushed.push(state);
        });
      watch();
      const shows = (state: string) =>
        until(
          `Laptop shows ${state}`,
          Effect.sync(() => pushed.at(-1) === state),
        );
      const warnings: Array<string> = [];
      yield* a.autoLink.pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => {
              if (entry.logLevel === "Warn") warnings.push(NodeUtil.inspect(entry.message));
            }),
          ]),
        ),
      );
      yield* pair(server, a, b);
      yield* shows("failed");
      expect(pushed).toContain("linking");
      // The retry 5 seconds later fails the same way, which is no news.
      const before = b.asked;
      yield* askedAgain(b, before);
      expect(pushed.at(-1)).toBe("failed");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("HTTP 500");
      expect(warnings[0]).not.toContain("Words of the other computer");

      status = 404;
      yield* b.restart;
      yield* shows("outdated");
      expect(warnings).toHaveLength(2);

      // Updated, it is back within a moment, and so is the link.
      status = 200;
      yield* b.restart;
      yield* shows("linked");

      const laptopOnBox = deviceOf(b).address;
      yield* Effect.promise(() => b.host.setAllowed(laptopOnBox, false));
      yield* shows("not-allowed");
      yield* Effect.promise(() => b.host.setAllowed(laptopOnBox, true));
      yield* shows("linked");
      yield* a.links.unlink(box.environmentId);
      yield* shows("removed");
      b.host.close();
      yield* shows("offline");
      expect(warnings).toHaveLength(2);
    }),
  ),
);

it.live("shows that linked environments are off on the other computer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url, { linksOff: true });
      yield* pair(server, a, b);
      expect(deviceOf(b).environmentLink).toBe("disabled");
      yield* a.autoLink;
      yield* until(
        "Laptop shows it",
        Effect.sync(() => deviceOf(a).environmentLink === "disabled"),
      );
    }),
  ),
);

it.live("a link by hand that stopped working gives way once the computers are paired again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* pair(server, a, b);
      yield* linkOverRelay(a.links, b.served, box, "read-only");
      yield* a.autoLink;
      yield* until(
        "it is left as it is",
        Effect.sync(() => deviceOf(a).environmentLink === "linked"),
      );
      expect(b.asked).toBe(0);

      const [session] = yield* b.served.linkedSessions;
      yield* b.served.auth.revokeClient(session!.sessionId);
      yield* pair(server, a, b);
      yield* until(
        "Laptop has a link that works",
        linkOf(a, b).pipe(Effect.map((link) => link?.access === "approval-required")),
      );
      expect((yield* a.call(box.environmentId)).caller).toBe("Quotient · Laptop");
      expect(yield* b.served.linkedSessions).toHaveLength(1);
    }),
  ),
);

it.live("a paired computer can sign in and call tools as a link only, not as an agent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* pair(server, a, b);
      const client = yield* PairedComputerHttp.make(() =>
        a.host.computers.connect(deviceOf(a).address),
      );
      const origin = PairedComputerHttp.PAIRED_COMPUTER_ORIGIN;
      const registered = yield* client.execute(
        HttpClientRequest.post(`${origin}/oauth/mcp/register`).pipe(
          HttpClientRequest.setBody(
            HttpBody.jsonUnsafe({
              client_name: "Agent",
              redirect_uris: ["http://127.0.0.1/callback"],
            }),
          ),
        ),
      );
      expect(registered.status).toBe(400);

      const agent = yield* b.served.auth.issueMcpClientSession({
        label: "Agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const called = yield* client.execute(
        HttpClientRequest.post(`${origin}/mcp`).pipe(
          HttpClientRequest.bearerToken(agent.token),
          HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
          HttpClientRequest.setBody(HttpBody.jsonUnsafe({})),
        ),
      );
      expect(called.status).toBe(401);
    }),
  ),
);

/** An OAuth client of its own on streams of the caller's choice, as a hostile computer could be. */
const oauthClient = Effect.fnUntraced(function* (connect: () => Promise<NodeStream.Duplex>) {
  const client = yield* PairedComputerHttp.make(connect);
  const origin = PairedComputerHttp.PAIRED_COMPUTER_ORIGIN;
  const redirect_uri = "http://127.0.0.1/callback";
  const post = Effect.fnUntraced(function* (path: string, body: HttpBody.HttpBody) {
    const response = yield* client.execute(
      HttpClientRequest.post(`${origin}/oauth/mcp/${path}`).pipe(HttpClientRequest.setBody(body)),
    );
    return {
      status: response.status,
      body: (yield* response.json) as Readonly<Record<string, string>>,
    };
  });
  const verifier = "v".repeat(43);
  const code_challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
  return {
    /** The grant a pairing code buys, not yet turned into a token; undefined when refused. */
    approve: Effect.fnUntraced(function* (code: string) {
      const { body } = yield* post(
        "register",
        HttpBody.jsonUnsafe({
          client_name: "Quotient · Laptop",
          redirect_uris: [redirect_uri],
          software_id: MCP_PEER_LINK_SOFTWARE_ID,
        }),
      );
      const client_id = body.client_id!;
      const decided = yield* post(
        "decision",
        HttpBody.jsonUnsafe({
          authorization: {
            response_type: "code",
            client_id,
            redirect_uri,
            code_challenge,
            code_challenge_method: "S256",
            state: "state",
            resource: `${origin}/mcp`,
          },
          decision: { _tag: "pairing-code", access: "approval-required", code },
        }),
      );
      return decided.status === 200
        ? { client_id, code: new URL(decided.body.redirectTo!).searchParams.get("code")! }
        : undefined;
    }),
    exchange: (grant: { readonly client_id: string; readonly code: string } | undefined) =>
      post(
        "token",
        HttpBody.urlParams(
          UrlParams.fromInput({
            grant_type: "authorization_code",
            ...grant,
            redirect_uri,
            code_verifier: verifier,
            resource: `${origin}/mcp`,
          }),
        ),
      ).pipe(Effect.map(({ status, body }) => (status === 200 ? "token" : body.error))),
  };
});

it.live("a paired computer's code and sign-in work only over its link, while it stays allowed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      // Its sign-in is open to any caller here, so that the code itself is what refuses.
      const b = yield* environment(box, server.url, { byAddress: true });
      yield* pair(server, a, b);
      const code = Effect.gen(function* () {
        const answer = yield* Effect.promise(() =>
          a.host.computers.requestLink(deviceOf(a).address, false),
        );
        return answer.state === "code" ? answer.credential : yield* Effect.die(answer.state);
      });
      const overLink = yield* oauthClient(() => a.host.computers.connect(deviceOf(a).address));
      // Another way to the same server, with the very same Host header.
      const port = Number(new URL(b.served.url).port);
      const direct = yield* oauthClient(async () => NodeNet.connect(port, "127.0.0.1"));
      const offAndOn = Effect.promise(async () => {
        await b.host.setAllowed(deviceOf(b).address, false);
        await b.host.setAllowed(deviceOf(b).address, true);
      });

      const kept = yield* code;
      expect(yield* direct.approve(kept)).toBeUndefined();
      expect(yield* overLink.exchange(yield* overLink.approve(kept))).toBe("token");
      expect(yield* b.served.linkedSessions).toHaveLength(1);

      // Approved over the link, and carried elsewhere before it became a token.
      const carried = yield* overLink.approve(yield* code);
      expect(carried).toBeDefined();
      expect(yield* direct.exchange(carried)).toBe("invalid_grant");

      // Allowed off ends what was issued and what is pending, also once it is on again.
      const unused = yield* code;
      const pending = yield* overLink.approve(yield* code);
      expect(pending).toBeDefined();
      yield* offAndOn;
      expect(yield* b.served.linkedSessions).toEqual([]);
      expect(yield* overLink.approve(unused)).toBeUndefined();
      expect(yield* direct.approve(unused)).toBeUndefined();
      expect(yield* overLink.exchange(pending)).toBe("invalid_grant");

      // And so does removing it, also once it is paired again.
      const beforeRemoval = yield* code;
      const pendingRemoval = yield* overLink.approve(yield* code);
      yield* Effect.promise(() => b.host.removeDevice(deviceOf(b).address));
      expect(yield* direct.approve(beforeRemoval)).toBeUndefined();
      expect(yield* direct.exchange(pendingRemoval)).toBe("invalid_grant");
      yield* Effect.promise(() => a.host.removeDevice(deviceOf(a).address));
      yield* pair(server, a, b);
      expect(yield* overLink.approve(beforeRemoval)).toBeUndefined();
      expect(yield* overLink.exchange(pendingRemoval)).toBe("invalid_grant");
      expect(yield* b.served.linkedSessions).toEqual([]);
    }),
  ),
);

/** A computer that claims to be Box, down to its descriptor. */
const impostor = descriptorOf("environment-box", "Impostor");
const signIns = (to: Running) => to.requests.filter((url) => url.startsWith("/oauth/"));

it.live("a renewal by hand never sends its code to another computer that claims the id", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url, { byAddress: true });
      const b = yield* environment(box, server.url, { byAddress: true });
      const c = yield* environment(impostor, server.url);
      const renew = Effect.gen(function* () {
        const pairing = yield* b.served.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        return yield* a.links.link({
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
      });

      // Linked at an address, while only the impostor is paired.
      yield* linkTo(a.links, b.served);
      yield* pair(server, a, c);
      expect(yield* renew).toMatchObject({ label: "Box", urls: [b.served.url] });
      expect((yield* a.call(box.environmentId)).caller).toBe("Quotient · Laptop");
      // The address answers as something else for now, which moves nothing.
      yield* Ref.set(b.served.descriptor, descriptorOf("environment-other", "Other"));
      expect(yield* renew.pipe(Effect.flip)).toMatchObject({ reason: "unreachable" });
      yield* Ref.set(b.served.descriptor, box);
      expect(yield* linkOf(a, b)).toMatchObject({ urls: [b.served.url] });

      // Linked over the relay, and that computer is no longer paired.
      yield* a.links.unlink(box.environmentId);
      yield* Effect.promise(() => a.host.removeDevice(deviceOf(a).address));
      yield* pair(server, a, b);
      const real = deviceOf(a).address;
      expect(yield* renew).toMatchObject({ overRelay: true });
      yield* Effect.promise(() => c.host.removeDevice(deviceOf(c).address));
      yield* pair(server, a, c);
      expect(yield* renew).toMatchObject({ overRelay: true, label: "Box" });
      yield* Effect.promise(() => a.host.removeDevice(real));
      expect(yield* renew.pipe(Effect.flip)).toMatchObject({ reason: "unreachable" });

      expect(signIns(c)).toEqual([]);
      expect(yield* c.served.linkedSessions).toEqual([]);
      expect(yield* Ref.get(c.served.bearers)).toEqual([]);
    }),
  ),
);

it.live("another computer that claims a linked environment neither gets its link nor breaks it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      const c = yield* environment(impostor, server.url);
      yield* pair(server, a, b);
      yield* a.autoLink;
      yield* linked(a, b);
      yield* pair(server, a, c);
      yield* until(
        "Laptop knows both",
        Effect.sync(
          () =>
            a.host.status().devices.filter((device) => device.environmentId === box.environmentId)
              .length === 2,
        ),
      );
      yield* Effect.sleep("300 millis");
      expect((yield* a.call(box.environmentId)).caller).toBe("Quotient · Laptop");
      expect(yield* linkOf(a, b)).toMatchObject({ label: "Box", overRelay: true });

      // The link is still looked after, with the computer it was made with.
      const before = b.asked;
      yield* a.restart;
      yield* askedAgain(b, before);
      expect((yield* a.call(box.environmentId)).caller).toBe("Quotient · Laptop");
      expect(yield* b.served.linkedSessions).toHaveLength(1);

      // Without a link neither is believed.
      yield* Effect.promise(() => b.host.setAllowed(deviceOf(b).address, false));
      yield* unlinked(a, b);
      yield* Effect.promise(() => b.host.setAllowed(deviceOf(b).address, true));
      yield* Effect.sleep("500 millis");
      expect(yield* linkOf(a, b)).toBeUndefined();

      expect(c.asked).toBe(0);
      expect(signIns(c)).toEqual([]);
      expect(yield* Ref.get(c.served.bearers)).toEqual([]);
    }),
  ),
);

it.live("a failed attempt for a computer the user then links by hand is over", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      b.answer = (request, response) => {
        if (request.url !== "/device-peer/v1/link") return false;
        b.asked += 1;
        request.resume();
        response.writeHead(500).end();
        return true;
      };
      yield* pair(server, a, b);
      yield* a.autoLink;
      yield* askedAgain(b, 0);
      yield* linkOverRelay(a.links, b.served, box, "read-only");
      const [asked, listed] = [b.asked, a.listed];
      // Past the time of the next attempt, 5 seconds after the first.
      yield* Effect.sleep("6 seconds");
      expect(b.asked).toBe(asked);
      expect(a.listed - listed).toBeLessThan(10);
    }),
  ),
);

it.live("reads only so much of a paired computer's answers while linking to it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      yield* pair(server, a, b);
      const linkByHand = a.links.link({
        pairingCode: "secret-code",
        access: "auto",
        expectedEnvironmentId: box.environmentId,
      });
      /** A valid answer but for its size, which no header tells. */
      const padded = (path: string, status: number, body: object) => {
        b.answer = (request, response) => {
          if (request.url !== path) return false;
          request.resume();
          response.writeHead(status, { "content-type": "application/json" });
          response.write(`{"padding":"${"x".repeat(300 * 1024)}",`);
          response.end(JSON.stringify(body).slice(1));
          return true;
        };
      };
      padded("/.well-known/t3/environment", 200, box);
      expect((yield* linkByHand.pipe(Effect.flip)).reason).toBe("unreachable");
      expect(signIns(b)).toEqual([]);

      padded("/oauth/mcp/register", 400, {
        error: "invalid_client_metadata",
        error_description: "Read to its end.",
      });
      const refused = yield* linkByHand.pipe(Effect.flip);
      expect(signIns(b)).toEqual(["/oauth/mcp/register"]);
      expect(refused.reason).not.toBe("pairing_rejected");
    }),
  ),
);

it.live("a paired computer cannot have a pairing code repeated in an error or a log", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* relay;
      const a = yield* environment(laptop, server.url);
      const b = yield* environment(box, server.url);
      const codes: Array<string> = [];
      b.answer = (request, response) => {
        if (request.url !== "/oauth/mcp/decision") return false;
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const { code } = JSON.parse(body).decision as { code: string };
          codes.push(code);
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ _tag: "AuthMcpApprovalError", message: `No: ${code}` }));
        });
        return true;
      };
      const logged: Array<string> = [];
      const shown = (value: unknown) =>
        NodeUtil.inspect(value, { depth: 12, showHidden: true, getters: true });
      yield* pair(server, a, b);
      yield* a.autoLink.pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => void logged.push(shown([entry.message, entry.cause]))),
          ]),
        ),
        Effect.provideService(References.MinimumLogLevel, "Trace"),
      );
      yield* until(
        "the attempt failed",
        Effect.sync(() => logged.some((entry) => entry.includes("Could not link"))),
      );
      const refused = yield* a.links
        .link({
          pairingCode: "secret-code",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(refused.message).toContain("did not accept the pairing code");

      expect(codes).toHaveLength(2);
      expect(codes[1]).toBe("secret-code");
      for (const code of codes) {
        expect(logged.join("\n")).not.toContain(code);
        expect(shown(refused)).not.toContain(code);
      }
    }),
  ),
);
