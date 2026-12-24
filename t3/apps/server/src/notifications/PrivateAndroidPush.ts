import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  PrivateAndroidPushError,
  ProviderRequestKind,
  type AuthSessionId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type PrivateAndroidPushInput,
  type RunId,
  RuntimeRequestId,
  type ServerProvider,
  sessionGrantsScope,
  ThreadId,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { JWT } from "google-auth-library";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { autoResumesLimitedThreads } from "../orchestration-v2/usageLimitRecovery.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import { answerKeyId, signsAnswer } from "./PushAnswerSignature.ts";
import { encryptRelayAlert, pushRelayUrl } from "./PrivatePushRelay.ts";

const credentials = Schema.fromJsonString(
  Schema.Struct({
    project_id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
    client_email: Schema.String,
    private_key: Schema.String,
  }),
);
const isApproval = Schema.is(ProviderRequestKind);
const fcmFailure = Schema.Struct({
  error: Schema.optional(
    Schema.Struct({
      details: Schema.optional(
        Schema.Array(Schema.Struct({ errorCode: Schema.optional(Schema.String) })),
      ),
    }),
  ),
});
const minute = 60_000;
const registrationFailure = new PrivateAndroidPushError({
  message: "Could not update Android notifications.",
});
const sweepFailure = new PrivateAndroidPushError({
  message: "Could not process Android notifications.",
});

class FirebaseAuthorizationError extends Schema.TaggedError<FirebaseAuthorizationError>()(
  "FirebaseAuthorizationError",
  { cause: Schema.Defect() },
) {}

export class FirebaseAccessToken extends Context.Reference<
  (account: {
    client_email: string;
    private_key: string;
  }) => Effect.Effect<string | null | undefined, FirebaseAuthorizationError>
>("quotient-t3/notifications/FirebaseAccessToken", {
  defaultValue: () => (account) => {
    const jwt = new JWT({
      email: account.client_email,
      key: account.private_key,
      scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
    });
    return Effect.tryPromise({
      try: () => jwt.getAccessToken(),
      catch: (cause) => new FirebaseAuthorizationError({ cause }),
    }).pipe(Effect.map(({ token }) => token));
  },
}) {}

type Job = {
  readonly id: string;
  readonly kind: "approval" | "completed" | "blocked" | "quota" | "usage";
  /** Empty for a usage alert, which belongs to no thread. */
  readonly thread_id: ThreadId | "";
  readonly run_id: RunId | null;
  readonly request_id: RuntimeRequestId | null;
  readonly due_at: number;
  readonly expires_at: number;
  readonly usage_provider?: string | null;
  readonly usage_limit?: string | null;
  readonly usage_percent?: number | null;
};
type Device = {
  readonly session_id: AuthSessionId;
  readonly token: string | null;
  readonly relay_url: string | null;
  readonly sender_id: string | null;
  readonly sender_key: string | null;
  readonly alert_key: string | null;
};

export function privatePushJob(event: OrchestrationV2DomainEvent): Job | null {
  if (event.cleanup) return null;
  if (
    event.type === "runtime-request.updated" &&
    event.payload.status === "pending" &&
    event.payload.responseCapability.type === "live" &&
    isApproval(event.payload.kind)
  ) {
    const timestamp = DateTime.toEpochMillis(event.payload.createdAt);
    return {
      id: `approval:${event.payload.id}`,
      kind: "approval",
      thread_id: event.threadId,
      run_id: event.runId ?? null,
      request_id: event.payload.id,
      due_at: timestamp,
      expires_at: timestamp + 5 * minute,
    };
  }
  if (
    event.type !== "run.updated" ||
    event.payload.completedAt === null ||
    event.payload.delegatedTaskId !== undefined ||
    !["completed", "failed", "interrupted"].includes(event.payload.status)
  )
    return null;
  const timestamp = DateTime.toEpochMillis(event.payload.completedAt);
  return {
    id: `run:${event.payload.id}`,
    kind: event.payload.status === "completed" ? "completed" : "blocked",
    thread_id: event.threadId,
    run_id: event.payload.id,
    request_id: null,
    due_at: timestamp,
    expires_at: timestamp + 15 * minute,
  };
}

const usageLevels = [95, 80] as const;
/** A window whose reading wobbles around a level must not alert again. */
const usageRearm = 5;

/** The level a window has been alerted for after this reading: 0, 80 or 95. */
export function nextUsageLevel(previous: number, usedPercent: number): number {
  const reached = usageLevels.find((level) => usedPercent >= level) ?? 0;
  return reached < previous && usedPercent > previous - usageRearm ? previous : reached;
}

/** Quota windows of the Quotient subscriptions; the native providers show the same ones again. */
export function subscriptionWindows(providers: ReadonlyArray<ServerProvider>) {
  return providers
    .filter((provider) => provider.enabled && provider.driver === "quotient")
    .flatMap((provider) =>
      (provider.usageLimits?.windows ?? []).map((window) => ({
        id: `${provider.instanceId}/${window.id}`,
        provider: window.id.split("/")[0]!,
        limit: window.kind,
        usedPercent: window.usedPercent,
      })),
    );
}

type QuotaThread = Pick<
  OrchestrationV2ThreadShell,
  | "latestRunId"
  | "status"
  | "lastErrorClass"
  | "pendingRuntimeRequest"
  | "usageLimitResetAt"
  | "latestRunCompletedAt"
  | "limitRecovery"
>;

export function quotaNotification(job: Job, thread: QuotaThread, autoResume: boolean) {
  if (
    job.run_id !== thread.latestRunId ||
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.pendingRuntimeRequest !== null ||
    !thread.usageLimitResetAt
  )
    return null;
  const reset = Date.parse(thread.usageLimitResetAt);
  const completed = thread.latestRunCompletedAt
    ? DateTime.toEpochMillis(thread.latestRunCompletedAt)
    : job.kind === "quota"
      ? null
      : job.due_at;
  if (!Number.isFinite(reset) || (completed !== null && reset <= completed)) return null;
  const recovery = thread.limitRecovery;
  const automatic =
    recovery?.runId === job.run_id && recovery.resetAt === thread.usageLimitResetAt
      ? recovery.autoResume
      : autoResume;
  return { reset, automatic };
}

export function privatePushData(job: Job, environmentId: string) {
  return {
    t3_kind: "quotient_private_push",
    eventId: job.id,
    kind: job.kind,
    environmentId,
    ...(job.thread_id ? { threadId: job.thread_id } : {}),
    ...(job.request_id ? { requestId: job.request_id } : {}),
    ...(job.kind === "usage"
      ? {
          usageProvider: job.usage_provider ?? "",
          usageLimit: job.usage_limit ?? "",
          // Firebase only carries strings.
          usagePercent: String(job.usage_percent ?? ""),
        }
      : {}),
  };
}

export class PrivateAndroidPush extends Context.Service<
  PrivateAndroidPush,
  {
    readonly available: boolean;
    readonly registration: (
      session: AuthSessionId,
      input: PrivateAndroidPushInput,
    ) => Effect.Effect<
      { available: boolean; enabled: boolean; relayUrl?: string; answers?: boolean },
      PrivateAndroidPushError
    >;
    /** Whether a phone that is still paired, and may operate threads, signed this answer. */
    readonly authorizesAnswer: (input: {
      readonly keyId: string;
      readonly signature: string;
      readonly body: string;
    }) => Effect.Effect<boolean, PrivateAndroidPushError>;
    readonly sweep: Effect.Effect<void, PrivateAndroidPushError>;
    /** Queues an alert for each quota window that rose to 80 % or 95 % since the last reading. */
    readonly recordUsage: (
      windows: ReturnType<typeof subscriptionWindows>,
    ) => Effect.Effect<void, PrivateAndroidPushError>;
  }
>()("quotient-t3/notifications/PrivateAndroidPush") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* SessionStore.SessionStore;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  // Compose passes an empty value when no key is configured.
  const path = Option.filter(
    yield* Config.option(Config.String("QUOTIENT_FCM_CREDENTIALS_FILE")),
    (file) => file.trim() !== "",
  );
  const account = yield* Option.match(path, {
    onNone: () => Effect.succeed(null),
    onSome: (file) =>
      fileSystem.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(credentials)),
        Effect.catch(() =>
          Effect.logWarning("Could not load private Android push credentials").pipe(
            Effect.as(null),
          ),
        ),
      ),
  });
  const authorize = yield* FirebaseAccessToken;
  const accessToken = account ? authorize(account) : null;

  const configuredRelay = yield* Config.String("QUOTIENT_PUSH_RELAY_URL").pipe(
    Config.withDefault(""),
  );
  const relayUrl = pushRelayUrl(configuredRelay);
  if (configuredRelay.trim() && !relayUrl)
    yield* Effect.logWarning("QUOTIENT_PUSH_RELAY_URL is not an HTTPS address; the relay is off");
  // Keep the legacy availability flag tied to direct delivery.
  const status = (enabled: boolean) => ({
    available: accessToken !== null,
    enabled,
    ...(relayUrl ? { relayUrl } : {}),
  });

  const registration = Effect.fn("PrivateAndroidPush.registration")(
    function* (session: AuthSessionId, input: PrivateAndroidPushInput) {
      if (input.action === "disable") {
        yield* sql`DELETE FROM quotient_push_devices WHERE session_id = ${session}`;
        return status(false);
      }
      if (input.action === "enableRelay") {
        if (!relayUrl) return status(false);
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const latest = yield* store.latestAgentSequence();
        yield* sql.withTransaction(Effect.gen(function* () {
          yield* sql`INSERT OR IGNORE INTO quotient_push_cursor VALUES (1, ${latest})`;
          yield* sql`
            INSERT INTO quotient_push_devices
              (session_id, token, enabled_at, relay_url, sender_id, sender_key, alert_key)
            VALUES (${session}, NULL, ${now}, ${relayUrl}, ${input.senderId}, ${input.senderKey}, ${input.alertKey})
            ON CONFLICT(session_id) DO UPDATE SET token = NULL, relay_url = excluded.relay_url,
              sender_id = excluded.sender_id, sender_key = excluded.sender_key, alert_key = excluded.alert_key
          `;
        }));
        return status(true);
      }
      if (input.action === "answers") {
        yield* sql`
          UPDATE quotient_push_devices SET answer_id = ${answerKeyId(input.key)}, answer_key = ${input.key}
          WHERE session_id = ${session}
        `;
      }
      if (input.action !== "enable" && input.action !== "refresh") {
        if (!accessToken && !relayUrl) return status(false);
        const [device] = yield* sql<Device>`SELECT * FROM quotient_push_devices WHERE session_id = ${session}`;
        const enabled =
          !!device && (device.sender_id ? !!relayUrl && device.relay_url === relayUrl : !!accessToken);
        return { ...status(enabled), ...(enabled ? { answers: true } : {}) };
      }
      if (!accessToken) return status(false);
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const latest = yield* store.latestAgentSequence();
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [current] = yield* sql<Device>`SELECT * FROM quotient_push_devices WHERE session_id = ${session}`;
          if (input.action === "refresh" && (!current || current.sender_id)) {
            return status(!!current && !!relayUrl && current.relay_url === relayUrl);
          }
          if (current?.token === input.token) return status(true);
          yield* sql`INSERT OR IGNORE INTO quotient_push_cursor VALUES (1, ${latest})`;
          yield* sql`DELETE FROM quotient_push_devices WHERE token = ${input.token} AND session_id <> ${session}`;
          yield* sql`
            INSERT INTO quotient_push_devices (session_id, token, enabled_at)
            VALUES (${session}, ${input.token}, ${now})
            ON CONFLICT(session_id) DO UPDATE SET token = excluded.token, relay_url = NULL,
              sender_id = NULL, sender_key = NULL, alert_key = NULL
          `;
          return status(true);
        }),
      );
    },
    Effect.tapError(() =>
      Effect.logWarning("Private Android push registration could not be saved"),
    ),
    Effect.mapError(() => registrationFailure),
  );

  const activeSessions = Effect.map(
    sessions.listActive(),
    (list) =>
      new Set(
        list
          .filter((session) => {
            const grants = { ...session, authenticated: true };
            return (
              sessionGrantsScope(grants, AuthOrchestrationOperateScope) &&
              sessionGrantsScope(grants, AuthOrchestrationReadScope)
            );
          })
          .map((session) => session.sessionId),
      ),
  );
  const authorizesAnswer = Effect.fn("PrivateAndroidPush.authorizesAnswer")(
    function* (input: {
      readonly keyId: string;
      readonly signature: string;
      readonly body: string;
    }) {
      const [device] = yield* sql<{ session_id: AuthSessionId; answer_key: string }>`
        SELECT session_id, answer_key FROM quotient_push_devices WHERE answer_id = ${input.keyId}
      `;
      if (!device || !signsAnswer(device.answer_key, input.body, input.signature)) return false;
      return (yield* activeSessions).has(device.session_id);
    },
    Effect.mapError(() => registrationFailure),
  );

  if (!accessToken && !relayUrl)
    return PrivateAndroidPush.of({
      available: false,
      registration,
      authorizesAnswer: () => Effect.succeed(false),
      sweep: Effect.void,
      recordUsage: () => Effect.void,
    });
  const environmentId = yield* environment.getEnvironmentId;
  const send = Effect.fn("PrivateAndroidPush.send")(function* (
    job: Job,
    device: Device,
    now: number,
  ) {
    return yield* Effect.gen(function* () {
      if (device.sender_id && device.sender_key && device.alert_key && relayUrl === device.relay_url) {
        const sentAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        if (job.expires_at <= sentAt) return "sent" as const;
        const payload = encryptRelayAlert(
          { ...privatePushData(job, environmentId), expiresAt: job.expires_at },
          device.sender_id,
          Buffer.from(device.alert_key, "base64url"),
        );
        if (payload.length > 3000) return "sent" as const;
        const response = yield* HttpClientRequest.post(relayUrl + "/v1/messages").pipe(
          HttpClientRequest.bearerToken(device.sender_key),
          HttpClientRequest.bodyJson({
            payload,
            ttl: Math.min(86400, Math.ceil((job.expires_at - sentAt) / 1000)),
            urgent: true,
          }),
          Effect.flatMap(http.execute),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        );
        if (response.status === 401 || response.status === 410) return "unregistered" as const;
        // Other 5xx answers come from a proxy while the relay restarts.
        if (response.status === 429 || response.status >= 500) {
          const retryAfter = response.headers["retry-after"];
          if (retryAfter && /^\d+$/.test(retryAfter)) {
            const receivedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
            return Math.min(job.expires_at, receivedAt + Number(retryAfter) * 1000);
          }
          return "retry" as const;
        }
        // Every other response is terminal, including redirects.
        return "sent" as const;
      }
      if (!accessToken || !account || !device.token) return "sent" as const;
      const token = yield* accessToken;
      if (!token) return "retry" as const;
      const response = yield* HttpClientRequest.post(
        `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
      ).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.bodyJson({
          message: {
            token: device.token,
            android: {
              priority: "high",
              ttl: `${Math.max(1, Math.ceil((job.expires_at - now) / 1000))}s`,
            },
            data: privatePushData(job, environmentId),
          },
        }),
        Effect.flatMap(http.execute),
      );
      if (response.status >= 200 && response.status < 300) return "sent" as const;
      const failure = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(fcmFailure)),
      );
      return failure.error?.details?.some((detail) => detail.errorCode === "UNREGISTERED")
        ? ("unregistered" as const)
        : ("retry" as const);
    }).pipe(
      Effect.scoped,
      Effect.timeout("12 seconds"),
      Effect.orElseSucceed(() => "retry" as const),
    );
  });

  const capture = Effect.fn("PrivateAndroidPush.capture")(function* (now: number) {
    const [cursor] = yield* sql<{
      sequence: number;
    }>`SELECT sequence FROM quotient_push_cursor WHERE id = 1`;
    if (!cursor) return;
    const throughSequence = yield* store.latestAgentSequence();
    if (throughSequence <= cursor.sequence) return;
    for (const eventType of ["runtime-request.updated", "run.updated"] as const) {
      yield* store
        .readAgentEvents({ afterSequence: cursor.sequence, throughSequence, eventType })
        .pipe(
          Stream.runForEach(
            Effect.fnUntraced(function* ({ event }) {
              let job = privatePushJob(event);
              if (!job) return;
              if (job.kind === "blocked" && job.thread_id) {
                const thread = yield* projections.getThreadShell(job.thread_id);
                const quota = thread && quotaNotification(job, thread, false);
                if (quota)
                  job = {
                    ...job,
                    kind: "quota",
                    due_at: quota.reset,
                    expires_at: quota.reset + 60 * minute,
                  };
              }
              if (job.expires_at <= now) return;
              yield* sql`
            INSERT OR IGNORE INTO quotient_push_jobs
              (id, kind, thread_id, run_id, request_id, due_at, expires_at) VALUES (
              ${job.id}, ${job.kind}, ${job.thread_id}, ${job.run_id}, ${job.request_id}, ${job.due_at}, ${job.expires_at}
            )
          `;
            }),
          ),
        );
    }
    yield* sql`UPDATE quotient_push_cursor SET sequence = ${throughSequence} WHERE id = 1`;
  });

  const sweep = Effect.fn("PrivateAndroidPush.sweep")(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    yield* sql`DELETE FROM quotient_push_jobs WHERE expires_at <= ${now}`;
    const devices = yield* sql<Device>`SELECT * FROM quotient_push_devices`;
    if (devices.length === 0) {
      yield* sql`DELETE FROM quotient_push_cursor WHERE id = 1
        AND NOT EXISTS (SELECT 1 FROM quotient_push_devices)`;
      return;
    }
    const active = yield* activeSessions;
    for (const device of devices) {
      if (!active.has(device.session_id)) {
        yield* sql`DELETE FROM quotient_push_devices WHERE session_id = ${device.session_id} AND token IS ${device.token} AND sender_id IS ${device.sender_id}`;
      }
    }
    yield* capture(now);
    const eligible = (job: Job) => sql<Device>`
      SELECT device.* FROM quotient_push_devices device
      LEFT JOIN quotient_push_deliveries delivery ON delivery.session_id = device.session_id AND delivery.job_id = ${job.id}
      WHERE ((${accessToken ? 1 : 0} = 1 AND device.token IS NOT NULL) OR device.relay_url = ${relayUrl ?? null}) AND device.enabled_at <= ${job.due_at}
        AND (delivery.job_id IS NULL OR delivery.retry_at <= ${now})
    `;
    const jobs = yield* sql<Job>`
      SELECT job.* FROM quotient_push_jobs job
      WHERE job.due_at <= ${now} AND EXISTS (
        SELECT 1 FROM quotient_push_devices device
        LEFT JOIN quotient_push_deliveries delivery ON delivery.session_id = device.session_id AND delivery.job_id = job.id
        WHERE ((${accessToken ? 1 : 0} = 1 AND device.token IS NOT NULL) OR device.relay_url = ${relayUrl ?? null}) AND device.enabled_at <= job.due_at AND (delivery.job_id IS NULL OR delivery.retry_at <= ${now})
      )
      ORDER BY job.due_at LIMIT 50
    `;
    const preferences = jobs.length ? yield* settings.getSettings : null;
    const deliver = Effect.fnUntraced(function* (job: Job) {
      for (const device of yield* eligible(job)) {
        if (!active.has(device.session_id)) continue;
        const result = yield* send(job, device, now);
        if (result === "unregistered") {
          if (device.sender_id) {
            yield* sql`DELETE FROM quotient_push_devices WHERE session_id = ${device.session_id} AND sender_id = ${device.sender_id}`;
          } else {
            yield* sql`UPDATE quotient_push_devices SET token = NULL WHERE session_id = ${device.session_id} AND token = ${device.token}`;
          }
        } else {
          yield* sql`
            INSERT INTO quotient_push_deliveries
            SELECT ${job.id}, session_id, ${typeof result === "number" ? result : result === "retry" ? now + minute : null}
            FROM quotient_push_devices WHERE session_id = ${device.session_id} AND token IS ${device.token} AND sender_id IS ${device.sender_id}
            ON CONFLICT(job_id, session_id) DO UPDATE SET retry_at = excluded.retry_at
          `;
        }
      }
    });
    for (const job of jobs) {
      if (!job.thread_id) {
        yield* deliver(job);
        continue;
      }
      const thread = yield* projections.getThreadShell(ThreadId.make(job.thread_id));
      const valid =
        thread !== null && thread.archivedAt === null && thread.settledOverride !== "settled";
      if (
        !valid ||
        (job.kind === "completed" &&
          (thread.latestRunQuiet || thread.latestRunBackgroundWake) &&
          job.run_id === thread.latestRunId) ||
        ((job.kind === "quota" || job.kind === "blocked") && job.run_id !== thread.latestRunId)
      ) {
        yield* sql`DELETE FROM quotient_push_jobs WHERE id = ${job.id}`;
        continue;
      }
      if (job.kind === "approval") {
        const request =
          job.request_id === null
            ? null
            : yield* projections.getRuntimeRequest(
                job.thread_id,
                RuntimeRequestId.make(job.request_id),
              );
        if (request?.status !== "pending" || request.responseCapability.type !== "live") {
          yield* sql`DELETE FROM quotient_push_jobs WHERE id = ${job.id}`;
          continue;
        }
      }
      const quota = quotaNotification(
        job,
        thread,
        preferences !== null && autoResumesLimitedThreads(preferences, thread.projectId),
      );
      if (
        quota &&
        (job.kind === "blocked" || (job.kind === "quota" && quota.reset !== job.due_at))
      ) {
        yield* sql`UPDATE quotient_push_jobs SET kind = 'quota', due_at = ${quota.reset}, expires_at = ${quota.reset + 60 * minute} WHERE id = ${job.id}`;
        continue;
      }
      if (job.kind === "quota" && (!quota || quota.automatic)) {
        yield* sql`DELETE FROM quotient_push_jobs WHERE id = ${job.id}`;
        continue;
      }
      yield* deliver(job);
    }
  });
  const recordUsage = Effect.fn("PrivateAndroidPush.recordUsage")(function* (
    windows: ReturnType<typeof subscriptionWindows>,
  ) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    for (const window of windows) {
      const [saved] = yield* sql<{
        level: number;
      }>`SELECT level FROM quotient_push_usage WHERE window_id = ${window.id}`;
      const level = nextUsageLevel(saved?.level ?? 0, window.usedPercent);
      if (saved?.level === level) continue;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO quotient_push_usage (window_id, level) VALUES (${window.id}, ${level})
            ON CONFLICT(window_id) DO UPDATE SET level = excluded.level
          `;
          // The first reading only sets the starting point, or an update would alert for old news.
          if (!saved || level < saved.level) return;
          yield* sql`
            INSERT OR IGNORE INTO quotient_push_jobs
              (id, kind, thread_id, due_at, expires_at, usage_provider, usage_limit, usage_percent)
            VALUES (${`usage:${level}:${now}:${window.id}`}, 'usage', '', ${now}, ${now + 60 * minute},
              ${window.provider}, ${window.limit}, ${Math.min(100, Math.floor(window.usedPercent))})
          `;
        }),
      );
    }
  });
  return PrivateAndroidPush.of({
    available: true,
    registration,
    authorizesAnswer,
    sweep: sweep().pipe(Effect.mapError(() => sweepFailure)),
    recordUsage: (windows) => recordUsage(windows).pipe(Effect.mapError(() => sweepFailure)),
  });
});

export const layerService = Layer.effect(PrivateAndroidPush, make);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* PrivateAndroidPush;
    if (!service.available) return;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* forkParked(
      Effect.forever(
        providers.getProviders.pipe(
          Effect.flatMap((list) => service.recordUsage(subscriptionWindows(list))),
          // Approvals must still go out when this fails.
          Effect.catch(() => Effect.logWarning("Quota alerts could not be recorded")),
          Effect.andThen(service.sweep),
          Effect.catch(() => Effect.logWarning("Private Android push sweep failed")),
          Effect.andThen(Effect.sleep("5 seconds")),
        ),
      ),
    );
  }),
).pipe(Layer.provideMerge(layerService));
