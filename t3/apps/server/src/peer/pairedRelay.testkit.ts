// Pairs the environment a test serves with the one that links to it, through an in-process relay,
// so that everything between them travels over the encrypted device link.
// oxlint-disable effecttsgo/node-builtin-import -- the hosts and the relay are plain Node modules.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { AuthStandardClientScopes, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { formatDevicePairing } from "@t3tools/shared/phoneLink";
import { TestRelay } from "@t3tools/shared/testing/linkRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { linkIssuing } from "../phoneLink/DeviceLinks.ts";
import { DeviceLinkHost } from "../phoneLink/host.ts";
import { interceptDeviceLinkRequests, setDeviceLinkInterceptor } from "../phoneLink/intercept.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import type { ServedPeer } from "./PeerLinks.testkit.ts";

const timing = {
  reconnectMin: 20,
  reconnectMax: 100,
  retry: 150,
  retryMax: 600,
  lost: 40,
  pairing: 3000,
  signIn: 2000,
};

/** The HTTP server to serve the linked environment on: as `NodeHttpServer.layerTest`, but paired. */
export const layerPairedServer = Layer.fresh(
  NodeHttpServer.layer(() => interceptDeviceLinkRequests(NodeHttp.createServer()), {
    port: 0,
    host: "127.0.0.1",
  }),
);

const holds = (what: string, check: () => boolean) =>
  Effect.sync(check).pipe(
    Effect.flatMap((done) => (done ? Effect.void : Effect.fail("not yet" as const))),
    Effect.retry(Schedule.spaced("20 millis")),
    Effect.timeoutOrElse({
      duration: "8 seconds",
      orElse: () => Effect.die(new Error(`Timed out waiting until ${what}`)),
    }),
  );

/**
 * Pairs `peer`, served on `layerPairedServer`, with an environment that is `here`. Returns what
 * that one is given as `PairedComputers`. One pair at a time: the server's hook is process-wide.
 */
export const pairOverRelay = Effect.fnUntraced(function* (
  here: ExecutionEnvironmentDescriptor,
  peer: ServedPeer,
  peerDescriptor: ExecutionEnvironmentDescriptor,
) {
  const relay = yield* Effect.acquireRelease(
    Effect.promise(() => new TestRelay().listen()),
    (server) => Effect.sync(() => server.close()),
  );
  const host = (
    descriptor: ExecutionEnvironmentDescriptor,
    port: number,
    links: Partial<ReturnType<typeof linkIssuing>> = {},
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "paired-relay-test-"));
        const started = new DeviceLinkHost({
          directory,
          name: descriptor.label,
          target: { host: "127.0.0.1", port },
          defaultRelayUrl: relay.url,
          unavailable: null,
          timing,
          environmentId: descriptor.environmentId,
          issueCode: () => Promise.resolve("unused"),
          channelWait: 4000,
          ...links,
        });
        started.start();
        return { started, directory };
      }),
      ({ started, directory }) =>
        Effect.sync(() => {
          started.close();
          NodeFS.rmSync(directory, { recursive: true, force: true });
        }),
    ).pipe(Effect.map(({ started }) => started));

  const there = yield* host(
    peerDescriptor,
    Number(new URL(peer.url).port),
    linkIssuing(peer.auth, peer.authSessions, undefined, Effect.runPromise),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      setDeviceLinkInterceptor({
        handleRequest: (request, response) => there.handleRequest(request, response),
        handleUpgrade: (request, socket, head) => there.handleUpgrade(request, socket, head),
      }),
    ),
    () => Effect.sync(() => setDeviceLinkInterceptor(undefined)),
  );

  // The linking side serves nothing but its device link.
  let answering: DeviceLinkHost | undefined;
  const own = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeHttp.createServer((request, response) => {
        if (answering?.handleRequest(request, response) !== true) response.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server;
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const mine = yield* host(here, (own.address() as NodeNet.AddressInfo).port);
  answering = mine;

  const invitation = yield* Effect.promise(() =>
    there.createInvitation(() => undefined, AuthStandardClientScopes),
  );
  yield* holds("the relay has the invitation", () => relay.holds(invitation.link));
  yield* Effect.promise(() =>
    mine.joinDevice(formatDevicePairing({ link: invitation.link, token: "unused" }), true, {
      sessionId: "owner",
      scopes: AuthStandardClientScopes,
    }),
  );
  yield* holds("the environments know each other", () =>
    [there, mine].every((side) =>
      side.status().devices.some((device) => device.environmentId !== null),
    ),
  );
  return mine.computers;
});

/** Links `links` to the paired `peer` with a code from it and no address, so over the relay. */
export const linkOverRelay = (
  links: PeerLinks.PeerLinks["Service"],
  peer: ServedPeer,
  descriptor: ExecutionEnvironmentDescriptor,
  access: "read-only" | "full-access",
) =>
  peer.auth
    .issuePairingCredential({ access, purpose: "peer-link" })
    .pipe(
      Effect.flatMap((pairing) =>
        links.link({
          pairingCode: pairing.credential,
          access,
          expectedEnvironmentId: descriptor.environmentId,
        }),
      ),
    );
