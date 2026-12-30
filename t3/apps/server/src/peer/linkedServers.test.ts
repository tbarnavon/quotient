// Two servers as they ship, each in a process of its own with every route it serves, introduced to
// each other by a client of both. Nothing here mounts a route: what a link needs and the server
// does not serve fails this test.
// oxlint-disable effecttsgo/node-builtin-import -- the servers are child processes with scratch homes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  type DeviceLinkStatus,
  ExecutionEnvironmentDescriptor,
  MCP_PEER_LINK_SOFTWARE_ID,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

const SERVER_DIRECTORY = NodePath.resolve(import.meta.dirname, "../..");
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** A server from its own entry point, with a client signed in as a standard, non-admin one. */
const startServer = Effect.fnUntraced(function* (label: string, relayUrl: string | undefined) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linked-servers-test-"))),
    (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
  );
  const baseDirectory = NodePath.join(directory, "data");
  const workspace = NodePath.join(directory, `workspace-${label}`);
  const home = NodePath.join(directory, "home");
  for (const path of [baseDirectory, workspace, home]) NodeFS.mkdirSync(path);
  yield* Effect.promise(async () => {
    const git = (...args: ReadonlyArray<string>) => execFile("git", ["-C", workspace, ...args]);
    await git("init", "-q");
    // The same repository on both, which is how a thread finds where to move.
    await git("remote", "add", "origin", "https://github.com/acme/app.git");
    await git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "Start",
    );
  });
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/^(QUOTIENT|T3CODE|VITEST|VITE)_?/.test(name),
      ),
    ),
    HOME: home,
    ...(relayUrl === undefined ? {} : { QUOTIENT_LINK_RELAY_URL: relayUrl }),
  };
  const port = yield* Effect.promise(freePort);
  const origin = `http://127.0.0.1:${port}`;
  let output = "";
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "src/bin.ts",
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--base-dir",
          baseDirectory,
          "--no-browser",
          "--log-level",
          "warn",
          workspace,
        ],
        { cwd: SERVER_DIRECTORY, env: environment, stdio: ["ignore", "pipe", "pipe"] },
      );
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
      }
      return child;
    }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode !== null) return;
        const ended = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await ended;
      }),
  );
  const http = yield* HttpClient.HttpClient;
  const descriptor = yield* http.get(`${origin}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
    Effect.retry(Schedule.spaced("200 millis")),
    Effect.timeoutOrElse({
      duration: "90 seconds",
      orElse: () => Effect.die(new Error(`The ${label} server did not start:\n${output}`)),
    }),
  );
  const token = yield* Effect.promise(async () => {
    const { stdout } = await execFile(
      process.execPath,
      ["src/bin.ts", "auth", "session", "issue", "--base-dir", baseDirectory, "--token-only"],
      { cwd: SERVER_DIRECTORY, env: environment },
    );
    return stdout.trim().split("\n").at(-1)!.trim();
  });
  const signedIn = http.pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader(
          ORCHESTRATION_PROTOCOL_HEADER,
          String(ORCHESTRATION_PROTOCOL_VERSION),
        ),
      ),
    ),
    HttpClient.filterStatusOk,
  );
  const { ticket } = yield* signedIn
    .post(`${origin}/api/auth/websocket-ticket`)
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  const rpc = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));

  /** The first pushed status that fits: nothing here asks again. */
  const status = (what: string, fits: (status: DeviceLinkStatus) => boolean) =>
    rpc["server.subscribeDeviceLink"]({}).pipe(
      Stream.filter(fits),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () => Effect.die(new Error(`${label} never showed ${what}:\n${output}`)),
      }),
    );

  const projectId = ProjectId.make(`project-${label}`);
  const threadId = ThreadId.make(`thread-${label}`);
  yield* signedIn.execute(
    HttpClientRequest.post(`${origin}/api/projects/mutate`).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        type: "project.create",
        commandId: `create-project-${label}`,
        projectId,
        title: `Project of ${label}`,
        workspaceRoot: workspace,
      }),
    ),
  );
  yield* rpc["orchestration.launchThread"]({
    commandId: CommandId.make(`create-thread-${label}`),
    threadId,
    projectId,
    title: `Thread of ${label}`,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-6",
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
  });
  return {
    label,
    origin,
    http,
    rpc,
    status,
    projectId,
    threadId,
    environmentId: descriptor.environmentId,
    log: () => output,
  };
});
type Server = Effect.Success<ReturnType<typeof startServer>>;

/** All an app connected to both does: one call on each. */
const introduce = Effect.fnUntraced(function* (inviting: Server, joining: Server) {
  const { text } = yield* inviting.rpc["server.createDeviceInvitation"]({});
  yield* joining.rpc["server.joinDevice"]({ text, allow: true });
});

const linkTo = (status: DeviceLinkStatus, other: Server) =>
  status.devices.find((device) => device.environmentId === other.environmentId);

const shows = (server: Server, other: Server, state: string) =>
  server.status(
    `"${state}" for ${other.label}`,
    (status) => linkTo(status, other)?.environmentLink === state,
  );

const linkedBothWays = Effect.fnUntraced(function* (a: Server, b: Server) {
  yield* Effect.all([shows(a, b, "linked"), shows(b, a, "linked")], { concurrency: 2 });
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    const { devices } = yield* from.status("the other computer", () => true);
    expect(devices).toMatchObject([
      { kind: "computer", allowed: true, allowsThis: true, environmentId: to.environmentId },
    ]);
    expect((yield* from.rpc["peerLinks.list"]({})).links).toMatchObject([
      { environmentId: to.environmentId, status: "reachable", overRelay: true, urls: [] },
    ]);
  }
});

const LINK_REQUESTS = [
  ["GET", "/.well-known/oauth-authorization-server"],
  ["GET", "/.well-known/oauth-protected-resource"],
  ["GET", "/.well-known/oauth-protected-resource/mcp"],
  ["GET", "/oauth/mcp/authorize"],
  ["POST", "/oauth/mcp/register"],
  ["POST", "/oauth/mcp/decision"],
  ["POST", "/oauth/mcp/token"],
  ["POST", "/oauth/mcp/revoke"],
  ["GET", "/mcp"],
  ["POST", "/mcp"],
  ["DELETE", "/mcp"],
  ["POST", "/api/peer-link/client-pairing"],
  ["GET", `${PEER_LINK_THREAD_STREAM_ROUTE}?thread=thread`],
  ["GET", `${PEER_LINK_THREAD_HISTORY_ROUTE}?thread=thread`],
  ["GET", `${PEER_LINK_THREAD_ITEM_ROUTE}?thread=thread`],
] as const;

const statusesAt = (
  server: Server,
  base: string,
  requests: ReadonlyArray<readonly [string, string]>,
  headers: Readonly<Record<string, string>> = {},
) =>
  Effect.forEach(requests, ([method, path]) =>
    server.http
      .execute(
        HttpClientRequest.make(method as "GET")(`${server.origin}${base}${path}`).pipe(
          HttpClientRequest.setHeaders(headers),
          method === "POST"
            ? HttpClientRequest.bodyJsonUnsafe({
                client_name: "Quotient · Test",
                redirect_uris: ["http://127.0.0.1/callback"],
                software_id: MCP_PEER_LINK_SOFTWARE_ID,
              })
            : (request) => request,
        ),
      )
      .pipe(Effect.map((response) => `${method} ${path} ${response.status}`)),
  );
const notFound = (requests: ReadonlyArray<readonly [string, string]>) =>
  requests.map(([method, path]) => `${method} ${path} 404`);

it.live(
  "two servers introduced by one client link both ways over the relay, and serve links nowhere else",
  () =>
    Effect.gen(function* () {
      const relay = yield* Effect.acquireRelease(
        Effect.promise(() => new TestRelay().listen()),
        (server) => Effect.sync(() => server.close()),
      );
      // Only one of them knows a relay: the invitation carries it to the other.
      const [a, b] = yield* Effect.all(
        [startServer("laptop", undefined), startServer("box", relay.url)],
        { concurrency: 2 },
      );
      expect((yield* a.status("anything", () => true)).relayUrl).toBeNull();
      yield* introduce(b, a);
      yield* linkedBothWays(a, b);

      // An MCP tool call each way: where a thread could move is asked of the other environment.
      for (const [from, to] of [
        [a, b],
        [b, a],
      ] as const) {
        const { options } = yield* from.rpc["threadHandoff.options"]({ threadId: from.threadId });
        expect(options).toMatchObject([
          { environmentId: to.environmentId, projectId: to.projectId, reason: null },
        ]);
      }
      // A linked thread, read by a client of the environment that links.
      const read = yield* a.rpc["peerLinks.subscribeThread"]({
        environmentId: b.environmentId,
        threadId: b.threadId,
      }).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(read).toMatchObject({
        kind: "snapshot",
        projection: { thread: { id: b.threadId, title: "Thread of box" } },
      });
      expect(
        yield* a.rpc["peerLinks.pairClient"]({ environmentId: b.environmentId }),
      ).toMatchObject({ environmentId: b.environmentId });

      // A thread moves with its files, as a bundle of the repository.
      yield* a.rpc["threadHandoff.start"]({ threadId: a.threadId, environmentId: b.environmentId });
      const moved = yield* a.rpc["orchestration.getThreadProjection"]({
        threadId: a.threadId,
      }).pipe(
        Effect.map(({ thread }) => thread.handoff),
        Effect.repeat({
          schedule: Schedule.spaced("200 millis"),
          until: (handoff) => handoff?.state === "departed" || handoff?.state === "failed",
        }),
        Effect.timeout("30 seconds"),
      );
      expect(moved).toMatchObject({ state: "departed", environmentId: b.environmentId });

      // To anyone else these routes do not exist, whatever the request says about itself.
      for (const server of [a, b]) {
        expect(yield* statusesAt(server, "", LINK_REQUESTS)).toEqual(notFound(LINK_REQUESTS));
        expect(
          yield* statusesAt(server, "", LINK_REQUESTS, {
            host: "device-link.invalid",
            "x-forwarded-for": "127.0.0.1",
            "x-forwarded-host": "device-link.invalid",
          }),
        ).toEqual(notFound(LINK_REQUESTS));
      }
      // Nor to a client that opens the other computer through this one.
      const [device] = (yield* a.status("the other computer", () => true)).devices;
      const { path } = yield* a.rpc["server.resolveDeviceEndpoint"]({ address: device!.address });
      const through = path.replace(/\/$/, "");
      expect(yield* statusesAt(a, through, [["GET", "/.well-known/t3/environment"]])).toEqual([
        "GET /.well-known/t3/environment 200",
      ]);
      const between = [
        ...LINK_REQUESTS,
        ["POST", "/device-peer/v1/link"],
        ["POST", "/device-peer/v1/code"],
        ["POST", "//device-peer/v1/code"],
        ["POST", "/device-peer/v1/%63ode"],
        ["POST", "/x/../device-peer/v1/code"],
      ] as const;
      expect(yield* statusesAt(a, through, between)).toEqual(notFound(between));

      // An address is no way to link any more, and says so.
      const byAddress = yield* a.rpc["peerLinks.link"]({
        url: b.origin,
        pairingCode: "unused",
        access: "auto",
      }).pipe(Effect.flip);
      expect(byAddress.message).toContain("over the encrypted relay");

      // Introducing them again is harmless.
      yield* introduce(b, a);
      yield* linkedBothWays(a, b);

      // It also brings back a link the user removed, and one that Allowed being off had ended.
      yield* a.rpc["peerLinks.unlink"]({ environmentId: b.environmentId });
      yield* shows(a, b, "removed");
      yield* introduce(b, a);
      yield* linkedBothWays(a, b);

      const addressOnBox = (yield* b.status("the other computer", () => true)).devices[0]!.address;
      yield* b.rpc["server.setDeviceAllowed"]({ address: addressOnBox, allowed: false });
      yield* shows(a, b, "not-allowed");
      expect((yield* a.rpc["peerLinks.list"]({})).links).toEqual([]);
      yield* introduce(b, a);
      yield* linkedBothWays(a, b);

      expect(a.log()).not.toContain("Could not link");
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  { timeout: 240_000 },
);
