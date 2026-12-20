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
import * as ServerSettings from "../serverSettings.ts";
import * as PrivateAndroidPush from "./PrivateAndroidPush.ts";

const persistence = makePersistenceLayers();
const environmentId = EnvironmentId.make("push-environment");
const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});
const dependencies = Layer.mergeAll(
  persistence.layerAll,
  identity,
  ServerSettings.layerTest({ autoResumeLimitedThreads: false }),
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
        yield* sessions.revoke(client.sessionId);
        yield* TestClock.adjust("5 seconds");
        yield* push.sweep;
        expect(yield* sql`SELECT session_id FROM quotient_push_devices`).toEqual([]);
        expect(delivered).toHaveLength(6);
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(dependencies)),
);
