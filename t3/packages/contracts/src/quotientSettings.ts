import * as Schema from "effect/Schema";

const Int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

/** Behaviour the Quotient core lets the operator tune; deployment wiring stays in quotient.yaml. */
export const QuotientSettingsValues = Schema.Struct({
  auto_model_research: Schema.optionalKey(Schema.Boolean),
  budget: Schema.Struct({
    max_tokens: Int(100, 100_000_000),
    max_delegations: Int(0, 10),
    timeout_ms: Int(1000, 3_600_000),
    max_tool_calls: Int(1, 1000),
  }),
  quota: Schema.Struct({
    step_percent: Int(1, 100),
    switch_percent: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
    budget_thresholds: Schema.Array(Int(1, 99)).check(Schema.isMaxLength(5)),
  }),
  parallelism: Schema.Struct({
    enabled: Schema.Boolean,
    max_workers: Int(1, 10),
    native_subagents: Schema.Boolean,
  }),
  workers: Schema.Struct({
    idle_timeout_ms: Int(1000, 3_600_000),
    max_messages: Int(1, 100),
    cpus: Int(1, 64),
    memory_gb: Int(1, 256),
  }),
  permissions: Schema.Struct({
    default_mode: Schema.Literals(["supervised", "auto-edits", "full-access"]),
    approval_timeout_ms: Int(1000, 3_600_000),
  }),
  runtime: Schema.Struct({
    idle_timeout_ms: Int(1000, 3_600_000),
    cpus: Int(1, 64),
    memory_gb: Int(1, 256),
  }),
});
export type QuotientSettingsValues = typeof QuotientSettingsValues.Type;

export const QuotientSettingsView = Schema.Struct({
  values: QuotientSettingsValues,
  /** The starting values from quotient.yaml, restored by reset. */
  defaults: QuotientSettingsValues,
  customized: Schema.Boolean,
});
export type QuotientSettingsView = typeof QuotientSettingsView.Type;

export const QuotientSettingsChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("save"), values: QuotientSettingsValues }),
  Schema.Struct({ action: Schema.Literal("reset") }),
]);
export type QuotientSettingsChange = typeof QuotientSettingsChange.Type;

/** The GitHub CLI sign-in the Quotient core and this server share. */
export const QuotientGitHubView = Schema.Struct({
  installed: Schema.Boolean,
  account: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  signIn: Schema.NullOr(
    Schema.Struct({ userCode: Schema.String, url: Schema.String, expiresAt: Schema.String }),
  ),
});
export type QuotientGitHubView = typeof QuotientGitHubView.Type;

export const QuotientGitHubAction = Schema.Literals(["sign-in", "cancel", "sign-out"]);
export type QuotientGitHubAction = typeof QuotientGitHubAction.Type;

/** Named package sources and custom domains that sandboxed commands may download from. */
const networkAccess = {
  sources: Schema.Array(Schema.String),
  domains: Schema.Array(Schema.String),
};

export const QuotientNetworkView = Schema.Struct({
  /** False while the download gateway is not running; saved access applies once it is. */
  available: Schema.Boolean,
  sources: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      domains: Schema.Array(Schema.String),
    }),
  ),
  global: Schema.Struct(networkAccess),
  /** `project` is a workspace path, or "scratch" for chats without a project. */
  projects: Schema.Array(Schema.Struct({ project: Schema.String, ...networkAccess })),
});
export type QuotientNetworkView = typeof QuotientNetworkView.Type;

/** Replaces one project's access, or the access of all projects when `project` is null. */
export const QuotientNetworkChange = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  ...networkAccess,
});
export type QuotientNetworkChange = typeof QuotientNetworkChange.Type;

/** Another Quotient environment paired with this one, or asked to be. */
export const QuotientLinkedEnvironment = Schema.Struct({
  address: Schema.String,
  name: Schema.String,
  relay: Schema.String,
  online: Schema.Boolean,
  open: Schema.Boolean,
  /** Whether its orchestrator may send work here. */
  allowWork: Schema.Boolean,
});
export type QuotientLinkedEnvironment = typeof QuotientLinkedEnvironment.Type;

export const QuotientRelayState = Schema.Literals([
  "connecting",
  "ready",
  "waiting",
  "replaced",
  "closed",
]);
export type QuotientRelayState = typeof QuotientRelayState.Type;

/** Work this environment received from a paired one. */
export const QuotientLinkedTask = Schema.Struct({
  id: Schema.String,
  address: Schema.String,
  environment: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  model: Schema.String,
  status: Schema.Literals(["running", "ok", "error", "cancelled", "escalated"]),
  startedAt: Schema.Number,
  finishedAt: Schema.NullOr(Schema.Number),
});
export type QuotientLinkedTask = typeof QuotientLinkedTask.Type;

export const QuotientEnvironmentsView = Schema.Struct({
  enabled: Schema.Boolean,
  name: Schema.String,
  relay: Schema.NullOr(Schema.String),
  address: Schema.NullOr(Schema.String),
  relays: Schema.Array(
    Schema.Struct({
      relay: Schema.String,
      state: QuotientRelayState,
      error: Schema.optionalKey(Schema.String),
    }),
  ),
  invitation: Schema.NullOr(
    Schema.Struct({
      /** Epoch milliseconds. */
      expiresAt: Schema.Number,
      /** A secret, sent only in the answer to `invite`. */
      link: Schema.optionalKey(Schema.String),
    }),
  ),
  environments: Schema.Array(QuotientLinkedEnvironment),
  tasks: Schema.Array(QuotientLinkedTask),
});
export type QuotientEnvironmentsView = typeof QuotientEnvironmentsView.Type;

export const QuotientEnvironmentsChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("configure"),
    name: Schema.optionalKey(Schema.String),
    relay: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ action: Schema.Literal("enable"), enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("invite") }),
  Schema.Struct({ action: Schema.Literal("cancel_invitation") }),
  Schema.Struct({ action: Schema.Literal("accept"), link: Schema.String }),
  Schema.Struct({ action: Schema.Literal("forget"), address: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("allow_work"),
    address: Schema.String,
    allowed: Schema.Boolean,
  }),
  Schema.Struct({ action: Schema.Literal("reconnect") }),
  Schema.Struct({ action: Schema.Literal("stop_task"), id: Schema.String }),
]);
export type QuotientEnvironmentsChange = typeof QuotientEnvironmentsChange.Type;

/** What the orchestrator remembers about each project and rereads in every conversation there. */
export const QuotientMemoryView = Schema.Struct({
  /** `project` is a workspace path, or "scratch" for chats without a project. */
  projects: Schema.Array(
    Schema.Struct({
      project: Schema.String,
      notes: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
    }),
  ),
});
export type QuotientMemoryView = typeof QuotientMemoryView.Type;

/** Adds a note when `id` is null, corrects that note otherwise, or deletes it when `text` is null. */
export const QuotientMemoryChange = Schema.Struct({
  project: Schema.String,
  id: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
});
export type QuotientMemoryChange = typeof QuotientMemoryChange.Type;

/** What the quota estimates of each subscription rest on, and when the user restarted them. */
export const QuotientUsageDataView = Schema.Struct({
  subscriptions: Schema.Array(
    Schema.Struct({
      subscription: Schema.String,
      /** Epoch milliseconds; null while the last 30 days count. */
      resetAt: Schema.NullOr(Schema.Number),
      /** Quota readings the estimates use. */
      readings: Schema.Number,
      firstReadingAt: Schema.NullOr(Schema.Number),
      models: Schema.Array(
        Schema.Struct({ model: Schema.String, calls: Schema.Number, tokens: Schema.Number }),
      ),
    }),
  ),
});
export type QuotientUsageDataView = typeof QuotientUsageDataView.Type;

/** Restarts a subscription's estimates now, or lets them use older records again. */
export const QuotientUsageDataChange = Schema.Struct({
  subscription: Schema.String,
  reset: Schema.Boolean,
});
export type QuotientUsageDataChange = typeof QuotientUsageDataChange.Type;

/** Backups of the server, and the encrypted copy on a paired computer. Times are epoch milliseconds. */
export const QuotientBackupView = Schema.Struct({
  /** Whether the server's backup service is running. */
  available: Schema.Boolean,
  running: Schema.Boolean,
  lastSuccessAt: Schema.NullOr(Schema.Number),
  size: Schema.NullOr(Schema.Number),
  lastFailure: Schema.NullOr(Schema.Struct({ at: Schema.Number, error: Schema.String })),
  /** Null while backups stay on the server only. */
  offsite: Schema.NullOr(
    Schema.Struct({
      address: Schema.String,
      name: Schema.String,
      state: Schema.Literals(["preparing", "waiting", "sending", "sent", "failed"]),
      /** Percent sent. */
      progress: Schema.NullOr(Schema.Number),
      sentAt: Schema.NullOr(Schema.Number),
      size: Schema.NullOr(Schema.Number),
      error: Schema.NullOr(Schema.String),
    }),
  ),
  computers: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      name: Schema.String,
      online: Schema.Boolean,
      /** Whether this computer may keep its backups here. */
      receiveAllowed: Schema.Boolean,
      received: Schema.Struct({
        count: Schema.Number,
        bytes: Schema.Number,
        lastAt: Schema.NullOr(Schema.Number),
      }),
    }),
  ),
  /** A secret, sent only in the answer to `enable`. */
  recoveryCode: Schema.optionalKey(Schema.String),
});
export type QuotientBackupView = typeof QuotientBackupView.Type;

export const QuotientBackupChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("now") }),
  Schema.Struct({ action: Schema.Literal("enable"), address: Schema.String }),
  Schema.Struct({ action: Schema.Literal("disable") }),
  Schema.Struct({
    action: Schema.Literal("receive"),
    address: Schema.String,
    allowed: Schema.Boolean,
  }),
]);
export type QuotientBackupChange = typeof QuotientBackupChange.Type;

export class QuotientSettingsError extends Schema.TaggedError<QuotientSettingsError>()(
  "QuotientSettingsError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const chatTokens = {
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  total: Schema.Number,
  /** Tokens counted by estimate because the provider reported none. */
  estimatedTokens: Schema.Number,
};

/** What one core chat has used. */
export const QuotientChatUsage = Schema.Struct({
  totals: Schema.Struct(chatTokens),
  byModel: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      /** "default" is the core's own sign-in. */
      account: Schema.String,
      model: Schema.String,
      calls: Schema.Number,
      ...chatTokens,
    }),
  ),
  /** Estimated share of each quota window; empty when nothing can be estimated. */
  quota: Schema.Array(
    Schema.Struct({
      subscription: Schema.String,
      window: Schema.String,
      percent: Schema.Number,
      confidence: Schema.Literals(["low", "medium", "high"]),
    }),
  ),
  contextTokens: Schema.NullOr(Schema.Number),
  /** Continuing this chat costs noticeably more than a fresh one. */
  expensive: Schema.Boolean,
});
export type QuotientChatUsage = typeof QuotientChatUsage.Type;
