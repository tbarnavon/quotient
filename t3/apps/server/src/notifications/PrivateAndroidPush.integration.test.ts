import { createDecipheriv } from "node:crypto";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import {
  makePersistenceLayers,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PrivateAndroidPush from "./PrivateAndroidPush.ts";
import { answerKeyId, answerSignature } from "./PushAnswerSignature.ts";
import { encryptRelayAlert } from "./PrivatePushRelay.ts";

const answerKey = "A".repeat(43);
const signedAnswer = {
  keyId: answerKeyId(answerKey),
  signature: answerSignature(answerKey, "{}"),
  body: "{}",
};
const persistence = makePersistenceLayers();
const environmentId = EnvironmentId.make("push-environment");
const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});
const dependencies = Layer.mergeAll(
  persistence.layerAll,
  identity,
  ServerSettings.layerTest({ autoResumeLimitedThreads: false }),
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  OrchestrationEventStore.layer.pipe(Layer.provide(persistence.layerDatabase)),
  SessionStore.layer.pipe(
    Layer.provide(persistence.layerDatabase),
    Layer.provide(identity),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "quotient-push-test-" })),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "uses real pairing sessions and SQLite to retry alerts, preserve resets across restart, and stop on revocation",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-01-01T10:00:00Z"));
      const sessions = yield* SessionStore.SessionStore;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "quotient-fake-fcm-" });
      const credentials = path.join(directory, "firebase.json");
      yield* fs.writeFileString(
        credentials,
        '{"project_id":"quotient-fixture","client_email":"fixture@example.invalid","private_key":"fixture"}',
      );
      const client = yield* sessions.issue({
        scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
      });
      const delivered: {
        token: string;
        data: { kind: string; eventId: string; requestId?: string };
      }[] = [];
      const polled = yield* Deferred.make<void>();
      let responseStatus = 503;
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(request.url).toBe(
            "https://fcm.googleapis.com/v1/projects/quotient-fixture/messages:send",
          );
          expect(request.headers.authorization).toBe("Bearer fixture-access-token");
          if (request.body._tag !== "Uint8Array") throw new Error("Missing Firebase message body");
          const message = JSON.parse(new TextDecoder().decode(request.body.body)).message;
          delivered.push(message);
          if (message.data.eventId === "run:started-by-poller")
            yield* Deferred.succeed(polled, undefined);
          const response =
            responseStatus === 404 ? { error: { details: [{ errorCode: "UNREGISTERED" }] } } : {};
          return HttpClientResponse.fromWeb(
            request,
            Response.json(response, { status: responseStatus }),
          );
        }),
      );
      const firebase = Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(PrivateAndroidPush.FirebaseAccessToken, () =>
          Effect.succeed("fixture-access-token"),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ QUOTIENT_FCM_CREDENTIALS_FILE: credentials }),
        ),
      );
      const pushLayer = PrivateAndroidPush.layerService.pipe(Layer.provide(firebase));
      const approvalThread = ThreadId.make("push-approval-thread");
      const requestId = RuntimeRequestId.make("pending-approval");
      const now = yield* DateTime.now;
      const runtimeRequest: OrchestrationV2DomainEvent = {
        type: "runtime-request.updated",
        id: EventId.make("push-approval-event"),
        threadId: approvalThread,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId: NodeId.make("permission-node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("provider"),
          },
          createdAt: now,
          resolvedAt: null,
          feedback: "sensitive operation content",
        },
      };

      yield* Effect.gen(function* () {
        const push = Context.get(
          yield* Layer.build(pushLayer),
          PrivateAndroidPush.PrivateAndroidPush,
        );
        expect(
          yield* push.registration(client.sessionId, { action: "refresh", token: "device-token" }),
        ).toEqual({ available: true, enabled: false });
        expect(
          yield* push.registration(client.sessionId, { action: "enable", token: "device-token" }),
        ).toEqual({ available: true, enabled: true });
        const dualConfig = Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.succeed(PrivateAndroidPush.FirebaseAccessToken, () =>
            Effect.succeed("fixture-access-token"),
          ),
          ConfigProvider.layer(ConfigProvider.fromUnknown({
            QUOTIENT_FCM_CREDENTIALS_FILE: credentials,
            QUOTIENT_PUSH_RELAY_URL: "https://relay.example",
          })),
        );
        const dual = Context.get(
          yield* Layer.build(PrivateAndroidPush.layerService.pipe(Layer.provide(dualConfig))),
          PrivateAndroidPush.PrivateAndroidPush,
        );
        const senderId = "e764837b-5ddd-4db4-bd52-a55afacf4a18";
        expect((yield* dual.registration(client.sessionId, {
          action: "enableRelay",
          senderId,
          senderKey: "qrs_" + "A".repeat(43),
          alertKey: "A".repeat(43),
        })).enabled).toBe(true);
        yield* dual.registration(client.sessionId, { action: "refresh", token: "device-token" });
        expect(yield* sql`SELECT token, sender_id FROM quotient_push_devices`).toEqual([
          { token: null, sender_id: senderId },
        ]);
        yield* dual.registration(client.sessionId, { action: "enable", token: "device-token" });
        expect(yield* sql`SELECT token, sender_id, sender_key, alert_key FROM quotient_push_devices`).toEqual([
          { token: "device-token", sender_id: null, sender_key: null, alert_key: null },
        ]);

        yield* sink.write({
          events: [
            threadCreatedEvent("push-approval-thread-created", makeThread(approvalThread, now)),
            runtimeRequest,
          ],
        });
        yield* TestClock.adjust("5 seconds");
        yield* push.sweep;
        expect(delivered.map((message) => message.data.kind)).toEqual(["approval"]);
        expect(delivered[0]?.data).toEqual({
          t3_kind: "quotient_private_push",
          eventId: "approval:pending-approval",
          kind: "approval",
          environmentId,
          threadId: approvalThread,
          requestId,
        });
        expect((yield* sql`SELECT retry_at FROM quotient_push_deliveries`)[0]?.retry_at).toBeTypeOf(
          "number",
        );
        responseStatus = 200;
        yield* TestClock.adjust("60 seconds");
        yield* push.sweep;
        expect(delivered.map((message) => message.data.kind)).toEqual(["approval", "approval"]);
        yield* TestClock.adjust("10 seconds");
        yield* push.sweep;
        expect(delivered).toHaveLength(2);

        const failedAt = yield* DateTime.now;
        const reset = DateTime.formatIso(DateTime.add(failedAt, { minutes: 3 }));
        for (const autoResume of [false, true]) {
          const thread = ThreadId.make(autoResume ? "auto-quota-thread" : "manual-quota-thread");
          const run = RunId.make(autoResume ? "auto-quota-run" : "manual-quota-run");
          yield* sink.write({
            events: [
              threadCreatedEvent(
                `create:${thread}`,
                makeThread(thread, failedAt, {
                  limitRecovery: { runId: run, resetAt: reset, autoResume },
                }),
              ),
              runEvent(
                `failed:${run}`,
                "run.updated",
                makeRun(thread, run, failedAt, { status: "failed", completedAt: failedAt }),
              ),
              turnItemUpdatedEvent(`quota:${run}`, {
                id: TurnItemId.make(`item:${run}`),
                threadId: thread,
                runId: run,
                ordinal: 1,
                providerThreadId: null,
                providerTurnId: null,
                nodeId: null,
                nativeItemRef: null,
                parentItemId: null,
                title: null,
                status: "failed",
                startedAt: failedAt,
                completedAt: failedAt,
                updatedAt: failedAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "provider reached quota",
                  code: null,
                  retryable: false,
                  resetAt: reset,
                },
              }),
            ],
          });
        }
        yield* TestClock.adjust("5 seconds");
        yield* push.sweep;
        expect(yield* sql`SELECT kind FROM quotient_push_jobs WHERE kind = 'quota'`).toHaveLength(
          2,
        );
        expect(delivered).toHaveLength(2);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const push = Context.get(
          yield* Layer.build(pushLayer),
          PrivateAndroidPush.PrivateAndroidPush,
        );
        yield* TestClock.adjust("3 minutes");
        yield* push.sweep;
        expect(delivered.slice(2).map((message) => message.data.eventId)).toEqual([
          "run:manual-quota-run",
        ]);
        const completedAt = yield* DateTime.now;
        const completedThread = ThreadId.make("push-completed-thread");
        const completedRun = RunId.make("push-completed-run");
        yield* sink.write({
          events: [
            threadCreatedEvent(
              "push-completed-thread-created",
              makeThread(completedThread, completedAt),
            ),
            runEvent(
              "push-completed",
              "run.updated",
              makeRun(completedThread, completedRun, completedAt),
            ),
          ],
        });
        responseStatus = 404;
        yield* push.sweep;
        expect(delivered[3]?.token).toBe("device-token");
        expect(yield* sql`SELECT token FROM quotient_push_devices`).toEqual([{ token: null }]);
        expect(
          yield* push.registration(client.sessionId, { action: "refresh", token: "rotated-token" }),
        ).toEqual({ available: true, enabled: true });
        responseStatus = 200;
        yield* push.sweep;
        expect(delivered[4]?.token).toBe("rotated-token");
        expect(delivered[4]?.data.kind).toBe("completed");
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const now = yield* DateTime.now;
        const thread = ThreadId.make("poll-worker-thread");
        const run = RunId.make("started-by-poller");
        yield* sink.write({
          events: [
            threadCreatedEvent("poll-worker-thread-created", makeThread(thread, now)),
            runEvent("poll-worker-run-completed", "run.updated", makeRun(thread, run, now)),
          ],
        });
        yield* Layer.build(PrivateAndroidPush.layer.pipe(Layer.provide(firebase)));
        yield* Deferred.await(polled);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const push = Context.get(
          yield* Layer.build(pushLayer),
          PrivateAndroidPush.PrivateAndroidPush,
        );
        expect(yield* push.authorizesAnswer(signedAnswer)).toBe(false);
        expect(
          yield* push.registration(client.sessionId, { action: "answers", key: answerKey }),
        ).toEqual({ available: true, enabled: true, answers: true });
        expect(yield* push.authorizesAnswer(signedAnswer)).toBe(true);
        expect(yield* push.authorizesAnswer({ ...signedAnswer, body: "[]" })).toBe(false);
        yield* sessions.revoke(client.sessionId);
        // Before the sweep removes the phone, too.
        expect(yield* push.authorizesAnswer(signedAnswer)).toBe(false);
        yield* TestClock.adjust("5 seconds");
        yield* push.sweep;
        expect(yield* sql`SELECT session_id FROM quotient_push_devices`).toEqual([]);
        expect(delivered).toHaveLength(6);
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(dependencies)),
);

it.effect("uses relay-only registrations and applies relay retry and removal responses", () =>
  Effect.gen(function* () {
    const start = Date.parse("2026-01-01T10:00:00Z");
    yield* TestClock.setTime(start);
    const sessions = yield* SessionStore.SessionStore;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const client = yield* sessions.issue({
      scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
    });
    const relayUrl = "http://127.0.0.1:8080";
    const key = Buffer.alloc(32, 7);
    const relay = {
      action: "enableRelay",
      senderId: "e764837b-5ddd-4db4-bd52-a55afacf4a18",
      senderKey: "qrs_" + "A".repeat(43),
      alertKey: key.toString("base64url"),
    } as const;
    const delivered: Record<string, unknown>[] = [];
    let status = 503;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        expect(request.url).toBe(relayUrl + "/v1/messages");
        expect(request.headers.authorization).toBe("Bearer " + relay.senderKey);
        if (request.body._tag !== "Uint8Array") throw new Error("Missing relay message");
        const message = JSON.parse(new TextDecoder().decode(request.body.body));
        expect(Object.keys(message).sort()).toEqual(["payload", "ttl", "urgent"]);
        expect(message.urgent).toBe(true);
        const encrypted = Buffer.from(message.payload, "base64url");
        expect((encrypted.length - 28) % 512).toBe(0);
        const decipher = createDecipheriv("aes-256-gcm", key, encrypted.subarray(0, 12));
        decipher.setAAD(Buffer.from(relay.senderId));
        decipher.setAuthTag(encrypted.subarray(-16));
        const json = Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]);
        delivered.push(JSON.parse(json.toString()));
        return HttpClientResponse.fromWeb(request, new Response(null, {
          status, headers: { "Retry-After": "90" },
        }));
      }),
    );
    const useRelay = Layer.mergeAll(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ QUOTIENT_PUSH_RELAY_URL: relayUrl })),
      Layer.succeed(HttpClient.HttpClient, http),
    );
    const push = Context.get(
      yield* Layer.build(PrivateAndroidPush.layerService.pipe(Layer.provide(useRelay))),
      PrivateAndroidPush.PrivateAndroidPush,
    );
    const job = (name: string) => Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = ThreadId.make(`thread-${name}`);
      yield* sink.write({ events: [
        threadCreatedEvent(`create-${name}`, makeThread(thread, now)),
        runEvent(`finish-${name}`, "run.updated", makeRun(thread, RunId.make(name), now)),
      ] });
    });
    expect(push.available).toBe(true);
    expect(yield* push.registration(client.sessionId, { action: "status" })).toEqual({
      available: false, enabled: false, relayUrl,
    });
    expect((yield* push.registration(client.sessionId, relay)).enabled).toBe(true);
    yield* job("first");
    yield* push.sweep;
    expect(delivered).toEqual([{
      t3_kind: "quotient_private_push",
      eventId: "run:first",
      kind: "completed",
      environmentId,
      threadId: "thread-first",
      expiresAt: start + 900_000,
    }]);
    expect(yield* sql`SELECT retry_at FROM quotient_push_deliveries`).toEqual([{ retry_at: start + 90_000 }]);
    yield* TestClock.adjust("89 seconds");
    yield* push.sweep;
    expect(delivered).toHaveLength(1);
    // A proxy's answer while the relay restarts.
    status = 502;
    yield* TestClock.adjust("1 seconds");
    yield* push.sweep;
    expect(delivered).toHaveLength(2);
    status = 400;
    yield* TestClock.adjust("90 seconds");
    yield* push.sweep;
    expect(delivered).toHaveLength(3);
    yield* TestClock.adjust("90 seconds");
    yield* push.sweep;
    expect(delivered).toHaveLength(3);
    const window = { id: "quotient/claude/seven_day", provider: "claude", limit: "weekly" } as const;
    // The first reading is a starting point; then 80 % and 95 % alert once each.
    for (const usedPercent of [40, 81.6, 82, 96]) {
      yield* push.recordUsage([{ ...window, usedPercent }]);
      yield* push.sweep;
      yield* TestClock.adjust("5 seconds");
    }
    const alerts = delivered.splice(3);
    expect(alerts.map((alert) => alert.usagePercent)).toEqual(["81", "96"]);
    expect(alerts[0]).toMatchObject({
      kind: "usage",
      usageProvider: "claude",
      usageLimit: "weekly",
    });
    expect(alerts[0]).not.toHaveProperty("threadId");
    for (const rejection of [401, 410]) {
      status = rejection;
      yield* push.registration(client.sessionId, relay);
      yield* job(`rejection-${rejection}`);
      yield* push.sweep;
      expect((yield* push.registration(client.sessionId, { action: "status" })).enabled).toBe(false);
      yield* TestClock.adjust("16 minutes");
    }
    yield* push.registration(client.sessionId, relay);
    yield* job("revoked");
    yield* sessions.revoke(client.sessionId);
    yield* push.sweep;
    expect(yield* sql`SELECT session_id FROM quotient_push_devices`).toEqual([]);
    expect(delivered).toHaveLength(5);
  }).pipe(Effect.provide(dependencies)),
);

it("matches the Android relay AES-GCM test vector", () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
  const nonce = Buffer.from(Array.from({ length: 12 }, (_, i) => i));
  const data = { eventId: "run:vector", expiresAt: 1767262500000 };
  expect(encryptRelayAlert(data, "00000000-0000-0000-0000-000000000001", key, nonce)).toBe(
    "AAECAwQFBgcICQoLPCCzbaCLtlLpY62pw5wWV_Wz5ECfCX1QGgKd9XQbZcFAZIzGnvYkr0aSTdi4txgI3iRArXr2g_of" +
    "two5OMPVztAc5lrz8QZBPHSKTs-vLsgYqulCVkNzSN3dvuxY0Jmt69h5xoRh6Dq-PB6SaFUBX5pHQovD5QW6bd937aLG" +
    "Ti6bciDmlPfrcyjBaIEd-mziFtTDFRUxs2qsf8hX2vLJzrO3vjXJ3-xeh0P92v-gppu97uoCq4tTnEX_4OdR5ZfTM2yq" +
    "2i399ukXdvPGmmH5pMFe2FYdIJrRUbG652For9pjA_SPxgAjBXJnmCiVMVxxiLOZVb0QqYU3S0dTq7xioTTx0rC9-mge" +
    "V_9SJ5cNGir6lOrtoKuhj1EPTXEq1JprISP-aJrl7jeyHBp6KrWA87jqe35ptO83uBE9NrcdZcnptV8Kq0BYyYPAWwB9" +
    "8z1Cszr3pLw0pShpg1hGrZFo33kP2fmldFLrAI-EA7eVQgik3T9ZztEg4b_FFPz8d3kShaPg-acn8_yBUN5fHmAyp8Ir" +
    "TJu_AHL0HTD-Zm3Gm3Y5WndL4_FxUoCY_HLf2JCFfUtkMjyjAMXHmcPNpos_WFpajv2Od59dyzrAd9G09XFJqkty47o-" +
    "HGPlmpAx36aUOc8JIbez_-5xiiStyIzNoLCM8bodjsEAlyKxfefIczw0QRocQDmQ_mouwDMNO9Wb",
  );
});
