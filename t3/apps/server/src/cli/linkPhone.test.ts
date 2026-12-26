// The command against the real auth endpoints and session auth; only device linking is faked.
// oxlint-disable effecttsgo/node-builtin-import -- CLI integration uses real Node HTTP and files.
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  DeviceLinkError,
  type DeviceLinkStatus,
  EnvironmentHttpApi,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceLinks from "../phoneLink/DeviceLinks.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { layerPairAuth, makePairServerConfig } from "./pair.ts";
import { serverClient } from "./runningServer.ts";

const TEXT = "quotient-device:secret-invitation";

const layerCli = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const descriptor = {
  environmentId: "link-test-environment",
  label: "link-test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.1",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: { repositoryIdentity: true },
};

interface Fake {
  status: DeviceLinkStatus;
  lifetime: number;
  failure?: string;
  readonly granted: Array<ReadonlyArray<AuthEnvironmentScope>>;
  readonly cancelled: Array<string>;
}

const makeFake = (): Fake => ({
  status: {
    unavailable: null,
    relayUrl: "http://relay.invalid",
    relaySource: "server",
    connection: "ready",
    error: null,
    devices: [],
    invitation: null,
    paired: null,
    tasks: [],
  },
  lifetime: 600_000,
  granted: [],
  cancelled: [],
});

const layerFakeLinks = (fake: Fake) =>
  Layer.succeed(DeviceLinks.DeviceLinks, {
    status: () => Effect.sync(() => fake.status),
    createInvitation: (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
      Effect.suspend(() => {
        if (fake.failure !== undefined) {
          return Effect.fail(new DeviceLinkError({ detail: fake.failure }));
        }
        fake.granted.push(scopes);
        const expiresAt = Date.now() + fake.lifetime;
        fake.status = { ...fake.status, invitation: { id: "invite-1", expiresAt } };
        return Effect.succeed({ id: "invite-1", text: TEXT, expiresAt });
      }),
    cancelInvitation: (id: string) => Effect.sync(() => void fake.cancelled.push(id)),
  } as unknown as DeviceLinks.DeviceLinks["Service"]);

const testApi = HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth);

/** A server on its own state directory, recorded as running the way `t3 serve` records it. */
const withServer = <A, E, R>(
  fake: Fake,
  run: (input: { readonly baseDir: string; readonly origin: string }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-link-phone-test-"));
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 1,
    });
    const config = yield* makePairServerConfig({
      target: { baseDir, variant: "userdata", state, descriptor: descriptor as never },
      logLevel: "Error",
    });
    yield* ServerConfig.ensureServerDirectories(config);
    const routes = HttpRouter.serve(
      Layer.mergeAll(
        HttpApiBuilder.layer(testApi).pipe(
          Layer.provide(AuthHttp.layer),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
        ),
        HttpRouter.add("GET", "/.well-known/t3/environment", HttpServerResponse.json(descriptor)),
      ),
      { disableLogger: true, disableListenLog: true },
    ).pipe(
      Layer.provide(layerFakeLinks(fake)),
      Layer.provideMerge(layerPairAuth(config)),
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" }),
      ),
    );
    return yield* Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      const address = server.address;
      if (typeof address === "string" || !("port" in address)) {
        return yield* Effect.die("Expected a TCP address");
      }
      yield* persistServerRuntimeState({
        path: config.serverRuntimeStatePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        }),
      });
      return yield* run({ baseDir, origin: `http://127.0.0.1:${String(address.port)}` });
    }).pipe(Effect.provide(routes));
  });

const linkPhone = (baseDir: string) =>
  runCliWith(["link-phone", "--base-dir", baseDir], { version: "0.0.0" });

const output = Effect.map(TestConsole.logLines, (lines) => lines.join("\n"));

const printed = output.pipe(
  Effect.filterOrFail((text) => text.includes("Waiting for the phone")),
  Effect.retry(Schedule.spaced("20 millis")),
  Effect.timeout("10 seconds"),
);

const activeSessions = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* auth.listSessions();
  return sessions.filter((session) => session.subject === "cli");
});

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Layer.mergeAll(layerCli, TestConsole.layer)), Effect.scoped);

describe("t3 link-phone", () => {
  it.live("prints the code, waits for the phone and reports its name", () => {
    const fake = makeFake();
    return withServer(fake, ({ baseDir }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(linkPhone(baseDir));
        const shown = yield* printed;
        assert.include(shown, TEXT);
        assert.include(shown, "Expires: ");
        assert.include(shown, "Add Environment");
        assert.isTrue(shown.includes("█") || shown.includes("▀"));
        // The session that watches holds what the phone gets, and no more.
        assert.deepEqual([...fake.granted[0]!].sort(), [...AuthStandardClientScopes].sort());
        const [session] = yield* activeSessions;
        assert.isDefined(session);

        fake.status = {
          ...fake.status,
          invitation: null,
          paired: { invitationId: "invite-1", address: "phone", name: "Test Phone" },
        };
        yield* Fiber.join(running);
        assert.include(yield* output, "Linked Test Phone.");
        assert.deepEqual(fake.cancelled, []);
        assert.deepEqual(yield* activeSessions, []);
      }),
    ).pipe(provide);
  });

  it.live("fails when the invitation expires, and withdraws it", () => {
    const fake = makeFake();
    fake.lifetime = 200;
    return withServer(fake, ({ baseDir }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(linkPhone(baseDir));
        assert.include(String(error), "expired before a phone linked");
        assert.notInclude(String(error), TEXT);
        assert.deepEqual(fake.cancelled, ["invite-1"]);
      }),
    ).pipe(provide);
  });

  it.live("fails when another invitation replaces this one", () => {
    const fake = makeFake();
    return withServer(fake, ({ baseDir }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(Effect.flip(linkPhone(baseDir)));
        yield* printed;
        fake.status = { ...fake.status, invitation: { id: "other", expiresAt: 0 } };
        assert.include(String(yield* Fiber.join(running)), "cancelled or replaced");
      }),
    ).pipe(provide);
  });

  it.live("cancels the invitation when interrupted, as by Ctrl+C", () => {
    const fake = makeFake();
    return withServer(fake, ({ baseDir }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(linkPhone(baseDir));
        yield* printed;
        yield* Fiber.interrupt(running);
        assert.deepEqual(fake.cancelled, ["invite-1"]);
        assert.deepEqual(yield* activeSessions, []);
      }),
    ).pipe(provide);
  });

  it.live("says why linking is unavailable without making an invitation", () => {
    const fake = makeFake();
    fake.status = { ...fake.status, unavailable: "policy" };
    return withServer(fake, ({ baseDir }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(linkPhone(baseDir));
        assert.include(String(error), "does not allow remote clients");
        assert.deepEqual(fake.granted, []);
      }),
    ).pipe(provide);
  });

  it.live("passes on why the relay could not be reached", () => {
    const fake = makeFake();
    fake.failure = "The relay cannot be reached";
    return withServer(fake, ({ baseDir }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(linkPhone(baseDir));
        assert.include(
          String(error),
          "Could not create a link invitation. The relay cannot be reached",
        );
      }),
    ).pipe(provide);
  });

  it.live("says when no server is running", () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-link-phone-none-"));
      const exit = yield* Effect.exit(linkPhone(baseDir));
      assert.isTrue(Exit.isFailure(exit));
      const error = yield* Effect.flip(linkPhone(baseDir));
      assert.include(String(error), "No running Quotient server found.");
    }).pipe(provide),
  );

  it.live("grants no more than the caller has, and needs the access scope", () => {
    const fake = makeFake();
    return withServer(fake, ({ origin }) =>
      Effect.gen(function* () {
        const create = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
          serverClient(origin, scopes).pipe(
            Effect.flatMap((client) => client.auth.createDeviceInvitation({ headers: {} })),
            Effect.scoped,
          );
        const refused = yield* Effect.flip(
          create([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        );
        assert.include(String(refused), "access:write");
        assert.deepEqual(fake.granted, []);
        yield* create([AuthOrchestrationReadScope, AuthAccessWriteScope]);
        assert.deepEqual(
          [...fake.granted[0]!].sort(),
          [AuthAccessWriteScope, AuthOrchestrationReadScope].sort(),
        );
      }),
    ).pipe(provide);
  });
});
