// oxlint-disable effecttsgo/node-builtin-import -- exercises real file permissions, symlink refusal and an authenticated Node HTTP boundary
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  OrchestrationV2TurnItemJson,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  TextGenerationError,
  UsageDay,
} from "@t3tools/contracts";
import { makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import { makeAcpContractDriver, type FakeAcpRuntimeOptions } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as AcpErrors from "effect-acp/errors";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { QuotientSettings } from "../settings.ts";
import {
  extractQuotientWorker,
  extractQuotientWorkChanges,
  handoffExcerpt,
  makeQuotientFlavor,
  quotientRuntimeInput,
  QuotientDriver,
  QuotientNativeDrivers,
  quotientUsageLimits,
} from "./driver.ts";

const model = {
  id: "fixture-model",
  provider: "fixture",
  account: "primary",
  can_orchestrate: true,
};
const quota = {
  subscription: "fixture/primary",
  window: "weekly",
  percent: 42,
  resetsAt: null,
  limited: false,
  source: "cli",
};
const token = "fixture-connection-token-not-a-real-secret";
const decodeSettings = Schema.decodeSync(QuotientSettings);
const encodeFailure = Schema.encodeSync(Schema.toCodecJson(TextGenerationError));

const core = Effect.fn("QuotientTest.core")(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quotient-driver-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const state = {
    fail: false,
    requests: 0,
    generationStatus: "ok",
    generationText: '{"title":"Fixture title"}',
    generationBody: undefined as unknown,
    orchestratorModes: ["efficient"] as readonly ("efficient" | "fast")[],
    orchestratorModel: undefined as string | undefined,
    backupModel: undefined as string | null | undefined,
    registration: undefined as { provider: string; instance: string; model?: string } | undefined,
    nativeAuthAction: undefined as string | undefined,
    nativeAuthInstance: undefined as string | undefined,
    /** The account and email of a signed-in entry, as the core reports them. */
    nativeLogin: undefined as { account: string | null; email: string } | undefined,
    signedInAt: undefined as Record<string, number> | undefined,
    usageWindow: undefined as { from: number; to: number } | undefined,
    environmentChanges: [] as unknown[],
    chatUsage: undefined as object | undefined,
    /** What the core answers `/project-usage` with; without it, it is too old for the route. */
    projectUsage: undefined as object | undefined,
    projectUsageQuery: "",
    /** How the core answers `/settings/environments`; without one it has no such route. */
    environments: undefined as
      | ((method: string | undefined, response: NodeHttp.ServerResponse) => void)
      | undefined,
  };
  const server = NodeHttp.createServer((request, response) => {
    state.requests++;
    const url = new URL(request.url ?? "/", "http://localhost");
    if (
      request.headers.authorization !== `Bearer ${token}` ||
      ![
        "/models",
        "/generate",
        "/settings/orchestrator",
        "/usage/dashboard",
        "/usage/records",
        "/project-usage",
        "/settings/native-provider",
        "/settings/native-auth/qoder",
        "/settings/environments",
      ].includes(url.pathname) &&
        !url.pathname.startsWith("/chats/")
    ) {
      response.writeHead(401);
      response.end();
      return;
    }
    if (state.fail) {
      response.writeHead(503);
      response.end();
      return;
    }
    response.setHeader("Content-Type", "application/json");
    if (url.pathname.startsWith("/chats/")) {
      if (!state.chatUsage) response.writeHead(404);
      response.end(JSON.stringify(state.chatUsage ?? { error: "Unknown chat" }));
      return;
    }
    if (url.pathname === "/project-usage") {
      state.projectUsageQuery = url.search;
      if (!state.projectUsage) response.writeHead(404);
      response.end(JSON.stringify(state.projectUsage ?? { error: "Not found" }));
      return;
    }
    if (url.pathname === "/settings/environments") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        if (body) state.environmentChanges.push(JSON.parse(body));
        if (state.environments) state.environments(request.method, response);
        else {
          response.writeHead(404);
          response.end();
        }
      });
      return;
    }
    if (url.pathname === "/usage/records") {
      const row = { session: "chat", ts: 1_000, input: 5, output: 7, cacheRead: 900_000, cacheWrite: 3 };
      response.end(
        JSON.stringify({
          source: "core-database",
          records: [
            { ...row, provider: "claude", model: "claude-opus-5-6" },
            { ...row, provider: "qoder", model: "auto" },
            { ...row, provider: "future-provider", model: "x" },
          ],
        }),
      );
      return;
    }
    if (url.pathname === "/usage/dashboard") {
      state.usageWindow = {
        from: Number(url.searchParams.get("from")),
        to: Number(url.searchParams.get("to")),
      };
      response.end(JSON.stringify({ period: state.usageWindow, modes: [], subscriptions: [] }));
      return;
    }
    if (
      request.url === "/generate" ||
      request.url === "/settings/orchestrator" ||
      request.url === "/settings/native-provider" ||
      request.url === "/settings/native-auth/qoder"
    ) {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.url === "/settings/native-auth/qoder") {
          const { action, owner, instance } = JSON.parse(body);
          state.nativeAuthAction = action;
          state.nativeAuthInstance = instance;
          if (action === "logout") state.nativeLogin = undefined;
          const waiting = owner !== "" && action !== "cancel";
          const url = "https://qoder.com/device/selectAccounts";
          response.end(
            JSON.stringify({
              phase: waiting ? "waiting" : action === "cancel" ? "cancelled" : "idle",
              flowId: waiting ? "core-fixture-flow" : null,
              authorizationUrl: waiting ? url : null,
              expiresAt: null,
              message: null,
              interaction: waiting
                ? { type: "browser", id: "core-fixture-flow", url, requiresConsent: false }
                : null,
              signedIn: state.nativeLogin !== undefined,
              ...(state.nativeLogin ? { email: state.nativeLogin.email } : {}),
            }),
          );
          return;
        }
        if (request.url === "/settings/native-provider") {
          expect(request.method).toBe("POST");
          state.registration = JSON.parse(body);
          sendCatalog();
          return;
        }
        if (request.url === "/settings/orchestrator") {
          expect(request.method).toBe("PATCH");
          const update = JSON.parse(body);
          if (update.backup === undefined) state.orchestratorModel = update.model;
          else state.backupModel = update.backup;
          response.end(
            JSON.stringify({
              model: state.orchestratorModel,
              ...(state.backupModel === undefined
                ? {}
                : { backup: state.backupModel, backupSharesAccount: state.backupModel !== null }),
            }),
          );
          return;
        }
        state.generationBody = JSON.parse(body);
        response.end(
          JSON.stringify({ status: state.generationStatus, text: state.generationText }),
        );
      });
      return;
    }
    sendCatalog();
    function sendCatalog() {
      response.end(
        JSON.stringify({
          defaultModel: state.orchestratorModes ? "quotient-orchestrator" : model.id,
          orchestratorModel: state.orchestratorModel,
          backupOrchestratorModel: state.backupModel,
          models: [
            ...(state.orchestratorModes
              ? [
                  {
                    id: "quotient-orchestrator",
                    name: "Orchestrator",
                    provider: "quotient",
                    can_orchestrate: true,
                    orchestrator_modes: state.orchestratorModes,
                  },
                ]
              : []),
            model,
            ...(state.registration
              ? [
                  {
                    id: "app-native-model",
                    name: state.registration.model ?? "Provider default",
                    provider: state.registration.provider,
                    can_orchestrate: true,
                  },
                ]
              : []),
            ...(state.nativeLogin
              ? [
                  {
                    id: "second-model",
                    name: "Second",
                    provider: "qoder",
                    account: "second",
                    can_orchestrate: true,
                  },
                ]
              : []),
            ...(state.orchestratorModel
              ? [{ ...model, id: "another-model", account: "secondary" }]
              : []),
            { ...model, id: "worker-only", can_orchestrate: false },
          ],
          quotas: [quota],
          ...(state.signedInAt ? { signedInAt: state.signedInAt } : {}),
          ...(state.nativeLogin
            ? {
                instance: { account: state.nativeLogin.account, models: ["second-model"] },
                emails: { "qoder/second": state.nativeLogin.email },
              }
            : {}),
        }),
      );
    }
  });
  yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    ),
    () =>
      Effect.promise(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }),
  );
  const connectionFile = NodePath.join(directory, "bridge.json");
  yield* Effect.promise(() =>
    NodeFSP.writeFile(
      connectionFile,
      JSON.stringify({
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        token,
        configPath: NodePath.join(directory, "config.yaml"),
      }),
      { mode: 0o600 },
    ),
  );
  return {
    state,
    config: decodeSettings({
      connectionFile,
      cliPath: NodePath.join(directory, "never-launch-cli.js"),
      nodePath: process.execPath,
    }),
  };
});

it.effect("adds a standalone adapter through the core and lists only its models", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    const launcherEnv = {
      T3CODE_HOME: NodePath.dirname(config.connectionFile),
      QUOTIENT_BRIDGE_NODE_PATH: config.nodePath,
      QUOTIENT_BRIDGE_CLI_PATH: config.cliPath,
    };
    const driver = QuotientNativeDrivers.find(
      (candidate) => candidate.driverKind === "quotientQoder",
    )!;
    const instance = yield* driver
      .create({
        instanceId: ProviderInstanceId.make("qoder-direct"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: { ...driver.defaultConfig(), model: "Efficient" },
      })
      .pipe(Effect.provideService(HostProcess.Environment, launcherEnv));
    expect(state.registration).toEqual({
      provider: "qoder",
      instance: "qoder-direct",
      model: "Efficient",
    });
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      driver: "quotientQoder",
      status: "ready",
      auth: { status: "unauthenticated", canLogout: false },
      setup: { canAuthenticate: true },
      models: [{ slug: "app-native-model", name: "Efficient", isDefault: true }],
      slashCommands: [],
    });
    expect((yield* instance.snapshot.getSnapshot).models).toHaveLength(1);
    const auth = instance.auth!;
    const signIn = yield* auth.start("test-client");
    const waiting = yield* auth.subscribe("test-client").pipe(
      Stream.filter((value) => value.phase === "waiting"),
      Stream.runHead,
    );
    expect(waiting).toMatchObject({
      value: {
        flowId: signIn.flowId,
        interaction: { type: "browser", url: "https://qoder.com/device/selectAccounts" },
      },
    });
    expect((yield* auth.cancel("test-client", signIn.flowId!)).phase).toBe("cancelled");
    expect(state.nativeAuthAction).toBe("cancel");
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect(
  "reads only the authenticated core catalog, filters unavailable models and keeps instances independent",
  () =>
    Effect.gen(function* () {
      const { config, state } = yield* core();
      const first = yield* QuotientDriver.create({
        instanceId: ProviderInstanceId.make("quotient-first"),
        displayName: undefined,
        enabled: true,
        environment: [],
        usageAccess: Effect.succeed(true),
        config,
      });
      const second = yield* QuotientDriver.create({
        instanceId: ProviderInstanceId.make("quotient-second"),
        displayName: undefined,
        enabled: true,
        environment: [],
        usageAccess: Effect.succeed(true),
        config,
      });
      expect(state.requests).toBe(2);
      expect(yield* first.snapshot.getSnapshot).toMatchObject({
        driver: "quotient",
        status: "ready",
        auth: { status: "unknown" },
        models: [{ slug: "quotient-orchestrator" }],
        textGenerationModels: [{ slug: "fixture-model" }],
      });
      expect((yield* first.snapshot.getSnapshot).models).toHaveLength(1);
      yield* first.snapshot.applyUsageLimits({
        complete: true,
        checkedAt: "2099-01-01T00:00:00.000Z",
        windows: [
          {
            id: "fixture/primary/weekly",
            label: "Primary weekly",
            kind: "weekly",
            usedPercent: 80,
          },
        ],
      });
      expect((yield* first.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(80);
      expect((yield* second.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(42);
      state.fail = true;
      expect(yield* first.snapshot.refresh).toMatchObject({
        status: "error",
        models: [{ slug: "quotient-orchestrator" }],
        textGenerationModels: [{ slug: "fixture-model" }],
      });
      expect((yield* second.snapshot.getSnapshot).status).toBe("ready");
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("refuses unsafe connection files before sending credentials", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    const alias = `${config.connectionFile}.symlink`;
    yield* Effect.promise(() => NodeFSP.symlink(config.connectionFile, alias));
    const instance = yield* QuotientDriver.create({
      instanceId: ProviderInstanceId.make("quotient-unsafe"),
      displayName: undefined,
      enabled: true,
      environment: [],
      config: { ...config, connectionFile: alias },
    });
    expect((yield* instance.snapshot.getSnapshot).status).toBe("error");
    expect(state.requests).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("honors changing usage access without hiding the model catalog", () =>
  Effect.gen(function* () {
    const { config } = yield* core();
    let allowed = false;
    const instance = yield* QuotientDriver.create({
      instanceId: ProviderInstanceId.make("quotient-access"),
      displayName: undefined,
      enabled: true,
      environment: [],
      usageAccess: Effect.sync(() => allowed),
      config,
    });
    expect((yield* instance.snapshot.getSnapshot).models).toHaveLength(1);
    expect((yield* instance.snapshot.getSnapshot).usageLimits).toMatchObject({
      windows: [],
      needsUsageAccess: true,
    });
    allowed = true;
    expect((yield* instance.snapshot.refresh).usageLimits?.windows[0]?.usedPercent).toBe(42);
    yield* instance.snapshot.applyUsageLimits({
      complete: true,
      checkedAt: "2099-01-01T00:00:00.000Z",
      windows: [],
      authLabel: "Private account label",
    });
    expect((yield* instance.snapshot.getSnapshot).auth.label).toBe("Private account label");
    yield* instance.snapshot.applyUsageLimits({
      complete: true,
      checkedAt: "2030-01-02T00:00:00.000Z",
      windows: [],
    });
    expect((yield* instance.snapshot.getSnapshot).auth.label).toBe("Private account label");
    allowed = false;
    yield* instance.snapshot.applyUsageLimits({
      complete: true,
      checkedAt: "2000-01-01T00:00:00.000Z",
      windows: [{ id: "private", label: "Private weekly", kind: "weekly", usedPercent: 42 }],
      authLabel: "Private account label",
    });
    expect((yield* instance.snapshot.getSnapshot).auth.label).toBeUndefined();
    expect((yield* instance.snapshot.getSnapshot).usageLimits).toMatchObject({
      windows: [],
      needsUsageAccess: true,
    });
    expect((yield* instance.snapshot.refresh).usageLimits).toMatchObject({
      windows: [],
      needsUsageAccess: true,
    });
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("offers orchestration settings only on the Orchestrator picker entry", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    state.orchestratorModes = ["efficient", "fast"];
    state.orchestratorModel = model.id;
    const instance = yield* QuotientDriver.create({
      instanceId: ProviderInstanceId.make("quotient-orchestration"),
      displayName: undefined,
      enabled: true,
      environment: [],
      config,
    });
    const { models } = yield* instance.snapshot.getSnapshot;
    expect(models[0]).toMatchObject({
      name: "Orchestrator",
      isDefault: true,
      supportsTextGeneration: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "orchestrator-mode",
            currentValue: "efficient",
            options: [{ id: "efficient", isDefault: true }, { id: "fast" }],
          },
        ],
      },
    });
    expect(models).toHaveLength(1);
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      slashCommands: [{ name: "compact" }],
      orchestratorModel: model.id,
      textGenerationModels: [{ slug: model.id }, { slug: "another-model" }],
    });
    expect(
      Exit.isFailure(yield* Effect.exit(instance.setOrchestratorModel!("quotient-orchestrator"))),
    ).toBe(true);
    yield* instance.setOrchestratorModel!("another-model");
    expect(state.orchestratorModel).toBe("another-model");
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      orchestratorModel: "another-model",
    });
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("sets and clears a backup orchestrator only on a core that has one", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    state.orchestratorModel = model.id;
    const create = (name: string) =>
      QuotientDriver.create({
        instanceId: ProviderInstanceId.make(name),
        displayName: undefined,
        enabled: true,
        environment: [],
        config,
      });
    const older = yield* create("quotient-older-core");
    expect((yield* older.snapshot.getSnapshot).backupOrchestratorModel).toBeUndefined();
    expect(
      Exit.isFailure(yield* Effect.exit(older.setOrchestratorModel!("another-model", true))),
    ).toBe(true);
    state.backupModel = null;
    const instance = yield* create("quotient-backup");
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      backupOrchestratorModel: null,
      backupOrchestratorSharesAccount: false,
    });
    expect(Exit.isFailure(yield* Effect.exit(instance.setOrchestratorModel!(null)))).toBe(true);
    yield* instance.setOrchestratorModel!("another-model", true);
    expect(state.orchestratorModel).toBe(model.id);
    expect(yield* instance.snapshot.getSnapshot).toMatchObject({
      orchestratorModel: model.id,
      backupOrchestratorModel: "another-model",
      backupOrchestratorSharesAccount: true,
    });
    yield* instance.setOrchestratorModel!(null, true);
    expect((yield* instance.snapshot.getSnapshot).backupOrchestratorModel).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("reads the dashboard in the selected time zone and honors revoked usage access", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    let allowed = true;
    const instance = yield* QuotientDriver.create({
      instanceId: ProviderInstanceId.make("quotient-usage-dashboard"),
      displayName: undefined,
      enabled: true,
      environment: [],
      config,
      usageAccess: Effect.sync(() => allowed),
    });
    const window = {
      sinceDay: UsageDay.make("2026-03-08"),
      untilDay: UsageDay.make("2026-03-08"),
      timeZone: "America/Los_Angeles",
    };
    const report = yield* instance.readQuotientUsageDashboard!(window);
    expect(report.period).toEqual({
      from: Date.parse("2026-03-08T08:00:00Z"),
      to: Date.parse("2026-03-09T07:00:00Z"),
    });
    allowed = false;
    const before = state.requests;
    expect(Exit.isFailure(yield* Effect.exit(instance.readQuotientUsageDashboard!(window)))).toBe(
      true,
    );
    expect(state.requests).toBe(before);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("reads usage by workspace, clips it to the history kept and accepts an older core", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    let allowed = true;
    const instance = yield* QuotientDriver.create({
      instanceId: ProviderInstanceId.make("quotient-project-usage"),
      displayName: undefined,
      enabled: true,
      environment: [],
      config,
      usageAccess: Effect.sync(() => allowed),
    });
    const window = {
      sinceDay: UsageDay.make("2026-03-08"),
      untilDay: UsageDay.make("2026-03-08"),
      timeZone: "America/Los_Angeles",
    };
    const from = Date.parse("2026-03-08T08:00:00Z");
    const to = Date.parse("2026-03-09T07:00:00Z");
    expect(yield* instance.readQuotientWorkspaceUsage!(window, 0)).toBeNull();
    expect(state.projectUsageQuery).toBe(`?from=${from}&to=${to}`);
    state.projectUsage = { source: "empty", rows: [] };
    expect(yield* instance.readQuotientWorkspaceUsage!(window, from + 1000)).toEqual(
      state.projectUsage,
    );
    expect(state.projectUsageQuery).toBe(`?from=${from + 1000}&to=${to}`);
    allowed = false;
    const before = state.requests;
    expect(
      Exit.isFailure(yield* Effect.exit(instance.readQuotientWorkspaceUsage!(window, 0))),
    ).toBe(true);
    expect(state.requests).toBe(before);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

const linkedEnvironments = {
  enabled: true,
  name: "Desk",
  relay: null,
  address: "abc",
  relays: [],
  invitation: null,
  environments: [],
  tasks: [],
};

const linkingInstance = Effect.fn("QuotientTest.linkingInstance")(function* () {
  const { config, state } = yield* core();
  const instance = yield* QuotientDriver.create({
    instanceId: ProviderInstanceId.make("quotient-linked-environments"),
    displayName: undefined,
    enabled: true,
    environment: [],
    config,
  });
  return { instance, state };
});

it.effect("reads and changes linked environments, passing on the core's refusals", () =>
  Effect.gen(function* () {
    const { instance, state } = yield* linkingInstance();
    const missing = yield* Effect.flip(instance.readQuotientEnvironments!());
    expect(missing.detail).toBe("Update the Quotient server to link environments.");

    const methods: Array<string | undefined> = [];
    state.environments = (method, response) => {
      methods.push(method);
      response.end(JSON.stringify(linkedEnvironments));
    };
    expect(yield* instance.readQuotientEnvironments!()).toEqual(linkedEnvironments);
    const change = { action: "allow_work", address: "def", allowed: true } as const;
    expect(yield* instance.updateQuotientEnvironments!(change)).toEqual(linkedEnvironments);
    expect(methods).toEqual(["GET", "POST"]);
    expect(state.environmentChanges).toEqual([change]);

    state.environments = (_method, response) => {
      response.writeHead(409);
      response.end(JSON.stringify({ error: "This link has expired." }));
    };
    const refused = yield* Effect.flip(
      instance.updateQuotientEnvironments!({ action: "accept", link: "quotient-link:x" }),
    );
    expect(refused.detail).toBe("This link has expired.");

    state.environments = (_method, response) => {
      response.writeHead(404);
      response.end(JSON.stringify({ error: "Unknown environment" }));
    };
    const unknown = yield* Effect.flip(
      instance.updateQuotientEnvironments!({ action: "forget", address: "def" }),
    );
    expect(unknown.detail).toBe("Unknown environment");
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("relays a chat's usage, and nothing when the core has none", () =>
  Effect.gen(function* () {
    const { instance, state } = yield* linkingInstance();
    const chat = "4d5e3275-0000-4000-8000-000000000001";
    expect(yield* instance.readQuotientChatUsage!(chat)).toBeNull();
    const usage = {
      totals: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        total: 3,
        estimatedTokens: 0,
      },
      byModel: [],
      quota: [],
      contextTokens: null,
      expensive: false,
    };
    state.chatUsage = usage;
    expect(yield* instance.readQuotientChatUsage!(chat)).toEqual(usage);
    const requests = state.requests;
    expect(yield* instance.readQuotientChatUsage!("../settings")).toBeNull();
    expect(state.requests).toBe(requests);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("waits longer for pairing than for other environment changes", () =>
  Effect.gen(function* () {
    const { instance, state } = yield* linkingInstance();
    let received = Promise.withResolvers<NodeHttp.ServerResponse>();
    state.environments = (_method, response) => received.resolve(response);

    const pairing = yield* Effect.forkChild(
      instance.updateQuotientEnvironments!({ action: "accept", link: "quotient-link:x" }),
    );
    const held = yield* Effect.promise(() => received.promise);
    yield* TestClock.adjust("35 seconds");
    held.end(JSON.stringify(linkedEnvironments));
    expect(yield* Fiber.join(pairing)).toEqual(linkedEnvironments);

    received = Promise.withResolvers<NodeHttp.ServerResponse>();
    const reconnecting = yield* Effect.forkChild(
      Effect.flip(instance.updateQuotientEnvironments!({ action: "reconnect" })),
    );
    const unanswered = yield* Effect.promise(() => received.promise);
    yield* TestClock.adjust("20 seconds");
    expect((yield* Fiber.join(reconnecting)).detail).toBe(
      "Quotient could not change the linked environments.",
    );
    unanswered.end();
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("reads recorded usage once per core and reports an unreachable core as failed", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    const reader = QuotientDriver.usage;
    if (reader?.kind !== "scan") throw new Error("Expected a usage scan");
    const instance = (id: string) => ({
      instanceId: ProviderInstanceId.make(id),
      config,
      environment: {},
      configured: true,
    });
    const scan = reader.scan({
      instances: [instance("one"), instance("two")],
      settings: DEFAULT_SERVER_SETTINGS,
      windowStartMs: 0,
      retentionCutoffMs: 0,
      awaitRefresh: false,
    });
    const scans = yield* scan;
    expect(scans.map(({ provider, status }) => [provider, status])).toEqual([
      ["claude", "ok"],
      ["qoder", "ok"],
    ]);
    expect(scans[0]?.volumeId).toBe("core-database");
    expect(scans[0]?.files?.[0]?.records[0]).toMatchObject({
      timestampMs: 1_000,
      sessionId: "chat",
      totals: {
        uncachedInputTokens: 5,
        cachedInputTokens: 900_000,
        cacheCreationTokens: 3,
        outputTokens: 7,
      },
    });
    state.fail = true;
    expect((yield* scan).every((source) => source.status === "failed")).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect(
  "routes auxiliary writing through the core and rejects failed turns and malformed output",
  () =>
    Effect.gen(function* () {
      const { config, state } = yield* core();
      const instanceId = ProviderInstanceId.make("quotient-writing");
      const instance = yield* QuotientDriver.create({
        instanceId,
        displayName: undefined,
        enabled: true,
        environment: [],
        config,
      });
      const input = {
        cwd: NodePath.dirname(config.connectionFile),
        message: "User-requested title",
        modelSelection: { instanceId, model: model.id },
      };
      expect(state.requests).toBe(1);
      expect(yield* instance.textGeneration.generateThreadTitle(input)).toEqual({
        title: "Fixture title",
      });
      expect(state.requests).toBe(2);
      expect(state.generationBody).toMatchObject({
        workspace: input.cwd,
        model: model.id,
        operation: "title",
      });
      state.generationStatus = "budget_exhausted";
      expect(
        Exit.isFailure(yield* Effect.exit(instance.textGeneration.generateThreadTitle(input))),
      ).toBe(true);
      state.generationStatus = "ok";
      state.generationText = "malformed output";
      expect(
        Exit.isFailure(yield* Effect.exit(instance.textGeneration.generateThreadTitle(input))),
      ).toBe(true);
      const requests = state.requests;
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            instance.textGeneration.generateThreadTitle({
              ...input,
              attachments: [
                {
                  type: "image",
                  id: "fixture",
                  name: "image",
                  mimeType: "image/png",
                  sizeBytes: 1,
                },
              ],
            }),
          ),
        ),
      ).toBe(true);
      expect(state.requests).toBe(requests);
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            instance.textGeneration.generateThreadTitle({
              ...input,
              modelSelection: {
                ...input.modelSelection,
                options: [{ id: "unsupported", value: true }],
              },
            }),
          ),
        ),
      ).toBe(true);
      expect(state.requests).toBe(requests);
      state.generationText = '{"title":"title"}';
      expect(
        Exit.isFailure(yield* Effect.exit(instance.textGeneration.generateThreadTitle(input))),
      ).toBe(true);
      state.fail = true;
      const failure = yield* Effect.flip(instance.textGeneration.generateThreadTitle(input));
      const encoded = JSON.stringify(encodeFailure(failure));
      expect(encoded).toContain("503");
      expect(encoded).not.toContain(token);
      expect(encoded).not.toContain("Authorization");
      state.fail = false;
      state.generationText = '{"transcription":"Clean text"}';
      expect(
        yield* instance.textGeneration.generateTranscriptionPostProcessing({
          cwd: "/outside-any-configured-workspace",
          prompt: "Clean this transcript",
          modelSelection: input.modelSelection,
        }),
      ).toEqual({ transcription: "Clean text" });
      expect(state.generationBody).toMatchObject({ operation: "transcription" });
      expect(state.generationBody).not.toHaveProperty("workspace");
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("normalizes writing output through retained git and title conventions", () =>
  Effect.gen(function* () {
    const { config, state } = yield* core();
    const instanceId = ProviderInstanceId.make("quotient-writing-conventions");
    const instance = yield* QuotientDriver.create({
      instanceId,
      displayName: undefined,
      enabled: true,
      environment: [],
      config,
    });
    const selection = {
      cwd: NodePath.dirname(config.connectionFile),
      modelSelection: { instanceId, model: model.id },
    };
    state.generationText =
      '{"subject":"  Fix retry.\\nExtra line","body":"  Details  ","branch":"  Retry Login!  "}';
    expect(
      yield* instance.textGeneration.generateCommitMessage({
        ...selection,
        branch: null,
        stagedSummary: "One change",
        stagedPatch: "Fixture patch",
        includeBranch: true,
      }),
    ).toEqual({ subject: "Fix retry", body: "Details", branch: "feature/retry-login" });
    expect(state.generationBody).toMatchObject({ operation: "commit", model: model.id });
    state.generationText = '{"title":"  Improve login\\nExtra line","body":"  PR details  "}';
    expect(
      yield* instance.textGeneration.generatePrContent({
        ...selection,
        baseBranch: "main",
        headBranch: "feature/retry-login",
        commitSummary: "One commit",
        diffSummary: "One change",
        diffPatch: "Fixture patch",
      }),
    ).toEqual({ title: "Improve login", body: "PR details" });
    expect(state.generationBody).toMatchObject({ operation: "pr", model: model.id });
    state.generationText = '{"branch":"  Retry Login!  "}';
    expect(
      yield* instance.textGeneration.generateBranchName({
        ...selection,
        message: "Retry login",
        naming: { mode: "static", prefix: "fix", instructions: "" },
      }),
    ).toEqual({ branch: "fix/retry-login" });
    expect(state.generationBody).toMatchObject({ operation: "branch", model: model.id });
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it("attributes observed quota windows to configured account models, shows refilled windows and hides unknown percentages", () => {
  const limits = quotientUsageLimits(
    {
      defaultModel: model.id,
      models: [model, { ...model, id: "other-account", account: "other" }],
      quotas: [
        quota,
        { ...quota, window: "five_hour" },
        { ...quota, window: "seven_day_opus" },
        { ...quota, window: "unknown", percent: null, limited: true },
        { ...quota, window: "unknown", percent: null, source: "expired" },
        { ...quota, window: "session", percent: null, resetsAt: 1, source: "expired" },
      ],
    },
    "2026-01-01T00:00:00.000Z",
  );
  expect(limits?.windows).toEqual([
    {
      id: "fixture/primary/weekly",
      kind: "weekly",
      label: "Weekly limit · primary",
      usedPercent: 42,
      modelIds: ["fixture-model"],
    },
    {
      id: "fixture/primary/five_hour",
      kind: "session",
      label: "5-hour limit · primary",
      usedPercent: 42,
      modelIds: ["fixture-model"],
    },
    {
      id: "fixture/primary/seven_day_opus",
      kind: "weekly",
      label: "Weekly Opus limit · primary",
      usedPercent: 42,
      modelIds: ["fixture-model"],
    },
    {
      id: "fixture/primary/session",
      kind: "session",
      label: "Session limit · primary",
      usedPercent: 0,
      modelIds: ["fixture-model"],
    },
  ]);
});

it("labels the limits of an entry's own login without its account", () => {
  const labels = (account: string | null) =>
    quotientUsageLimits(
      {
        defaultModel: model.id,
        models: [model],
        quotas: [quota],
        emails: { "fixture/primary": "one@example.com" },
        instance: { account, models: [model.id] },
      },
      "2026-01-01T00:00:00.000Z",
    )?.windows.map((window) => window.label);
  expect(labels("primary")).toEqual(["Weekly limit"]);
  expect(labels(null)).toEqual(["Weekly limit · one@example.com"]);
});

it("reads a worker card and leaves ordinary tools alone", () => {
  const card = {
    title: "Port the arenas",
    model: "Sonnet 5.6",
    status: "running",
    progress: "412k tokens · 23 steps · Run npm test",
  };
  expect(
    extractQuotientWorker({
      toolCallId: "worker-1",
      data: { meta: { "quotient/worker": { ...card, prompt: "Port them" } } },
    }),
  ).toEqual({
    ...card,
    nativeTaskId: "worker-1",
    childSessionId: "worker-1",
    prompt: "Port them",
    result: null,
  });
  expect(extractQuotientWorker({ toolCallId: "tool-1", data: { meta: {} } })).toBeUndefined();
  expect(extractQuotientWorker({ toolCallId: "tool-2", data: {} })).toBeUndefined();
});

const workChanges = {
  id: "changes-1",
  decision: "proposed",
  files: [{ path: "a.txt", kind: "modified", additions: 1, deletions: 1 }],
  filesTotal: 1,
  patch: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n",
} as const;

it("reads a worker's diff and ignores broken ones", () => {
  const read = (value: unknown) =>
    extractQuotientWorkChanges({
      toolCallId: "tool",
      data: { meta: { "quotient/changes": value } },
    });
  expect(read(workChanges)).toEqual(workChanges);
  expect(read({ ...workChanges, patchOmitted: true })).toEqual(workChanges);
  for (const broken of [
    null,
    "diff",
    { ...workChanges, decision: "merged" },
    { ...workChanges, files: "a.txt" },
    { ...workChanges, filesTotal: -1 },
  ]) {
    expect(read(broken)).toBeUndefined();
  }
  expect(extractQuotientWorkChanges({ toolCallId: "tool", data: {} })).toBeUndefined();
  const { patch: _, ...rest } = workChanges;
  expect(read({ ...workChanges, patch: "x".repeat(256 * 1024 + 1) })).toEqual({
    ...rest,
    truncated: true,
  });
});

it.effect("keeps a worker's diff on reloadable tool rows that edit no files", () =>
  Effect.gen(function* () {
    const driver = fixtureDriver(
      Effect.fnUntraced(function* (_, __, controller) {
        const call = (toolCallId: string, changes: unknown) =>
          ({
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Changes",
            kind: "edit",
            status: "completed",
            content: [{ type: "diff", path: "a.txt", oldText: "a", newText: "b" }],
            _meta: { "quotient/changes": changes as never },
          }) as const;
        yield* controller.emitSessionUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "worker",
          title: "Check tests",
          kind: "other",
          status: "in_progress",
          _meta: {
            "quotient/worker": {
              title: "Check tests",
              model: "fixture-model",
              progress: "Checking",
              status: "running",
              prompt: "Run tests",
            },
          },
        });
        yield* controller.emitSessionUpdate(call("proposed", workChanges), "worker");
        yield* controller.emitSessionUpdate(
          call("accepted", { ...workChanges, decision: "accepted" }),
        );
        yield* controller.emitSessionUpdate(call("broken", { decision: "accepted" }));
        return { stopReason: "end_turn" as const };
      }),
    );
    const { adapter } = yield* driver.basicTurn({ cwd: process.cwd(), model: driver.defaultModel });
    const harness = yield* AdapterHarness.open(adapter, { model: driver.defaultModel });
    const thread = yield* harness.ensureThread();
    const { turn } = yield* thread.turn("Delegate");
    const items = harness.eventsOf("turn_item.updated").map((event) => event.turnItem);
    const latest = [...new Map(items.map((item) => [item.id, item])).values()];
    const diffs = latest.flatMap((item) =>
      item.type === "dynamic_tool" && item.workChanges ? [item] : [],
    );
    expect(
      diffs.map((item) => [item.workChanges?.decision, item.threadId === turn.threadId]),
    ).toEqual([
      ["proposed", false],
      ["accepted", true],
    ]);
    // Without valid metadata the row is what it always was.
    expect(latest.filter((item) => item.type === "file_change")).toHaveLength(1);
    const stored = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
    const reload = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
    expect(diffs.map((row) => reload(stored(row)))).toEqual(diffs);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it("reads which thread a resumed worker goes on in", () => {
  const continues = (resume?: object) =>
    extractQuotientWorker({
      toolCallId: "worker:resumed-1",
      data: {
        meta: {
          "quotient/worker": {
            title: "Port · resumed",
            model: "Fixture",
            status: "running",
            progress: "0 steps",
            ...(resume ? { resume } : {}),
          },
        },
      },
    })?.continues;
  expect(continues()).toBeUndefined();
  expect(continues({ card: "worker", reason: "restart", instruction: "Skip b" })).toEqual({
    nativeTaskId: "worker",
    notice: "Interrupted by a restart, resumed",
    instruction: "Skip b",
  });
  expect(continues({ card: "worker", reason: "quota" })?.notice).toBe(
    "Interrupted by a usage limit, resumed",
  );
  // A reason of a newer core.
  expect(continues({ card: "worker", reason: "moved" })?.notice).toBe("Interrupted, resumed");
});

const fixtureDriver = (
  onPrompt?: FakeAcpRuntimeOptions["onPrompt"],
  onRequest?: FakeAcpRuntimeOptions["onRequest"],
) =>
  makeAcpContractDriver({
    driver: ProviderDriverKind.make("quotient"),
    defaultModel: "fixture-model",
    runtimeDefaults: {
      ...(onPrompt ? { onPrompt } : {}),
      ...(onRequest ? { onRequest } : {}),
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "fixture-model",
          options: [{ value: "fixture-model", name: "Fixture" }],
        },
        {
          id: "runtime-mode",
          name: "Permissions",
          category: "mode",
          type: "select",
          currentValue: "supervised",
          options: [
            { value: "supervised", name: "Supervised" },
            { value: "auto-edits", name: "Auto-edits" },
            { value: "full-access", name: "Full access" },
          ],
        },
      ],
    },
    makeAdapter: Effect.fn("QuotientTest.makeAdapter")(function* ({ attach }) {
      const selfInvocation = yield* resolveSelfInvocation();
      return yield* makeAcpAdapter({
        instanceId: ProviderInstanceId.make("quotient-contract"),
        selfInvocation,
        clientTerminals: { shellCommands: false },
        flavor: {
          ...makeQuotientFlavor(),
          makeRuntime: (input) => Effect.succeed(attach(quotientRuntimeInput(input))),
        },
      });
    }),
  });

AdapterContract.suite("QuotientAdapter", fixtureDriver());

it.effect("shows whose login an added entry has, only its models, and signs it out", () =>
  Effect.gen(function* () {
    const { state, config } = yield* core();
    const launcherEnv = {
      T3CODE_HOME: NodePath.dirname(config.connectionFile),
      QUOTIENT_BRIDGE_NODE_PATH: config.nodePath,
      QUOTIENT_BRIDGE_CLI_PATH: config.cliPath,
    };
    const driver = QuotientNativeDrivers.find(
      (candidate) => candidate.driverKind === "quotientQoder",
    )!;
    state.nativeLogin = { account: "second", email: "two@example.com" };
    const at = Date.parse("2026-12-25T10:00:00.000Z");
    state.signedInAt = { qoder: at + 5_000, "qoder/second": at };
    const instance = yield* driver
      .create({
        instanceId: ProviderInstanceId.make("qoder-two"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: driver.defaultConfig(),
      })
      .pipe(Effect.provideService(HostProcess.Environment, launcherEnv));
    const snapshot = yield* instance.snapshot.getSnapshot;
    expect(state.nativeAuthInstance).toBe("qoder-two");
    expect(snapshot).toMatchObject({
      auth: { status: "authenticated", email: "two@example.com", canLogout: true },
      // The other account's sign-in says nothing about this one.
      signedInAt: "2026-12-25T10:00:00.000Z",
    });
    expect(snapshot.models.map((entry) => entry.slug)).toEqual(["second-model"]);

    yield* instance.auth!.logout(Effect.void);
    expect(state.nativeAuthAction).toBe("status");
    const after = yield* instance.snapshot.getSnapshot;
    expect(after.auth).toEqual({ status: "unauthenticated", canLogout: false });

    // The core's own login also runs the Orchestrator, so the app does not sign it out.
    state.nativeLogin = { account: null, email: "one@example.com" };
    expect((yield* instance.snapshot.refresh).auth).toMatchObject({
      email: "one@example.com",
      canLogout: false,
    });
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("resumes a stopped turn without a message from the user", () =>
  Effect.gen(function* () {
    const prompts: Array<unknown> = [];
    const driver = fixtureDriver((prompt) =>
      Effect.sync(() => {
        prompts.push(prompt);
        return { stopReason: "end_turn" as const };
      }),
    );
    const { adapter } = yield* driver.basicTurn({ cwd: process.cwd(), model: driver.defaultModel });
    const harness = yield* AdapterHarness.open(adapter, { model: driver.defaultModel });
    const thread = yield* harness.ensureThread();
    const { turn } = yield* thread.turn("First request");
    const { message, ...input } = turn.input;
    prompts.length = 0;
    yield* harness.session.resumeTurn!({
      ...input,
      messageId: message.messageId,
      attemptId: RunAttemptId.make("attempt:resumed"),
      runId: RunId.make("run:resumed"),
      runOrdinal: input.runOrdinal + 1,
      providerTurnOrdinal: input.providerTurnOrdinal + 1,
    });
    yield* harness.awaitEventOf(
      "turn.terminal",
      (event) => event.runOrdinal === input.runOrdinal + 1,
    );
    // The core continues from its checkpoint when the prompt carries this mark.
    expect(prompts).toMatchObject([{ _meta: { "quotient/resumeRun": true } }]);
    expect(JSON.stringify(prompts)).toContain("Continue where you left off.");
    expect(JSON.stringify(prompts)).not.toContain("First request");
    expect(harness.session.providerSession.capabilities.turns.supportsNativeResume).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("compacts an Orchestrator thread through the core without sending a prompt", () =>
  Effect.gen(function* () {
    const prompts: Array<unknown> = [];
    const requests: Array<string> = [];
    let refusal: string | undefined;
    const driver = fixtureDriver(
      (prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return { stopReason: "end_turn" as const };
        }),
      (method) => {
        requests.push(method);
        return refusal === undefined
          ? Effect.succeed({})
          : Effect.fail(
              new AcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: refusal,
                data: { quotient: { status: "failed" } },
              }),
            );
      },
    );
    const { adapter } = yield* driver.basicTurn({ cwd: process.cwd(), model: driver.defaultModel });
    const harness = yield* AdapterHarness.open(adapter, { model: driver.defaultModel });
    const thread = yield* harness.ensureThread();
    yield* thread.turn("First request");
    prompts.length = 0;

    const compaction = yield* thread.compact();
    const done = yield* harness.awaitEventOf(
      "turn.terminal",
      (event) => event.runOrdinal === compaction.input.runOrdinal,
    );
    expect(done.status).toBe("completed");
    const item = yield* harness.awaitEventOf(
      "turn_item.updated",
      (event) => event.turnItem.type === "compaction",
    );
    expect(item.turnItem.status).toBe("completed");

    refusal = "Nothing to compact: nothing was added since the last compaction.";
    const refused = yield* thread.compact();
    const failed = yield* harness.awaitEventOf(
      "turn.terminal",
      (event) => event.runOrdinal === refused.input.runOrdinal,
    );
    expect(failed).toMatchObject({ status: "failed", failure: { message: refusal } });
    expect(requests).toEqual(["_quotient/compact", "_quotient/compact"]);
    expect(prompts).toEqual([]);
    expect(makeQuotientFlavor(ProviderDriverKind.make("quotientClaude")).compactSession).toBe(
      undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("projects live worker updates and reloadable milestones into one child thread", () =>
  Effect.gen(function* () {
    const driver = fixtureDriver(
      Effect.fnUntraced(function* (_, __, controller) {
        const input = controller.attachedInput();
        expect(input.clientCapabilities).toEqual({ _meta: { "quotient/workerSessions": true } });
        expect(input.mcpServers).toEqual([]);
        expect(input.acpMcpServers).toEqual([]);
        expect(input.httpMcpServers).toEqual([]);
        for (const [sequence, action, tokens] of [
          [0, "started", null],
          [0, "started", 12],
          [1, "question", 20],
          [2, "question", 25],
          [3, "failed", 31],
        ] as const) {
          const failed = action === "failed";
          yield* controller.emitSessionUpdate({
            sessionUpdate: tokens === null ? "tool_call" : "tool_call_update",
            toolCallId: "worker",
            title: "Check tests",
            kind: "other",
            status: failed ? "failed" : "in_progress",
            _meta: {
              "quotient/worker": {
                title: "Check tests",
                model: "fixture-model",
                progress: "Checking",
                status: failed ? "failed" : "running",
                prompt: "Run tests",
                moment: {
                  sequence,
                  action,
                  tokens,
                  model: "fixture-model",
                  ...(sequence === 1 ? { instruction: "Which tests?" } : {}),
                  ...(sequence === 2 ? { report: "Half done" } : {}),
                },
                ...(failed ? { result: "Failed checks" } : {}),
              },
            },
          });
          if (tokens === 12) {
            yield* controller.emitSessionUpdate(
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Child only" },
              },
              "worker",
            );
            yield* controller.emitSessionUpdate(
              {
                sessionUpdate: "tool_call",
                toolCallId: "check",
                title: "Inspect file",
                kind: "read",
                status: "completed",
              },
              "worker",
            );
          }
        }
        yield* controller.emitText("Parent only");
        return { stopReason: "end_turn" as const };
      }),
    );
    const { adapter } = yield* driver.basicTurn({ cwd: process.cwd(), model: driver.defaultModel });
    const harness = yield* AdapterHarness.open(adapter, { model: driver.defaultModel });
    const thread = yield* harness.ensureThread();
    const { turn } = yield* thread.turn("Delegate");
    const items = harness.eventsOf("turn_item.updated").map((event) => event.turnItem);
    const latest = [...new Map(items.map((item) => [item.id, item])).values()];
    const rows = latest.flatMap((item) => (item.type === "subagent" ? [item] : []));
    expect(rows.map((item) => item.workerMoment?.tokens)).toEqual([12, 20, 25, 31]);
    expect(rows.map((item) => item.workerMoment?.report)).toEqual([
      undefined,
      undefined,
      "Half done",
      undefined,
    ]);
    expect(new Set(rows.map((item) => item.childThreadId)).size).toBe(1);
    expect(rows.map((item) => item.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "failed",
    ]);
    const stored = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
    const reload = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
    expect(rows.map((row) => reload(stored(row)))).toEqual(rows);
    const child = JSON.stringify(latest.filter((item) => item.threadId === rows[0]?.childThreadId));
    for (const text of [
      "Run tests",
      "Child only",
      "Which tests?",
      "Failed checks",
      "worker:tool:check",
    ]) {
      expect(child).toContain(text);
    }
    expect(harness.assistantText(turn)).toBe("Parent only");
    expect(
      latest.filter((item) => item.threadId === turn.threadId).map((item) => item.type),
    ).toEqual(["subagent", "subagent", "subagent", "subagent", "assistant_message"]);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it.effect("keeps a command's description on orchestrator and worker rows", () =>
  Effect.gen(function* () {
    const driver = fixtureDriver(
      Effect.fnUntraced(function* (_, __, controller) {
        // What the core sends for its exec tool.
        const exec = (toolCallId: string, description: string) =>
          ({
            sessionUpdate: "tool_call",
            toolCallId,
            title: description,
            kind: "execute",
            status: "completed",
            rawInput: { command: "git status", description },
          }) as const;
        yield* controller.emitSessionUpdate(exec("own", "Look around"));
        yield* controller.emitSessionUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "worker",
          title: "Check tests",
          kind: "other",
          status: "in_progress",
          _meta: {
            "quotient/worker": {
              title: "Check tests",
              model: "fixture-model",
              progress: "Checking",
              status: "running",
              prompt: "Run tests",
            },
          },
        });
        yield* controller.emitSessionUpdate(exec("child", "Run the checks"), "worker");
        return { stopReason: "end_turn" as const };
      }),
    );
    const { adapter } = yield* driver.basicTurn({ cwd: process.cwd(), model: driver.defaultModel });
    const harness = yield* AdapterHarness.open(adapter, { model: driver.defaultModel });
    const thread = yield* harness.ensureThread();
    yield* thread.turn("Delegate");
    const items = harness.eventsOf("turn_item.updated").map((event) => event.turnItem);
    const latest = [...new Map(items.map((item) => [item.id, item])).values()];
    expect(
      latest.flatMap((item) =>
        item.type === "command_execution" ? [[item.input, item.description]] : [],
      ),
    ).toEqual([
      ["git status", "Look around"],
      ["git status", "Run the checks"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);

it("offers the core only the history excerpt of a prompt's inline context", () => {
  const excerpt = "Context handoff (full_thread_summary):\nearlier";
  const scheduled =
    "The preceding assistant response in this thread came from a separate scheduled run.";
  expect(handoffExcerpt(`${excerpt}\n\nUser message:\n`)).toBe(excerpt);
  expect(handoffExcerpt(`${excerpt}\n\n${scheduled}\n\nUser message:\n`)).toBe(excerpt);
  expect(handoffExcerpt("Side chat notes\n\nUser message:\n")).toBeUndefined();
  expect(handoffExcerpt("")).toBeUndefined();
});
