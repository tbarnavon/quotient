// What an environment serves to the environments linked to it, and to no one else: the sign-in a
// link is made with, `/mcp`, client pairing and thread reads. The production server and the tests
// mount the same layers from here.
import {
  AuthMcpRegistrationError,
  EnvironmentHttpApi,
  MCP_PEER_LINK_SOFTWARE_ID,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import { tunnelCaller } from "../phoneLink/tunnelSockets.ts";
import * as PeerHttp from "./http.ts";
import { isLinkRequest } from "./linkRoutePaths.ts";
import * as LinkThreadHttp from "./linkThreadHttp.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

class LinkHttpApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink) {}

const NO_STORE = { "cache-control": "no-store" };

/**
 * Answers only what arrives through the tunnel of a paired computer that is allowed right now. The
 * server opened that tunnel's socket itself and knows it by its port: nothing in a request can
 * claim it. To anyone else these routes do not exist.
 */
export const layerTunnelOnly = HttpRouter.middleware((httpEffect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const caller = tunnelCaller(request.source);
    if (
      caller?.holder === undefined ||
      !caller.holder.isComputer(caller.device) ||
      !isLinkRequest(request.method, request.url)
    ) {
      return HttpServerResponse.empty({ status: 404, headers: NO_STORE });
    }
    // Not a 404: that would tell the computer that this version has no link routes.
    if (caller.grant === undefined) {
      return HttpServerResponse.empty({ status: 403, headers: NO_STORE });
    }
    return yield* httpEffect;
  }),
).layer;

/** The sign-in, for the client that links environments only. */
const layerLinkOAuth = Layer.effect(
  McpOAuth.McpOAuth,
  Effect.map(McpOAuth.McpOAuth, (oauth) =>
    McpOAuth.McpOAuth.of({
      ...oauth,
      register: (metadata) =>
        metadata.software_id === MCP_PEER_LINK_SOFTWARE_ID
          ? oauth.register(metadata)
          : Effect.fail(
              new AuthMcpRegistrationError({
                error: "invalid_client_metadata",
                error_description: "Only another Quotient environment can sign in here.",
              }),
            ),
    }),
  ),
).pipe(Layer.provide(McpOAuth.layer));

/** `/mcp` accepts a link's own session, and no other client's or thread's credential. */
const layerLinkSessions = Layer.merge(
  Layer.succeed(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.McpSessionRegistry.of({
      issue: () => Effect.die("No thread credential is issued for linked environments."),
      resolve: () => Effect.undefined,
      touch: () => Effect.void,
      revokeProviderSession: () => Effect.void,
      revokeThread: () => Effect.void,
      revokeAll: Effect.void,
    }),
  ),
  Layer.effect(
    McpHttpServer.McpClientAuthenticator,
    Effect.map(McpHttpServer.McpClientAuthenticator, (clients) =>
      McpHttpServer.McpClientAuthenticator.of({
        authenticate: (request) =>
          clients
            .authenticate(request)
            .pipe(Effect.map((scope) => (scope?.client?.linked === true ? scope : undefined))),
      }),
    ),
  ).pipe(Layer.provide(McpOAuth.layerMcpClientAuthenticator)),
);

/** The routes with `tools` on `/mcp`, still open to anyone: provide `layerTunnelOnly` to them. */
export const layerRoutes = <A, E, R>(tools: Layer.Layer<A, E, R>) =>
  Layer.merge(
    HttpApiBuilder.layer(LinkHttpApi).pipe(
      Layer.provide(
        McpOAuthHttp.layerWithLinkState(() => Effect.succeed({ linked: false })).pipe(
          Layer.provide(layerLinkOAuth),
        ),
      ),
      Layer.provide(PeerHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
    McpHttpServer.layerMcpTransport(tools).pipe(Layer.provide(layerLinkSessions)),
  );

/** As the server mounts it. Without tool search and milestone webhooks, which no link uses. */
export const layer = Layer.merge(
  layerRoutes(McpHttpServer.layerTools.pipe(Layer.provide(ToolFailures.layer))),
  LinkThreadHttp.layer,
).pipe(Layer.provide(layerTunnelOnly));
