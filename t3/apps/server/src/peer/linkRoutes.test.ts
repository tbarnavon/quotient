// oxlint-disable effecttsgo/node-builtin-import -- requests go over sockets the test registers itself.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { registerTunnelSocket, type TunnelHolder } from "../phoneLink/tunnelSockets.ts";
import { layerTunnelOnly } from "./linkRoutes.ts";

const COMPUTER = "computer";
const PHONE = "phone";
const DISALLOWED = "computer-not-allowed";

const holder: TunnelHolder = {
  grantOf: (device) => (device === DISALLOWED ? undefined : `grant-of-${device}`),
  isComputer: (device) => device !== PHONE,
  recordSession: () => true,
};

/** Refuses everyone, as the routes' own sign-in does: what is not 404 or 403 got past the gate. */
const layerRoutes = Layer.mergeAll(
  HttpRouter.add("POST", "/mcp", HttpServerResponse.empty({ status: 401 })),
  HttpRouter.add("GET", "/oauth/mcp/authorize", HttpServerResponse.empty({ status: 401 })),
  HttpRouter.add("GET", "/.well-known/oauth-authorization-server", HttpServerResponse.text("{}")),
).pipe(Layer.provide(layerTunnelOnly));

it.live(
  "the link routes exist only in the tunnel of a paired computer, whatever a request says",
  () =>
    Effect.gen(function* () {
      yield* Layer.build(
        HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }),
      );
      const { address } = yield* HttpServer.HttpServer;
      if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
      const { port } = address;
      const askOn = (
        socket: NodeNet.Socket,
        method: string,
        path: string,
        headers: NodeHttp.OutgoingHttpHeaders = {},
      ) =>
        Effect.promise(async () => {
          const response = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
            NodeHttp.request({ createConnection: () => socket, method, path, headers }, resolve)
              .once("error", reject)
              .end();
          });
          response.resume();
          socket.destroy();
          return response.statusCode;
        });
      const ask = (
        device: string | undefined,
        method: string,
        path: string,
        headers: NodeHttp.OutgoingHttpHeaders = {},
      ) =>
        Effect.gen(function* () {
          const socket = NodeNet.connect(port, "127.0.0.1");
          yield* Effect.promise(
            () => new Promise<void>((resolve) => socket.once("connect", () => resolve())),
          );
          if (device !== undefined) registerTunnelSocket(socket, device, holder);
          return yield* askOn(socket, method, path, headers);
        });

      expect(yield* ask(COMPUTER, "POST", "/mcp")).toBe(401);
      expect(yield* ask(COMPUTER, "POST", "/mcp?x=1")).toBe(401);
      // Its permission just ended: not a version without these routes, which 404 would say.
      expect(yield* ask(DISALLOWED, "POST", "/mcp")).toBe(403);
      expect(yield* ask(PHONE, "POST", "/mcp")).toBe(404);

      // Neither the server's own address nor anything a client can send will do.
      expect(yield* ask(undefined, "POST", "/mcp")).toBe(404);
      for (const headers of [
        { host: "device-link.invalid" },
        { "x-forwarded-for": "127.0.0.1", forwarded: "for=127.0.0.1" },
        { "x-quotient-device": COMPUTER, "x-device": COMPUTER },
        { authorization: "Bearer anything" },
      ]) {
        expect(yield* ask(undefined, "POST", "/mcp", headers)).toBe(404);
      }

      // Nor will the port of an open tunnel: the system gives it to another local program as well,
      // for a connection to another address of this server.
      const elsewhere = NodeNet.connect(port, "127.0.0.1");
      yield* Effect.promise(
        () => new Promise<void>((resolve) => elsewhere.once("connect", () => resolve())),
      );
      const { localAddress, localPort } = elsewhere;
      const tunnel = {
        localAddress,
        localPort,
        remoteAddress: "127.0.0.2",
        remotePort: port,
        once: () => tunnel,
      };
      registerTunnelSocket(tunnel as unknown as NodeNet.Socket, COMPUTER, holder);
      expect(yield* askOn(elsewhere, "POST", "/mcp")).toBe(404);

      // What no link asks for stays closed to a paired computer too, as do other spellings.
      for (const [method, path] of [
        ["GET", "/oauth/mcp/authorize"],
        ["GET", "/.well-known/oauth-authorization-server"],
        ["POST", "/mcp/"],
        ["POST", "//mcp"],
        ["POST", "/%6dcp"],
      ] as const) {
        expect([path, yield* ask(COMPUTER, method, path)]).toEqual([path, 404]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
