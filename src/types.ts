import { tokenWeights } from './token-weights.js';
export const taskTypes = ['general', 'code', 'research', 'vision', 'review', 'analysis'] as const;
export type TaskType = typeof taskTypes[number];
export const generationOperations = ['commit', 'pr', 'branch', 'title', 'review', 'transcription'] as const;
export type GenerationOperation = typeof generationOperations[number];
export const orchestratorSelection = 'quotient-orchestrator';
export const orchestratorModes = ['efficient', 'fast'] as const;
export type OrchestratorMode = typeof orchestratorModes[number];
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; estimated: boolean };
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: false });
export const totalUsage = (u: Usage): number => u.input + u.output + u.cacheRead + u.cacheWrite;
/**
 * Tokens counted against a turn's budget. Every agent step re-reads the cached context, so a
 * long tool loop piles up cache reads that cost a fraction of fresh input; they count at the model’s
 * rate (a twentieth for current Opus and Sonnet, a tenth for Haiku and when the model is not known).
 */
export const budgetUsage = (u: Usage, model?: string): number =>
  // Divided by a whole number, so that rounding up is exact.
  u.input + u.output + u.cacheWrite + Math.ceil(u.cacheRead / Math.round(1 / tokenWeights(model).cacheRead));
export type Quota = { subscription: string; window: string; percent: number | null; resetsAt: number | null; limited: boolean; source: string };
/** A sandbox command's result as the chat shows it; `failed` does not change what the model was told. */
export type ExecOutput = { output: string; exitCode?: number; failed: boolean };
export type ProviderEvent =
  | { type: 'session'; id: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; input: unknown; call?: string }
  | { type: 'tool_result'; error: boolean; call?: string; detail?: string; exec?: ExecOutput }
  /** `scope` says what the counts cover: one model request, or the whole thread so far. Without it, a sum that cannot be placed. */
  | { type: 'usage'; usage: Usage; scope?: 'request' | 'thread' }
  /** The CLI replaced earlier context with a summary. */
  | { type: 'compacted' }
  /** That summary, reported only by a `compact` run. */
  | { type: 'summary'; text: string }
  /** The CLI could not connect to Quotient's tool server. */
  | { type: 'tools_unavailable' }
  /** Subscription credits one model request used, for providers that bill in credits. */
  | { type: 'credits'; credits: number }
  | { type: 'quota'; quota: Quota }
  /** The image a `generateImage` request made. */
  | { type: 'image'; data: Buffer }
  | { type: 'error'; message: string; rateLimited?: boolean; resetAt?: number; unavailable?: 'launch' | 'crash' }
  /** `totals` counts every request of the session so far, compactions included, where the CLI says. */
  | { type: 'done'; totals?: Usage };
export const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
/** An image attached to a prompt; `data` is base64. */
export type PromptImage = { mimeType: typeof imageTypes[number]; data: string };
/** Base64 characters. Claude refuses larger images and requests, and one refused image would break the whole session. */
export const imageLimits = { count: 20, each: 5_000_000, total: 20_000_000 } as const;
export const efforts = ['low', 'medium', 'high'] as const;
export type Effort = typeof efforts[number];
export type RunRequest = {
  model: string; prompt: string; instructions: string; cwd: string; sessionId?: string; identity?: string;
  isolatedHome?: string; provider?: string; account?: string;
  toolNames?: readonly string[];
  images?: readonly PromptImage[];
  /** Where the session saved `images`, for CLIs that take files. */
  imagePaths?: readonly string[];
  /** Only make one image: no Quotient tools and no web. */
  generateImage?: true;
  /** Reasoning effort; without it the CLI's default applies. */
  effort?: Effort;
  /** A shorter prompt cache for short sessions, where the CLI supports it. */
  cacheTtl?: '5m';
  /** Summarise the session instead of answering; `prompt` holds what the summary must keep. */
  compact?: true;
  /** Claude only: rebuild the system prompt from `instructions` instead of reusing the session's recorded one. */
  freshPrompt?: true;
  /** Claude only: report file reads and compactions, so that a repeated read can be shortened. */
  repeatReads?: true;
  /** Codex and Kimi only: the session was already given `instructions`, so the message goes without them. */
  instructionsHeld?: true;
  /** Claude only: a call that just answers, with no tools of the CLI or of Quotient. */
  noTools?: true;
  /** Context size at which the CLI compacts by itself; 0 or absent leaves its default. */
  autoCompactTokens?: number;
  mcpUrl: string; mcpToken: string; role: 'orchestrator' | 'worker'; signal: AbortSignal;
  /** Command results reach the model as plain text; only the stdio bridge needs telling. */
  plainExec?: boolean;
};
export type ProviderCapabilities = { canOrchestrate: boolean; nativeFiles: boolean; nativeSubagents: boolean; compact: boolean; image: boolean; audio: boolean; embeddedContext: boolean; webSearch: boolean; generatesImages?: boolean };
export type SessionRef = { identity: string; workspace: string; account?: string; sessionId: string };
export interface Provider {
  readonly capabilities: ProviderCapabilities;
  listModels?(account?: string): Promise<Array<{ model: string; name: string; relative_cost?: number; creditMultiplier?: number }>>;
  readLimits?(account?: string): Promise<Quota[]>;
  /** The installed CLI's version. */
  version?(): Promise<string | undefined>;
  run(request: RunRequest): AsyncIterable<ProviderEvent>;
  auth(account?: string): Promise<{ loggedIn: boolean; detail: string; plan?: string; account?: string }>;
  /** Whether the files of a session this provider reported are still there. Absent when it cannot tell. */
  hasSession?(session: SessionRef): Promise<boolean>;
}
export type Event = { type: string; [key: string]: unknown };

export type OrchestratorSummary = {
  mode: OrchestratorMode;
  status: string;
  coordinator: { model: string; provider: string; account?: string; tokens: number; estimatedTokens: number };
  /** The main model, when the backup took over from it during this prompt. */
  replaced?: { model: string; provider: string; account?: string; tokens: number; estimatedTokens: number };
  workers: { id: string; model: string; provider: string; account?: string; reason?: string; status: string; tokens: number; estimatedTokens: number; failures: number }[];
  usage: { measured: Usage; estimated: Usage; totalTokens: number };
  elapsedMs: number;
  parallel: { maxWorkers: number; peakWorkers: number };
  retries: number;
  workerFailures: number;
  quotaHolds: number;
  decision?: string;
  quotas: Quota[];
};

/** Provider error text that means the CLI refused its saved login. */
export const loginRejected = /not (?:logged|signed) in|log ?in again|sign ?in again|please (?:run )?\/?log ?in|invalid[_ ]grant|unauthori[sz]ed|\b401\b|(?:oauth|access|refresh) token (?:has )?(?:expired|was revoked|is invalid)|authentication (?:failed|required|error)|failed to authenticate|oauth session (?:has )?expired/i;
