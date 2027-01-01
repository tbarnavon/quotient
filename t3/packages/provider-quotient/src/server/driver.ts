// oxlint-disable effecttsgo/node-builtin-import -- private connections require O_NOFOLLOW, positional reads and descriptor ownership checks
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  WorkChanges,
  WorkerMoment,
  ProviderAuthState,
  ProviderDriverKind,
  ProviderSetupError,
  QuotientUsageDashboard,
  QuotientWorkspaceUsage,
  ModelCheatSheet,
  ModelCheatSheetError,
  type ModelCheatSheetAction,
  DelegationBriefPage,
  PromptGuideHistoryEntry,
  PromptingError,
  PromptingView,
  QuotientGitHubView,
  QuotientBackupView,
  type QuotientBackupChange,
  QuotientEnvironmentsView,
  type QuotientEnvironmentsChange,
  QuotientNetworkView,
  type QuotientNetworkChange,
  QuotientMemoryView,
  QuotientChatUsage,
  QuotientUsageDataView,
  type QuotientMemoryChange,
  type QuotientUsageDataChange,
  type QuotientGitHubAction,
  QuotientSettingsError,
  QuotientSettingsView,
  type QuotientSettingsChange,
  type DelegationBriefFilter,
  type PromptGuideTarget,
  type PromptingAction,
  type QuotientUsageWindow,
  TextGenerationError,
  UsageProviderKind,
  UsageReadError,
  type ServerProvider,
  type ProviderInstanceId,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterRuntimeInput,
  type AcpAdapterFlavor,
  type AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type QuotientClaudeEntries,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as AcpErrors from "effect-acp/errors";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import {
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildBranchNamePrompt,
  buildThreadTitlePrompt,
} from "@t3tools/provider-core/server/textGenerationPrompts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
} from "@t3tools/provider-core/server/textGenerationUtils";
import { generatedThreadTitle } from "@t3tools/provider-core/server/textGenerationOperations";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ModelSelection } from "@t3tools/contracts";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import type {
  ProviderUsageReader,
  ProviderUsageScan,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { applyUsageLimitsUpdate, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  QuotientNativeProviders,
  QuotientNativeSettings,
  QuotientSettings,
  type QuotientNativeProvider,
} from "../settings.ts";

const DRIVER = ProviderDriverKind.make("quotient");
const ORCHESTRATOR = "quotient-orchestrator";
const Connection = Schema.Struct({
  url: Schema.String,
  token: Schema.String,
  configPath: Schema.String,
});
const FailureData = Schema.Struct({
  quotient: Schema.Struct({ status: Schema.String, resetAt: Schema.optional(Schema.String) }),
});
const Catalog = Schema.Struct({
  defaultModel: Schema.String,
  orchestratorModel: Schema.optionalKey(Schema.String),
  backupOrchestratorModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  backupSharesAccount: Schema.optionalKey(Schema.Boolean),
  pendingNativeModels: Schema.optionalKey(Schema.Array(Schema.String)),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
      provider: Schema.String,
      account: Schema.optional(Schema.String),
      can_orchestrate: Schema.Boolean,
      orchestrator_modes: Schema.optional(Schema.Array(Schema.Literals(["efficient", "fast"]))),
    }),
  ),
  /** The login of the entry that asked, and the models it can use. */
  instance: Schema.optionalKey(
    Schema.Struct({
      account: Schema.NullOr(Schema.String),
      models: Schema.Array(Schema.String),
    }),
  ),
  /** The email of each subscription's login, where its files say. */
  emails: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Milliseconds of each subscription's last sign-in since the core started. */
  signedInAt: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  quotas: Schema.optional(
    Schema.Array(
      Schema.Struct({
        subscription: Schema.String,
        window: Schema.String,
        percent: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
        resetsAt: Schema.NullOr(
          Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 })),
        ),
        limited: Schema.Boolean,
        source: Schema.String,
      }),
    ),
  ),
});

const decodeConnection = Schema.decodeUnknownSync(Connection);
const decodeWorkerCard = Schema.decodeUnknownOption(
  Schema.Struct({
    "quotient/worker": Schema.Struct({
      moment: Schema.optionalKey(
        Schema.Struct({
          ...WorkerMoment.fields,
          instruction: Schema.optionalKey(Schema.String),
        }),
      ),
      title: Schema.String,
      model: Schema.String,
      status: Schema.Literals(["running", "completed", "failed", "cancelled"]),
      progress: Schema.String,
      prompt: Schema.optionalKey(Schema.String),
      // Sent with the first card of a resumed worker. An unknown reason must not hide the card.
      resume: Schema.optionalKey(
        Schema.Struct({
          card: Schema.String,
          reason: Schema.optionalKey(Schema.String),
          instruction: Schema.optionalKey(Schema.String),
        }),
      ),
      result: Schema.optionalKey(Schema.String),
    }),
  }),
);
const decodeWorkChanges = Schema.decodeUnknownOption(
  Schema.Struct({ "quotient/changes": WorkChanges }),
);
const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog));
const decodeOrchestratorModel = Schema.decodeUnknownEffect(
  Schema.Struct({
    model: Schema.String,
    backup: Schema.optionalKey(Schema.NullOr(Schema.String)),
    backupSharesAccount: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeUsageDashboard = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientUsageDashboard),
);
const decodeWorkspaceUsage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientWorkspaceUsage),
);
const isUsageReadError = Schema.is(UsageReadError);
const decodeCheatSheet = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelCheatSheet));
const decodeCoreError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const isModelCheatSheetError = Schema.is(ModelCheatSheetError);
const decodePrompting = Schema.decodeUnknownEffect(Schema.fromJsonString(PromptingView));
const decodeBriefPage = Schema.decodeUnknownEffect(Schema.fromJsonString(DelegationBriefPage));
const decodeGuideVersions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(PromptGuideHistoryEntry)),
);
const isPromptingError = Schema.is(PromptingError);
const decodeQuotientSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientSettingsView),
);
const decodeQuotientGitHub = Schema.decodeUnknownEffect(Schema.fromJsonString(QuotientGitHubView));
const decodeQuotientBackup = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientBackupView),
);
const decodeQuotientEnvironments = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientEnvironmentsView),
);
const decodeQuotientNetwork = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientNetworkView),
);
const decodeQuotientMemory = Schema.decodeUnknownEffect(Schema.fromJsonString(QuotientMemoryView));
const decodeQuotientUsageData = Schema.decodeUnknownEffect(Schema.fromJsonString(QuotientUsageDataView));
const decodeQuotientChatUsage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(QuotientChatUsage),
);
const CORE_CHAT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const settingsBody = (request: HttpClientRequest.HttpClientRequest, value: unknown) =>
  HttpClientRequest.bodyJson(request, value);
const isQuotientSettingsError = Schema.is(QuotientSettingsError);

/** The core's refusal reason, when it is a sentence rather than a validation dump. */
function coreErrorDetail(body: string, fallback: string) {
  const detail = Option.getOrUndefined(decodeCoreError(body))?.error.trim();
  return detail && !detail.startsWith("[") && !detail.startsWith("{")
    ? detail.slice(0, 300)
    : fallback;
}

function dashboardRange(window: QuotientUsageWindow) {
  const midnight = (day: string, offsetDays: number) =>
    DateTime.make(`${day}T00:00:00Z`).pipe(
      Option.flatMap((date) =>
        DateTime.makeZoned(DateTime.add(date, { days: offsetDays }), {
          timeZone: window.timeZone,
          adjustForTimeZone: true,
        }),
      ),
    );
  const start: Option.Option<DateTime.DateTime> =
    window.resolution === "hour"
      ? window.sinceTime === undefined
        ? Option.none()
        : DateTime.make(window.sinceTime)
      : midnight(window.sinceDay, 0);
  const finish: Option.Option<DateTime.DateTime> =
    window.resolution === "hour"
      ? window.untilTime === undefined
        ? Option.none()
        : DateTime.make(window.untilTime)
      : midnight(window.untilDay, 1);
  if (Option.isNone(start) || Option.isNone(finish)) return undefined;
  return { from: DateTime.toEpochMillis(start.value), to: DateTime.toEpochMillis(finish.value) };
}
const decodeSettings = Schema.decodeUnknownSync(QuotientSettings);
const decodeNativeSettings = Schema.decodeUnknownSync(QuotientNativeSettings);
const isRequestError = Schema.is(AcpErrors.AcpRequestError);
const isFailureData = Schema.is(FailureData);
const isProviderDriverError = Schema.is(ProviderDriverError);
const GenerationResponse = Schema.Struct({ status: Schema.String, text: Schema.String });
const decodeGeneration = Schema.decodeUnknownEffect(Schema.fromJsonString(GenerationResponse));
const decodeCommit = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      subject: Schema.NonEmptyString,
      body: Schema.String,
      branch: Schema.optional(Schema.NonEmptyString),
    }),
  ),
);
const decodePr = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ title: Schema.NonEmptyString, body: Schema.String })),
);
const decodeBranch = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ branch: Schema.NonEmptyString })),
);
const decodeTitle = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.NonEmptyString,
      needsRefinement: Schema.optional(Schema.Boolean),
    }),
  ),
);
const decodeTranscription = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ transcription: Schema.String })),
);

export const QuotientCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
  },
  turns: {
    ...AcpProviderCapabilities.turns,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
  },
  planning: {
    ...AcpProviderCapabilities.planning,
    emitsPlanUpdated: true,
    emitsTodoList: true,
    supportsStructuredQuestions: false,
  },
  context: {
    ...AcpProviderCapabilities.context,
    canGenerateSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
  },
  checkpointing: {
    ...AcpProviderCapabilities.checkpointing,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
};

const quotaWindows = new Map<string, Pick<ServerProviderUsageWindow, "kind" | "label">>([
  ["session", { kind: "session", label: "Session limit" }],
  ["five_hour", { kind: "session", label: "5-hour limit" }],
  ["weekly", { kind: "weekly", label: "Weekly limit" }],
  ["seven_day", { kind: "weekly", label: "Weekly limit" }],
  ["seven_day_opus", { kind: "weekly", label: "Weekly Opus limit" }],
  ["seven_day_sonnet", { kind: "weekly", label: "Weekly Sonnet limit" }],
  ["seven_day_haiku", { kind: "weekly", label: "Weekly Haiku limit" }],
  ["monthly", { kind: "monthly", label: "Monthly limit" }],
  ["month_total", { kind: "monthly", label: "Monthly limit" }],
  ["month_code", { kind: "monthly", label: "Monthly coding limit" }],
  ["primary", { kind: "other", label: "Primary limit" }],
  ["secondary", { kind: "other", label: "Secondary limit" }],
  ["account_credits", { kind: "other", label: "Account credits" }],
  ["plan", { kind: "other", label: "Plan credits" }],
  ["add_on", { kind: "other", label: "Add-on credits" }],
  ["organization", { kind: "other", label: "Organization credits" }],
]);

export function quotientUsageLimits(
  data: typeof Catalog.Type,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  if (!data.quotas) return undefined;
  const windows: ServerProviderUsageWindow[] = [];
  for (const quota of data.quotas) {
    // A window past its reset has refilled. Claude reports no new 5-hour window until the next
    // message opens one, so showing it as unused keeps it from vanishing in between.
    const refilled = quota.source === "expired";
    // "unknown" records a refusal that named no window, so once it has passed nothing is left to show.
    if (quota.percent === null && (!refilled || quota.window === "unknown")) continue;
    const modelIds = data.models
      .filter(
        (model) =>
          (model.account ? `${model.provider}/${model.account}` : model.provider) ===
          quota.subscription,
      )
      .map((model) => model.id);
    if (!modelIds.length) continue;
    const { kind, label } = quotaWindows.get(quota.window) ?? {
      kind: "other",
      label: quota.window.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase()),
    };
    // An entry with its own login shows that login's limits: the entry already says whose they are,
    // and equal labels let the Usage page put the accounts in one card.
    const named = quota.subscription.split("/")[1];
    const account = named === data.instance?.account ? undefined : named;
    windows.push({
      id: `${quota.subscription}/${quota.window}`,
      kind,
      label: account ? `${label} · ${data.emails?.[quota.subscription] ?? account}` : label,
      usedPercent: refilled ? 0 : (quota.percent ?? 0),
      modelIds,
      ...(quota.resetsAt !== null && !refilled
        ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(quota.resetsAt)) }
        : {}),
    });
  }
  return { checkedAt, windows };
}

function resumeNotice(reason: string | undefined): string {
  if (reason === "restart") return "Interrupted by a restart, resumed";
  if (reason === "quota") return "Interrupted by a usage limit, resumed";
  return "Interrupted, resumed";
}

/** The bridge describes each worker on its card and sends the worker's own activity to a session named by the card. */
export function extractQuotientWorker(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const card = decodeWorkerCard(tool.data.meta);
  if (Option.isNone(card)) return undefined;
  const { title, model, status, progress, prompt, resume, result, moment } =
    card.value["quotient/worker"];
  return {
    ...(moment ? { workerMoment: moment } : {}),
    ...(resume
      ? {
          continues: {
            nativeTaskId: resume.card,
            notice: resumeNotice(resume.reason),
            ...(resume.instruction ? { instruction: resume.instruction } : {}),
          },
        }
      : {}),
    nativeTaskId: tool.toolCallId,
    childSessionId: tool.toolCallId,
    prompt: prompt ?? "",
    title,
    model,
    status,
    progress,
    result: result ?? null,
  };
}

const WORK_CHANGES_PATCH_MAX = 256 * 1024;
const WORK_CHANGES_LIST_MAX = 500;

/** A diff on a tool call. It comes from another computer, so its size is bounded here too. */
export function extractQuotientWorkChanges(tool: AcpToolCallState): WorkChanges | undefined {
  const decoded = decodeWorkChanges(tool.data.meta);
  if (Option.isNone(decoded)) return undefined;
  const {
    patch,
    patchOmitted: _,
    files,
    reason,
    conflicts,
    ...changes
  } = decoded.value["quotient/changes"];
  const oversized = patch !== undefined && patch.length > WORK_CHANGES_PATCH_MAX;
  return {
    ...changes,
    files: files.slice(0, WORK_CHANGES_LIST_MAX),
    ...(patch === undefined || oversized ? {} : { patch }),
    ...(oversized ? { truncated: true } : {}),
    ...(reason === undefined ? {} : { reason: reason.slice(0, 4_000) }),
    ...(conflicts === undefined ? {} : { conflicts: conflicts.slice(0, WORK_CHANGES_LIST_MAX) }),
  };
}

// Only forward the worker session flag. A Quotient worker must use the core's sandbox for files and commands.
export function quotientRuntimeInput(runtime: AcpAdapterRuntimeInput) {
  return {
    ...runtime,
    mcpServers: [],
    acpMcpServers: [],
    httpMcpServers: [],
    clientCapabilities: {
      _meta: {
        "quotient/workerSessions":
          runtime.clientCapabilities?._meta?.["quotient/workerSessions"] === true,
      },
    },
  };
}

const RESUME_PROMPT = "Continue where you left off.";

/**
 * The history excerpt at the start of a prompt's inline context, which the core can replace with a
 * summary of its own record. The message marker and a scheduled run's quotation stay where they are.
 */
export function handoffExcerpt(context: string): string | undefined {
  if (!context.startsWith("Context handoff (")) return undefined;
  const scheduled = context.indexOf("\n\nThe preceding assistant response in this thread came from");
  const excerpt = (scheduled < 0 ? context : context.slice(0, scheduled)).replace(
    /\n\nUser message:\n$/,
    "",
  );
  return excerpt.length <= 65_536 ? excerpt : undefined;
}

export function makeQuotientFlavor(driver = DRIVER): Omit<AcpAdapterFlavor, "makeRuntime"> {
  return {
    driver,
    capabilities: QuotientCapabilities,
    alwaysSetModel: true,
    supportsMcpTools: false,
    clientCapabilitiesMeta: { "quotient/workerSessions": true },
    extractSubagentUpdate: extractQuotientWorker,
    extractWorkChanges: extractQuotientWorkChanges,
    // The core delivers it before the model's next tool call and refuses it once the turn is over;
    // T3 then sends it as the next turn.
    steering: {
      send: (runtime, sessionId, text, attachments) =>
        runtime
          .request("_quotient/steer", {
            sessionId,
            prompt: [{ type: "text", text }, ...attachments],
          })
          .pipe(Effect.as(undefined)),
    },
    // Only the core's Orchestrator chats can be compacted; it says why when one cannot.
    ...(driver === DRIVER
      ? {
          compactSession: {
            supported: () => true,
            compact: (runtime, sessionId) =>
              runtime.request("_quotient/compact", { sessionId }).pipe(Effect.asVoid),
          },
        }
      : {}),
    resumePrompt: RESUME_PROMPT,
    promptMeta: ({ message, inlineContextLength, restartContinuationOfRunId }) => {
      const resume =
        restartContinuationOfRunId !== undefined ||
        message.text.slice(inlineContextLength ?? 0).trim() === RESUME_PROMPT;
      const excerpt = handoffExcerpt(message.text.slice(0, inlineContextLength ?? 0));
      return resume || excerpt !== undefined
        ? {
            ...(resume ? { "quotient/resumeRun": true } : {}),
            ...(excerpt === undefined ? {} : { "quotient/handoffExcerpt": excerpt }),
          }
        : undefined;
    },
    sessionModeForPolicy: (policy) =>
      policy.runtimeMode === "full-access"
        ? "full-access"
        : policy.runtimeMode === "auto-accept-edits"
          ? "auto-edits"
          : "supervised",
    runtimeModeForSessionMode: (mode) =>
      mode === "supervised"
        ? "approval-required"
        : mode === "auto-edits"
          ? "auto-accept-edits"
          : mode === "full-access"
            ? "full-access"
            : undefined,
    lockSessionModeToPolicy: true,
    permissionDisposition: () => "ask",
    // The core gives models its own tools and rules for delegating.
    ignoresMcpServers: true,
    linksAttachedFiles: true,
    reportsPerTurnPromptUsage: true,
    promptFailure: (cause) => {
      if (isRequestError(cause) && isFailureData(cause.data)) {
        const status = cause.data.quotient.status;
        return makeProviderFailure({
          cause,
          // The core writes this text for the user; without it T3 only says "Provider turn failed".
          message: cause.errorMessage,
          class: status === "quota_hit" ? "usage_limit" : "provider_error",
          resetAt: cause.data.quotient.resetAt ?? null,
          code: `quotient/${status}`,
          retryable: false,
        });
      }
      return makeProviderFailure({ cause });
    },
  };
}

async function readConnection(config: QuotientSettings) {
  if (![config.connectionFile, config.cliPath, config.nodePath].every(NodePath.isAbsolute))
    throw new Error("Configure Quotient using its core launcher");
  const file = await NodeFSP.open(
    config.connectionFile,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  let text: string;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 65536 ||
      stat.mode & 0o077 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error("Unsafe Quotient connection file");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("Quotient connection file changed");
    text = bytes.subarray(0, offset).toString("utf8");
  } finally {
    await file.close();
  }
  const connection = decodeConnection(JSON.parse(text));
  const url = new URL(connection.url);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    connection.token.length < 32 ||
    !NodePath.isAbsolute(connection.configPath)
  )
    throw new Error("Invalid Quotient connection");
  return { url: url.href.replace(/\/$/, ""), token: connection.token };
}

class QuotientConnectionError extends Schema.TaggedError<QuotientConnectionError>()(
  "QuotientConnectionError",
  { detail: Schema.String },
) {}

const catalog = Effect.fn("QuotientDriver.catalog")(
  function* (
    config: QuotientSettings,
    registration?: {
      readonly provider: QuotientNativeProvider["provider"];
      readonly instance: ProviderInstanceId;
      readonly model?: string;
      readonly readUsage?: boolean;
    },
  ) {
    const connection = yield* Effect.tryPromise({
      try: () => readConnection(config),
      catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
    });
    const request = registration
      ? yield* HttpClientRequest.post(`${connection.url}/settings/native-provider`).pipe(
          HttpClientRequest.bodyJson(registration),
        )
      : HttpClientRequest.get(`${connection.url}/models`);
    const response = yield* HttpClient.execute(
      request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`)),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const output = yield* response.stream.pipe(
      Stream.runFoldEffect(
        (): Buffer => Buffer.alloc(0),
        (previous, chunk) =>
          previous.length + chunk.length > 512 * 1024
            ? Effect.fail(new QuotientConnectionError({ detail: "Catalog exceeds its limit" }))
            : Effect.succeed(Buffer.concat([previous, chunk])),
      ),
    );
    return yield* decodeCatalog(output.toString("utf8"));
  },
  Effect.timeout("11 seconds"),
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
);

const { instanceId: _nativeAuthInstanceId, ...nativeAuthFields } = ProviderAuthState.fields;
const NativeAuthState = Schema.Struct({
  ...nativeAuthFields,
  signedIn: Schema.optionalKey(Schema.Boolean),
  email: Schema.optionalKey(Schema.String),
});

const nativeAuthRequest = Effect.fn("QuotientDriver.nativeAuthRequest")(
  function* (
    config: QuotientSettings,
    native: QuotientNativeProvider,
    instanceId: ProviderInstanceId,
    input: {
      readonly action: "status" | "start" | "complete" | "cancel" | "logout";
      readonly owner: string;
      readonly flowId?: string;
      readonly code?: string;
    },
  ) {
    return yield* Effect.gen(function* () {
      const { url, token } = yield* Effect.tryPromise({
        try: () => readConnection(config),
        catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
      });
      const request = yield* HttpClientRequest.post(
        `${url}/settings/native-auth/${native.provider}`,
      ).pipe(
        HttpClientRequest.setHeader("Authorization", `Bearer ${token}`),
        HttpClientRequest.bodyJson({ ...input, instance: instanceId }),
      );
      return yield* HttpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(NativeAuthState)),
      );
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- HTTP and decoding errors can carry the login code or private sign-in link.
          new ProviderSetupError({
            instanceId,
            operation: input.action,
            detail:
              input.action === "complete"
                ? "Could not submit the sign-in code. Check the code or start sign-in again."
                : `Could not reach ${native.label} sign-in. Check the Quotient core and retry.`,
          }),
      ),
    );
  },
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
);

const create = Effect.fn("QuotientDriver.create")(function* (
  input: ProviderDriverCreateInput<unknown>,
  native?: QuotientNativeProvider,
) {
  const { instanceId, accentColor, enabled } = input;
  const displayName = input.displayName ?? native?.label;
  const driver = native?.driverKind ?? DRIVER;
  // Direct providers share the core connection provisioned by the trusted launcher.
  const launcher = yield* HostProcess.Environment;
  const config = native
    ? decodeSettings({
        connectionFile: launcher.T3CODE_HOME && NodePath.join(launcher.T3CODE_HOME, "bridge.json"),
        cliPath: launcher.QUOTIENT_BRIDGE_CLI_PATH,
        nodePath: launcher.QUOTIENT_BRIDGE_NODE_PATH,
      })
    : decodeSettings(input.config);
  const nativeModel = native ? decodeNativeSettings(input.config).model : undefined;
  const registration = native
    ? {
        provider: native.provider,
        instance: instanceId,
        ...(nativeModel ? { model: nativeModel } : {}),
      }
    : undefined;
  const identity = defaultProviderContinuationIdentity({ driverKind: driver, instanceId });
  const snapshot = (
    checkedAt: string,
    data?: typeof Catalog.Type,
    message?: string,
    usageAccess = false,
    login?: typeof NativeAuthState.Type,
  ): ServerProvider => {
    const signedIn = login?.signedIn;
    const available = (data?.models ?? []).filter((model) => model.can_orchestrate);
    const visible = available.filter((model) =>
      native
        ? model.provider === native.provider &&
          (data?.instance?.models.includes(model.id) ?? true)
        : model.id === ORCHESTRATOR,
    );
    const defaultModel =
      visible.find((model) => nativeModel && model.model === nativeModel) ?? visible[0];
    const direct = available.filter((model) => model.id !== ORCHESTRATOR);
    const account = data?.instance?.account;
    const coordinators = (data?.models ?? [])
      .filter(
        (model) =>
          model.id === data?.orchestratorModel || model.id === data?.backupOrchestratorModel,
      )
      .map((model) => model.provider);
    // Sign-ins that can lift a limit of these chats: of this login, or of any account the
    // Orchestrator can move to.
    const signedInAt = Math.max(
      0,
      ...Object.entries(data?.signedInAt ?? {}).flatMap(([subscription, at]) =>
        (
          native
            ? subscription === (account ? `${native.provider}/${account}` : native.provider)
            : coordinators.includes(subscription.split("/")[0]!)
        )
          ? [at]
          : [],
      ),
    );
    const modelName = (model: (typeof available)[number]) => {
      if (!model.account || native) return model.name ?? model.id;
      const owner = data?.emails?.[`${model.provider}/${model.account}`] ?? model.account;
      return `${model.name ?? model.id} (${owner})`;
    };
    return {
      instanceId,
      driver,
      ...(displayName ? { displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      continuation: { groupKey: identity.continuationKey },
      enabled,
      installed: data !== undefined,
      version: null,
      status: !enabled ? "disabled" : data && !message ? "ready" : "error",
      auth: {
        status: signedIn === undefined ? "unknown" : signedIn ? "authenticated" : "unauthenticated",
        ...(signedIn && login?.email ? { email: login.email } : {}),
        // The first entry has the core's own login, which the Orchestrator uses too.
        ...(native ? { canLogout: signedIn === true && account != null } : {}),
      },
      ...(signedInAt > 0
        ? { signedInAt: DateTime.formatIso(DateTime.makeUnsafe(signedInAt)) }
        : {}),
      checkedAt,
      ...(message ? { message } : {}),
      supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      supportsConversationRollback: false,
      supportsTextGeneration: !native,
      ...(!native && data?.orchestratorModel ? { orchestratorModel: data.orchestratorModel } : {}),
      ...(!native && data?.orchestratorModel && data.backupOrchestratorModel !== undefined
        ? {
            backupOrchestratorModel: data.backupOrchestratorModel,
            backupOrchestratorSharesAccount: data.backupSharesAccount ?? false,
          }
        : {}),
      ...(!native && data
        ? {
            textGenerationModels: direct.map((model) => ({
              slug: model.id,
              name: modelName(model),
              isCustom: false,
              capabilities: null,
            })),
          }
        : {}),
      reportsContextWindow: false,
      setup: { canAuthenticate: signedIn !== undefined, canInstall: false },
      models: visible.map((model) => ({
        slug: model.id,
        name: modelName(model),
        isCustom: false,
        isDefault: model === defaultModel,
        capabilities: model.orchestrator_modes
          ? {
              optionDescriptors: [
                {
                  id: "orchestrator-mode",
                  label: "Orchestration",
                  type: "select" as const,
                  currentValue: "efficient",
                  options: model.orchestrator_modes.map((mode) => ({
                    id: mode,
                    label: mode === "fast" ? "Fast" : "Efficient",
                    isDefault: mode === "efficient",
                  })),
                },
              ],
            }
          : null,
        supportsTextGeneration: false,
      })),
      slashCommands: native ? [] : [COMPACT_SLASH_COMMAND],
      skills: [],
      ...(data
        ? {
            usageLimits: usageAccess
              ? quotientUsageLimits(native ? { ...data, models: visible } : data, checkedAt)
              : { checkedAt, windows: [], needsUsageAccess: true },
          }
        : {}),
    };
  };
  const current = yield* SubscriptionRef.make(
    snapshot(
      DateTime.formatIso(yield* DateTime.now),
      undefined,
      enabled ? "Checking Quotient core" : undefined,
    ),
  );
  const settingsLock = yield* Semaphore.make(1);
  let lastCatalog: typeof Catalog.Type | undefined;
  const refresh = enabled
    ? settingsLock.withPermit(
        Effect.gen(function* () {
          const usageAccess = yield* input.usageAccess ?? Effect.succeed(false);
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          const login = native
            ? yield* nativeAuthRequest(config, native, instanceId, {
                action: "status",
                owner: "",
              }).pipe(Effect.option)
            : Option.none();
          const loginState = Option.getOrUndefined(login);
          const value = yield* catalog(
            config,
            registration &&
              usageAccess &&
              (native?.provider === "claude" || native?.provider === "codex")
              ? { ...registration, readUsage: true }
              : registration,
          ).pipe(
            Effect.map((data) => {
              lastCatalog = data;
              return snapshot(checkedAt, data, undefined, usageAccess, loginState);
            }),
            Effect.orElseSucceed(() => {
              const message = native
                ? `Could not refresh ${native.label} from the Quotient core`
                : "Quotient core is unavailable or its connection is invalid";
              // Keep a previously discovered list during a transient core or provider failure.
              return snapshot(checkedAt, lastCatalog, message, usageAccess, loginState);
            }),
          );
          yield* SubscriptionRef.set(current, value);
          return value;
        }),
      )
    : SubscriptionRef.get(current);
  yield* refresh;
  if (enabled) {
    // Publish models discovered after startup even while the model picker stays open.
    yield* Effect.forever(
      Effect.suspend(() => {
        const pending = lastCatalog?.pendingNativeModels;
        const waiting = pending?.some(
          (subscription) => !native || subscription.split("/")[0] === native.provider,
        );
        return Effect.sleep(waiting ? "2 seconds" : "1 minute").pipe(Effect.andThen(refresh));
      }),
    ).pipe(Effect.forkScoped);
  }
  const auth =
    enabled && native
      ? yield* ProviderAuthFlow.make({
          instanceId,
          credentialBinding: {
            owner: "provider",
            key: `quotient:${config.connectionFile}:${native.provider}:${instanceId}`,
          },
          defaultMethodId: "subscription",
          methods: Effect.succeed([
            {
              id: "subscription",
              name:
                native.provider === "codex" ? "Sign in with ChatGPT" : `Sign in to ${native.label}`,
              description: null,
              type: "agent",
            },
          ]),
          timeoutMs: 600_000,
          authenticate: Effect.fn("QuotientDriver.authenticate")(function* (_method, context) {
            const owner = context.flowId;
            const request = (input: Omit<Parameters<typeof nativeAuthRequest>[3], "owner">) =>
              nativeAuthRequest(config, native, instanceId, { ...input, owner });
            let state = yield* request({ action: "start" });
            const flowId = state.flowId;
            if (!flowId)
              return yield* new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Quotient did not start a sign-in session.",
              });
            yield* Effect.addFinalizer(() =>
              request({ action: "cancel", flowId }).pipe(Effect.ignore),
            );
            let phase: ProviderAuthState["phase"] | undefined;
            while (
              state.phase === "starting" ||
              state.phase === "waiting" ||
              state.phase === "verifying"
            ) {
              if (state.phase !== phase) {
                phase = state.phase;
                if (state.interaction) {
                  const interaction = { ...state.interaction, id: owner };
                  yield* context.setInteraction(
                    interaction,
                    undefined,
                    interaction.type === "browser" && interaction.acceptsCallback
                      ? (code) =>
                          request({ action: "complete", flowId, code: code.trim() }).pipe(
                            Effect.asVoid,
                          )
                      : undefined,
                  );
                } else if (phase === "verifying") yield* context.verifying;
              }
              yield* Effect.sleep("1 second");
              state = yield* request({ action: "status" });
            }
            if (state.phase !== "succeeded")
              return yield* new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: state.message ?? "Sign-in did not finish. Start again.",
              });
            yield* refresh;
          }),
          logout: Effect.suspend(() =>
            lastCatalog?.instance?.account == null
              ? Effect.fail(
                  new ProviderSetupError({
                    instanceId,
                    operation: "logout",
                    detail: "Sign out using the provider CLI on the Quotient core server.",
                  }),
                )
              : nativeAuthRequest(config, native, instanceId, { action: "logout", owner: "" }).pipe(
                  Effect.andThen(refresh),
                  Effect.asVoid,
                ),
          ),
        })
      : undefined;
  const orchestrationAdapter = yield* makeLazyProviderAdapter({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(QuotientCapabilities),
    planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
    loadModule: () => import("@t3tools/provider-acp/server/adapter"),
    create: Effect.fn("QuotientDriver.createAdapter")(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      return yield* makeAcpAdapter({
        instanceId,
        selfInvocation,
        clientTerminals: { shellCommands: false },
        flavor: {
          ...makeQuotientFlavor(driver),
          makeRuntime: (runtime) =>
            AcpSessionRuntime.make({
              ...quotientRuntimeInput(runtime),
              authenticateOnAuthRequired: false,
              spawn: {
                command: config.nodePath,
                args: [
                  config.cliPath,
                  "acp",
                  "--connection",
                  config.connectionFile,
                  "--provider",
                  native?.provider ?? "orchestrator",
                ],
                env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
                extendEnv: false,
              },
            }),
        },
      });
    }),
  });
  const unavailable = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Accountable Quotient text generation is not available",
      }),
    );
  const setOrchestratorModel = Effect.fn("QuotientDriver.setOrchestratorModel")(
    function* (model: string | null, backup?: boolean) {
      const currentProvider = yield* SubscriptionRef.get(current);
      const configured =
        model !== null &&
        currentProvider.textGenerationModels?.some((candidate) => candidate.slug === model);
      if (
        !currentProvider.orchestratorModel ||
        (backup
          ? currentProvider.backupOrchestratorModel === undefined || (model !== null && !configured)
          : !configured)
      ) {
        return yield* new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Select a configured model for the Orchestrator.",
        });
      }
      const connection = yield* Effect.tryPromise({
        try: () => readConnection(config),
        catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
      });
      const request = yield* HttpClientRequest.patch(
        `${connection.url}/settings/orchestrator`,
      ).pipe(
        HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`),
        HttpClientRequest.bodyJson(backup ? { backup: model } : { model }),
      );
      const response = yield* HttpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );
      const saved = yield* Effect.flatMap(response.json, decodeOrchestratorModel);
      yield* SubscriptionRef.update(current, (previous) => ({
        ...previous,
        orchestratorModel: saved.model,
        ...(saved.backup !== undefined
          ? {
              backupOrchestratorModel: saved.backup,
              backupOrchestratorSharesAccount: saved.backupSharesAccount ?? false,
            }
          : {}),
      }));
    },
    Effect.timeout("4 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((cause) =>
      isProviderDriverError(cause)
        ? cause
        : new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not save the Orchestrator model.",
            cause,
          }),
    ),
    settingsLock.withPermit,
  );
  const readQuotientUsageDashboard = Effect.fn("QuotientDriver.readQuotientUsageDashboard")(
    function* (window: QuotientUsageWindow) {
      if (!(yield* input.usageAccess ?? Effect.succeed(false))) {
        return yield* new UsageReadError({
          reason: "scanFailed",
          detail: "Usage access is disabled for this Quotient instance.",
        });
      }
      const range = dashboardRange(window);
      if (!range || range.to <= range.from) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Choose a valid usage window.",
        });
      }
      const connection = yield* Effect.tryPromise({
        try: () => readConnection(config),
        catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
      });
      const response = yield* HttpClient.execute(
        HttpClientRequest.get(
          `${connection.url}/usage/dashboard?from=${range.from}&to=${range.to}`,
        ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`)),
      ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      return yield* response.text.pipe(Effect.flatMap(decodeUsageDashboard));
    },
    Effect.timeout("5 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((cause) =>
      isUsageReadError(cause)
        ? cause
        : new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read the Quotient usage dashboard.",
            cause,
          }),
    ),
  );
  const readQuotientWorkspaceUsage = Effect.fn("QuotientDriver.readQuotientWorkspaceUsage")(
    function* (window: QuotientUsageWindow, since: number) {
      if (!(yield* input.usageAccess ?? Effect.succeed(false))) {
        return yield* new UsageReadError({
          reason: "scanFailed",
          detail: "Usage access is disabled for this Quotient instance.",
        });
      }
      const range = dashboardRange(window);
      if (!range || range.to <= range.from) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Choose a valid usage window.",
        });
      }
      const connection = yield* Effect.tryPromise({
        try: () => readConnection(config),
        catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
      });
      // The page's totals drop history older than the retention setting, so this does too.
      const from = Math.min(Math.max(range.from, Math.ceil(since)), range.to - 1);
      const response = yield* HttpClient.execute(
        HttpClientRequest.get(`${connection.url}/project-usage?from=${from}&to=${range.to}`).pipe(
          HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`),
        ),
      );
      if (response.status === 404) return null;
      const ok = yield* HttpClientResponse.filterStatusOk(response);
      return yield* ok.text.pipe(Effect.flatMap(decodeWorkspaceUsage));
    },
    Effect.timeout("10 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((cause) =>
      isUsageReadError(cause)
        ? cause
        : new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read usage by project from the Quotient core.",
            cause,
          }),
    ),
  );
  const cheatSheetRequest = Effect.fn("QuotientDriver.cheatSheetRequest")(function* (
    change: ModelCheatSheetAction | null,
  ) {
    const connection = yield* Effect.tryPromise({
      try: () => readConnection(config),
      catch: () => new ModelCheatSheetError({ detail: "Invalid private connection" }),
    });
    const request =
      change === null
        ? HttpClientRequest.get(`${connection.url}/cheatsheet`)
        : yield* HttpClientRequest.post(`${connection.url}/cheatsheet/actions`).pipe(
            HttpClientRequest.bodyJson(change),
          );
    const response = yield* HttpClient.execute(
      request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`)),
    );
    const body = yield* response.text;
    if (response.status < 200 || response.status >= 300) {
      return yield* new ModelCheatSheetError({
        detail: coreErrorDetail(
          body,
          change === null
            ? "Could not read the model cheat sheet."
            : "Quotient could not apply this change.",
        ),
      });
    }
    return body;
  });
  const readModelCheatSheet = Effect.fn("QuotientDriver.readModelCheatSheet")(
    function* () {
      return yield* cheatSheetRequest(null).pipe(Effect.flatMap(decodeCheatSheet));
    },
    Effect.timeout("8 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((cause) =>
      isModelCheatSheetError(cause)
        ? cause
        : new ModelCheatSheetError({ detail: "Could not read the model cheat sheet." }),
    ),
  );
  const updateModelCheatSheet = Effect.fn("QuotientDriver.updateModelCheatSheet")(
    function* (change: ModelCheatSheetAction) {
      yield* cheatSheetRequest(change);
    },
    Effect.timeout("15 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError((cause) =>
      isModelCheatSheetError(cause)
        ? cause
        : new ModelCheatSheetError({ detail: "Quotient could not apply this change." }),
    ),
  );
  const promptingRequest = Effect.fn("QuotientDriver.promptingRequest")(function* (
    path: string,
    change: PromptingAction | null,
    fallback: string,
  ) {
    const connection = yield* Effect.tryPromise({
      try: () => readConnection(config),
      catch: () => new PromptingError({ detail: "Invalid private connection" }),
    });
    const request =
      change === null
        ? HttpClientRequest.get(`${connection.url}${path}`)
        : yield* HttpClientRequest.post(`${connection.url}${path}`).pipe(
            HttpClientRequest.bodyJson(change),
          );
    const response = yield* HttpClient.execute(
      request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`)),
    );
    const body = yield* response.text;
    if (response.status < 200 || response.status >= 300) {
      return yield* new PromptingError({ detail: coreErrorDetail(body, fallback) });
    }
    return body;
  });
  const promptingCall = <A, E, R>(effect: Effect.Effect<A, E, R>, fallback: string) =>
    effect.pipe(
      Effect.timeout("8 seconds"),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError((cause) =>
        isPromptingError(cause) ? cause : new PromptingError({ detail: fallback }),
      ),
    );
  const readFailure = "Could not read the prompting guides.";
  const readPrompting = () =>
    promptingCall(
      promptingRequest("/prompting", null, readFailure).pipe(Effect.flatMap(decodePrompting)),
      readFailure,
    );
  const readDelegationBriefs = (filter: DelegationBriefFilter) => {
    const query = new URLSearchParams(
      Object.entries(filter).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ).toString();
    return promptingCall(
      promptingRequest(`/prompting/briefs${query ? `?${query}` : ""}`, null, readFailure).pipe(
        Effect.flatMap(decodeBriefPage),
      ),
      readFailure,
    );
  };
  const readPromptGuideVersions = (target: PromptGuideTarget) =>
    promptingCall(
      promptingRequest(
        `/prompting/versions?target=${encodeURIComponent(JSON.stringify(target))}`,
        null,
        readFailure,
      ).pipe(Effect.flatMap(decodeGuideVersions)),
      readFailure,
    );
  const updateFailure = "Quotient could not apply this change.";
  const updatePrompting = (change: PromptingAction) =>
    promptingCall(
      promptingRequest("/prompting/actions", change, updateFailure).pipe(Effect.asVoid),
      updateFailure,
    );
  const settingsRequest = Effect.fn("QuotientDriver.settingsRequest")(function* (
    build: (url: string) => ReturnType<typeof settingsBody>,
    fallback: string,
    /** Said instead when the core is too old to have the endpoint. */
    missing?: string,
  ) {
    const connection = yield* Effect.tryPromise({
      try: () => readConnection(config),
      catch: () => new QuotientSettingsError({ detail: "Invalid private connection" }),
    });
    const request = yield* build(connection.url);
    const response = yield* HttpClient.execute(
      request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`)),
    );
    const body = yield* response.text;
    if (response.status < 200 || response.status >= 300) {
      return yield* new QuotientSettingsError({
        detail:
          response.status === 404 && missing !== undefined
            ? missing
            : coreErrorDetail(body, fallback),
      });
    }
    return body;
  });
  const settingsCall = <A>(
    build: Parameters<typeof settingsRequest>[0],
    decode: (body: string) => Effect.Effect<A, Schema.SchemaError>,
    fallback: string,
    missing?: string,
    timeout: Duration.Input = "20 seconds",
  ) =>
    settingsRequest(build, fallback, missing).pipe(
      Effect.flatMap(decode),
      Effect.timeout(timeout),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError((cause) =>
        isQuotientSettingsError(cause) ? cause : new QuotientSettingsError({ detail: fallback }),
      ),
    );
  const readQuotientSettings = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/values`)),
      decodeQuotientSettings,
      "Could not read the Quotient settings.",
    );
  const updateQuotientSettings = (change: QuotientSettingsChange) =>
    settingsCall(
      (url) =>
        change.action === "reset"
          ? Effect.succeed(HttpClientRequest.delete(`${url}/settings/values`))
          : settingsBody(HttpClientRequest.put(`${url}/settings/values`), change.values),
      decodeQuotientSettings,
      "Quotient could not save these settings.",
    );
  const readQuotientGitHub = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/github`)),
      decodeQuotientGitHub,
      "Could not read the GitHub sign-in.",
    );
  const updateQuotientGitHub = (action: QuotientGitHubAction) =>
    settingsCall(
      (url) => settingsBody(HttpClientRequest.post(`${url}/settings/github`), { action }),
      decodeQuotientGitHub,
      "Quotient could not change the GitHub sign-in.",
    );
  const noNetworkSettings = "Update the Quotient server to manage network access.";
  const readQuotientNetwork = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/network`)),
      decodeQuotientNetwork,
      "Could not read the network access settings.",
      noNetworkSettings,
    );
  const updateQuotientNetwork = (change: QuotientNetworkChange) =>
    settingsCall(
      (url) => settingsBody(HttpClientRequest.put(`${url}/settings/network`), change),
      decodeQuotientNetwork,
      "Quotient could not save the network access.",
      noNetworkSettings,
    );
  const noBackups = "Update the Quotient server to manage backups.";
  const readQuotientBackup = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/backup`)),
      decodeQuotientBackup,
      "Could not read the backup status.",
      noBackups,
    );
  const updateQuotientBackup = (change: QuotientBackupChange) =>
    settingsCall(
      (url) => settingsBody(HttpClientRequest.post(`${url}/settings/backup`), change),
      decodeQuotientBackup,
      "Quotient could not change the backups.",
      // A change can answer 404 for an unknown computer, so the core's words are kept.
      undefined,
    );
  const reportQuotientClaudeEntries = (list: QuotientClaudeEntries) =>
    settingsCall(
      (url) =>
        settingsBody(HttpClientRequest.post(`${url}/settings/native-accounts`), {
          provider: "claude",
          ...list,
        }),
      () => Effect.void,
      "Quotient could not check for deleted Claude accounts.",
    );
  const noLinkedEnvironments = "Update the Quotient server to link environments.";
  const readQuotientEnvironments = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/environments`)),
      decodeQuotientEnvironments,
      "Could not read the linked environments.",
      noLinkedEnvironments,
    );
  const updateQuotientEnvironments = (change: QuotientEnvironmentsChange) =>
    settingsCall(
      (url) => settingsBody(HttpClientRequest.post(`${url}/settings/environments`), change),
      decodeQuotientEnvironments,
      "Quotient could not change the linked environments.",
      // A change can answer 404 for an unknown environment or task, so the core's words are kept.
      undefined,
      // Pairing waits for the other computer to answer through the relay.
      change.action === "accept" ? "60 seconds" : undefined,
    );
  const noProjectMemory = "Update the Quotient server to manage project notes.";
  const readQuotientMemory = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/memory`)),
      decodeQuotientMemory,
      "Could not read the project notes.",
      noProjectMemory,
    );
  const updateQuotientMemory = (change: QuotientMemoryChange) =>
    settingsCall(
      (url) => settingsBody(HttpClientRequest.put(`${url}/settings/memory`), change),
      decodeQuotientMemory,
      "Quotient could not save this note.",
      noProjectMemory,
    );
  const noUsageData = "Update the Quotient server to manage usage data.";
  const readQuotientUsageData = () =>
    settingsCall(
      (url) => Effect.succeed(HttpClientRequest.get(`${url}/settings/usage-data`)),
      decodeQuotientUsageData,
      "Could not read the usage data.",
      noUsageData,
    );
  const updateQuotientUsageData = (change: QuotientUsageDataChange) =>
    settingsCall(
      (url) => settingsBody(HttpClientRequest.put(`${url}/settings/usage-data`), change),
      decodeQuotientUsageData,
      "Quotient could not reset the usage data.",
      noUsageData,
    );
  // An older core has no such endpoint; the app then shows nothing.
  const readQuotientChatUsage = (chatId: string) =>
    CORE_CHAT_ID.test(chatId)
      ? settingsCall(
          (url) => Effect.succeed(HttpClientRequest.get(`${url}/chats/${chatId}/usage`)),
          decodeQuotientChatUsage,
          "Could not read this chat's usage.",
        ).pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(null);
  const generate = Effect.fn("QuotientDriver.generate")(
    function* (
      input: { cwd: string; modelSelection: ModelSelection },
      prompt: string,
      operation: string,
    ) {
      if (!enabled)
        return yield* new TextGenerationError({ operation, detail: "Quotient is disabled" });
      if (Object.keys(input.modelSelection.options ?? {}).length > 0)
        return yield* new TextGenerationError({
          operation,
          detail: "Quotient auxiliary model options are not supported",
        });
      const connection = yield* Effect.tryPromise({
        try: () => readConnection(config),
        catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
      });
      const request = yield* HttpClientRequest.post(`${connection.url}/generate`).pipe(
        HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`),
        HttpClientRequest.bodyJson({
          ...(operation === "transcription" ? {} : { workspace: input.cwd }),
          model: input.modelSelection.model,
          prompt,
          operation,
        }),
      );
      const response = yield* HttpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );
      const output = yield* response.stream.pipe(
        Stream.runFoldEffect(
          (): Buffer => Buffer.alloc(0),
          (previous, chunk) =>
            previous.length + chunk.length > 2 * 1024 * 1024
              ? Effect.fail(
                  new QuotientConnectionError({ detail: "Generation response exceeds its limit" }),
                )
              : Effect.succeed(Buffer.concat([previous, chunk])),
        ),
      );
      const result = yield* decodeGeneration(output.toString("utf8"));
      if (result.status !== "ok")
        return yield* new TextGenerationError({
          operation,
          detail: `Quotient generation ended: ${result.status}`,
        });
      return result.text;
    },
    Effect.timeout("120 seconds"),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: "generate",
          detail: "Quotient auxiliary generation failed; inspect its recorded core turn",
          cause,
        }),
    ),
  );
  const textGeneration: ProviderTextGeneration = {
    generateTranscriptionPostProcessing: (input) =>
      generate(
        input,
        `Return JSON with key transcription. Post-process the supplied transcription using these instructions, without doing the described work:\n${input.prompt}`,
        "transcription",
      ).pipe(
        Effect.flatMap(decodeTranscription),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              cause,
              operation: "generateTranscriptionPostProcessing",
              detail: "Quotient transcription post-processing failed",
            }),
        ),
      ),
    generateCommitMessage: (input) =>
      generate(input, buildCommitMessagePrompt(input).prompt, "commit").pipe(
        Effect.flatMap(decodeCommit),
        Effect.map((result) => ({
          subject: sanitizeCommitSubject(result.subject),
          body: result.body.trim(),
          ...(result.branch === undefined
            ? {}
            : { branch: sanitizeFeatureBranchName(result.branch) }),
        })),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              cause,
              operation: "generateCommitMessage",
              detail: "Quotient commit-message generation failed",
            }),
        ),
      ),
    generatePrContent: (input) =>
      generate(input, buildPrContentPrompt(input).prompt, "pr").pipe(
        Effect.flatMap(decodePr),
        Effect.map((result) => ({
          title: sanitizePrTitle(result.title),
          body: result.body.trim(),
        })),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              cause,
              operation: "generatePrContent",
              detail: "Quotient PR-content generation failed",
            }),
        ),
      ),
    generateBranchName: (input) =>
      input.attachments?.length
        ? unavailable("generateBranchName")
        : generate(input, buildBranchNamePrompt(input).prompt, "branch").pipe(
            Effect.flatMap(decodeBranch),
            Effect.map((result) => ({
              branch: formatGeneratedBranchName(result.branch, input.naming),
            })),
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  cause,
                  operation: "generateBranchName",
                  detail: "Quotient branch-name generation failed",
                }),
            ),
          ),
    generateThreadTitle: (input) =>
      input.attachments?.length
        ? unavailable("generateThreadTitle")
        : generate(input, buildThreadTitlePrompt(input).prompt, "title").pipe(
            Effect.flatMap(decodeTitle),
            Effect.flatMap((result) =>
              Effect.gen(function* () {
                const title = yield* generatedThreadTitle(result.title);
                return { ...result, title };
              }),
            ),
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  cause,
                  operation: "generateThreadTitle",
                  detail: "Quotient title generation failed",
                }),
            ),
          ),
    generateReviewGuide: () => unavailable("generateReviewGuide"),
  };
  return {
    instanceId,
    driverKind: driver,
    continuationIdentity: identity,
    displayName,
    accentColor,
    enabled,
    orchestrationAdapter,
    textGeneration,
    ...(auth ? { auth } : {}),
    ...(enabled && !native
      ? {
          setOrchestratorModel,
          readQuotientUsageDashboard,
          readQuotientWorkspaceUsage,
          readModelCheatSheet,
          updateModelCheatSheet,
          readPrompting,
          readDelegationBriefs,
          readPromptGuideVersions,
          updatePrompting,
          readQuotientSettings,
          updateQuotientSettings,
          readQuotientGitHub,
          updateQuotientGitHub,
          readQuotientNetwork,
          updateQuotientNetwork,
          readQuotientEnvironments,
          updateQuotientEnvironments,
          readQuotientBackup,
          updateQuotientBackup,
          reportQuotientClaudeEntries,
          readQuotientMemory,
          updateQuotientMemory,
          readQuotientChatUsage,
          readQuotientUsageData,
          updateQuotientUsageData,
        }
      : {}),
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed({ provider: driver, packageName: null, update: null }),
      getSnapshot: SubscriptionRef.get(current),
      refresh,
      streamChanges: SubscriptionRef.changes(current),
      applyUsageLimits: Effect.fn("QuotientDriver.applyUsageLimits")(function* (
        update: ProviderUsageLimitsReport,
      ) {
        const allowed = yield* input.usageAccess ?? Effect.succeed(false);
        yield* SubscriptionRef.update(current, (previous) => {
          if (
            allowed &&
            previous.usageLimits &&
            Date.parse(update.checkedAt) < Date.parse(previous.usageLimits.checkedAt)
          )
            return previous;
          const usageLimits =
            !allowed || update.needsUsageAccess
              ? { checkedAt: update.checkedAt, windows: [], needsUsageAccess: true as const }
              : update.complete
                ? makeUsageLimits(update)
                : applyUsageLimitsUpdate({
                    previous: previous.usageLimits,
                    update,
                    checkedAt: update.checkedAt,
                  });
          return {
            ...previous,
            usageLimits,
            auth: {
              status: previous.auth.status,
              ...(previous.auth.canLogout !== undefined
                ? { canLogout: previous.auth.canLogout }
                : {}),
              ...(allowed && !update.needsUsageAccess && (update.authLabel ?? previous.auth.label)
                ? { label: update.authLabel ?? previous.auth.label }
                : {}),
            },
          };
        });
      }),
    },
  };
});

export type QuotientDriverEnv = Effect.Services<ReturnType<typeof create>>;
const providerDriver = <Settings>(
  configSchema: Schema.Codec<Settings, unknown>,
  defaultConfig: () => Settings,
  native?: QuotientNativeProvider,
): ProviderDriver<Settings, QuotientDriverEnv> => ({
  driverKind: native?.driverKind ?? DRIVER,
  metadata: {
    displayName: native?.label ?? "Quotient",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema,
  defaultConfig,
  create: (input) =>
    create(input, native).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: native?.driverKind ?? DRIVER,
            instanceId: input.instanceId,
            detail: "Could not create Quotient provider",
            cause,
          }),
      ),
    ),
});

const CoreUsage = Schema.Struct({
  source: Schema.NonEmptyString,
  records: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      model: Schema.String,
      session: Schema.String,
      ts: Schema.Number,
      input: Schema.Number,
      output: Schema.Number,
      cacheRead: Schema.Number,
      cacheWrite: Schema.Number,
    }),
  ),
});
const decodeCoreUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CoreUsage));
const isUsageProvider = Schema.is(UsageProviderKind);

/** One source per provider; the database's own identity keeps a core reached twice from counting twice. */
export function coreUsageScans(usage: typeof CoreUsage.Type): ReadonlyArray<ProviderUsageScan> {
  const byProvider = new Map<UsageProviderKind, UsageRecord[]>();
  for (const row of usage.records) {
    if (!isUsageProvider(row.provider)) continue;
    const records = byProvider.get(row.provider) ?? [];
    byProvider.set(row.provider, records);
    records.push({
      provider: row.provider,
      timestampMs: row.ts,
      model: row.model,
      sessionId: row.session,
      totals: {
        uncachedInputTokens: row.input,
        cachedInputTokens: row.cacheRead,
        cacheCreationTokens: row.cacheWrite,
        outputTokens: row.output,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      // Each row sums a turn's many requests. Their count is unknown, so long-context prices, which
      // apply per request, must never be triggered by the sum.
      modelCalls: Number.MAX_SAFE_INTEGER,
      dedupeKey: null,
    });
  }
  return [...byProvider].map(([provider, records]) => ({
    provider,
    dir: `quotient/${usage.source}`,
    hostId: "quotient",
    volumeId: usage.source,
    status: "ok" as const,
    files: [{ path: `quotient/${usage.source}/${provider}`, records }],
  }));
}

const readCoreUsage = Effect.fn("QuotientDriver.readCoreUsage")(
  function* (config: QuotientSettings | undefined, from: number) {
    const connection = yield* Effect.tryPromise({
      try: () => readConnection(config ?? decodeSettings({})),
      catch: () => new QuotientConnectionError({ detail: "Invalid private connection" }),
    });
    const to = (yield* Clock.currentTimeMillis) + 1;
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(
        `${connection.url}/usage/records?from=${Math.min(from, to - 1)}&to=${to}`,
      ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${connection.token}`)),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    return yield* response.text.pipe(Effect.flatMap(decodeCoreUsage));
  },
  Effect.timeout("10 seconds"),
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
);

/** The CLIs run in the core, so their history is in its database and not in files T3 can scan. */
const quotientUsage: ProviderUsageReader<QuotientSettings, never> = {
  kind: "scan",
  provider: "claude",
  scan: Effect.fn("QuotientDriver.scanUsage")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
  }) {
    const from = Math.max(0, Math.floor(windowStartMs), Math.ceil(retentionCutoffMs));
    const reads = yield* Effect.forEach(instances, (instance) =>
      readCoreUsage(instance.config, from).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read usage from the Quotient core", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
    );
    const cores = new Map(reads.flatMap((read) => (read ? [[read.source, read] as const] : [])));
    const scans = [...cores.values()].flatMap(coreUsageScans);
    if (!reads.includes(null)) return scans;
    const failed = QuotientNativeProviders.map(
      ({ provider }): ProviderUsageScan => ({
        provider,
        dir: "quotient/unreachable",
        hostId: "quotient",
        volumeId: "unreachable",
        status: "failed",
        message: "Could not read usage from the Quotient core.",
        files: [],
      }),
    );
    return [...scans, ...failed];
  }),
};

export const QuotientDriver: ProviderDriver<QuotientSettings, QuotientDriverEnv> = {
  ...providerDriver(QuotientSettings, () => decodeSettings({})),
  usage: quotientUsage,
};
export const QuotientNativeDrivers = QuotientNativeProviders.map((native) =>
  providerDriver(QuotientNativeSettings, () => decodeNativeSettings({}), native),
);
