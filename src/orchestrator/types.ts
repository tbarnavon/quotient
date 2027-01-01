import type { SandboxApprovals } from '../sandbox-approvals.js';
import type { TokenFeatures } from '../token-features.js';
import type { Orchestrator } from '../orchestrator.js';
import type { Task } from '../task-list.js';
import type { Config, Model } from '../config.js';
import type { ModelKey } from '../cheat-sheet.js';
import { HttpError } from '../http.js';
import { unavailableReasons, type Unavailable } from '../failover.js';
import type { Chat } from '../store.js';
import type { ToolUse } from './provider-health.js';
import type { OrchestratorRun, RunWorker } from '../orchestrator-run.js';
import type { SavedWorker } from './worker-records.js';
import { imageLimits, type OrchestratorMode, type PromptImage, type Usage, type Event, type TaskType, type GenerationOperation, type Effort } from '../types.js';

export type EvaluationTurn = { mode: 'standalone' | 'delegated' | 'orchestrated'; workerModel: string; maxTokens: number; minTimeoutMs?: number; features?: Partial<TokenFeatures> };
export function evaluationInstructions(evaluation: Pick<EvaluationTurn, 'mode' | 'workerModel'>): string {
  if (evaluation.mode === 'standalone') return '\nComplete this evaluation task yourself. Delegation and budget increases are disabled.';
  if (evaluation.mode === 'delegated') return `\nDelegate the entire evaluation task exactly once to ${evaluation.workerModel}, wait for completion and return the result. Do not execute commands or use native file tools yourself. Budget increases are disabled.`;
  return '\nRoute this evaluation task normally. Budget increases are disabled.';
}
export const qoderRefreshMs = 10 * 60_000;
export const usesDiscoveredModels = (provider: Model['provider']) => provider === 'codex' || provider === 'qoder';
export type WorkerStatus = { id: string; model: string; status: string; step: string; done: string; next: string; summary: string; tokens: number; startedAt: number; lastProgressAt: number; failures: number; recentTools: string[]; changedFiles: string[]; effort?: Effort; /** The size of its last request, for a provider that reports each one. */ contextTokens?: number; /** What came of a compaction the orchestrator asked for. */ compaction?: string; /** The diff of a worker in a copy, waiting for a decision. */ changes?: ChangesInfo; /** Why there is no diff to decide on. */ no_changes?: string };
export type ChangesInfo = { id: string; files: number; additions: number; deletions: number; unfinished?: true; not_included?: number; note: string };
/** `images` are the new ones sent with it; `sent` counts the pieces of them another environment confirmed. */
export type WorkerMessage = { id: string; kind: 'question' | 'redirect'; text: string; /** Summarise the session and deliver this to a new one. */ compact?: boolean; images?: PromptImage[]; sent?: { pieces: number } };
/** The worker's folder when it is not the project itself. */
export const workspaceOf = (t: { chat: Chat }, w?: Pick<Worker, 'copy'>): string => w?.copy?.path ?? t.chat.workspace;
export type Worker = { /** It works in a copy of the project on this computer. */ copy?: { path: string; project: string; packages: string[] }; /** Its work is over and is being compared to the project. */ settling?: boolean; /** Expected to finish quickly, so a short prompt cache is enough. */ short?: boolean; model: Model; reason?: string; checkpoint?: RunWorker; snapshot: WorkerStatus; controller: AbortController; done: Promise<void>; checkedAt?: number; error?: string; sessionId?: string; /** It ended with a report, so what comes next is follow-up work. */ reported?: boolean; queue: WorkerMessage[]; messages: number; taskType: TaskType; budgetThreshold: number; idleTimer?: NodeJS.Timeout; remote?: RemoteWorker; /** A tool call of an earlier call of this worker reached Quotient. */ usedTools?: boolean; /** Attached images this worker has or was already refused, and how many unusable ones it was told about. */ given?: { images: PromptImage[]; omitted: number }; /** The user's request as the worker's session last got it. */ original?: string; /** Kept for a later prompt that resumes it; only in turns that save a run. */ saved?: SavedWorker; /** Tokens of its runs under earlier prompts. */ spent?: number };
/** A worker this environment follows on another one. */
export type RemoteWorker = { activityCursor?: number; activityLast?: number; activityTextTail?: string; approvalIds?: Set<string>; /** Tool calls it reported. */ steps?: number; address: string; environment: string; start: { activity?: true; sandboxApprovals?: boolean; copyProject?: string; task: string; project: string | null; model: string; title: string; brief: string; images?: PromptImage['mimeType'][]; omitted?: number; copy?: string }; /** The project it is sent, until it is there; `tries` counts uploads the other side lost. */ copy?: { hash: string; sent: boolean; tries: number }; images: readonly PromptImage[]; sent: { pieces: number }; started: boolean; revision: number; tokens: number; wake?: (() => void) | undefined; /** The environment takes images with a message, and its model reads them. */ messageImages?: boolean; vision?: boolean };
/** A turn that does work received from another environment: one worker, kept across the turns of its chat. */
export type RemoteTurn = { approvals?: SandboxApprovals; temporary?: { project: string; domains: string[] }; snapshot: WorkerStatus; queue: WorkerMessage[]; started: boolean; sessionId?: string | undefined; error?: string | undefined };
/** The coordinator's own visible work, for a backup that has to take over. */
export type CoordinatorWork = { text: string; calls: { call?: string; name: string; input: string; outcome: string }[] };
export type Lost = { cause: Unavailable; resetAt?: number | undefined };
/** `used` once the backup runs the prompt: there is no second switch. */
export type Failover = { main: Model; backup: Model; used: boolean; cause?: Lost; lost?: Lost & { context: Context }; backupFailure?: { cause?: Unavailable; resetAt?: number | undefined } };
export const subscriptionOf = (model: Pick<Model, 'provider' | 'account'>) => model.account ? `${model.provider}/${model.account}` : model.provider;
export const modelName = (model: Model) => model.name ?? model.model;
export const switchLine = (failover: Failover) => `${modelName(failover.main)} is unavailable (${unavailableReasons[failover.cause!.cause]}). ${failover.main.provider === failover.backup.provider && failover.main.model === failover.backup.model
  ? `Your other account (${failover.backup.account ?? 'the main one'})` : modelName(failover.backup)} took over.`;
/** `omitted` counts attached images that were too large or of an unsupported type. */
export type TurnImages = { images: readonly PromptImage[]; omitted: number };
/** Ends the coordinator's current call, not the turn, so a message sent meanwhile can start the next one. */
export class SteerInterrupt extends Error { constructor() { super('The user sent a new message'); } }
export type ResearchTurn = { targets: Map<string, ModelKey>; guideProviders: Set<string> };
export type Turn = { attached: TurnImages; steers: { text: string; attached: TurnImages }[]; steerable: boolean; silence?: NodeJS.Timeout | undefined; onSteer?: (() => void) | undefined; notesProposed: number; guidesProposed: number; research?: ResearchTurn; remote?: RemoteTurn | undefined; routeUsage: Map<string, { tokens: number; estimatedTokens: number }>; startedAt: number; peakWorkers: number; retries: number; quotaHolds: number; measuredUsage: Usage; estimatedUsage: Usage; chat: Chat; id: string; taskType: TaskType; operation?: GenerationOperation | undefined; evaluation?: EvaluationTurn | undefined; orchestratorMode?: OrchestratorMode; maxWorkers: number; original: string; controller: AbortController; workers: Map<string, Worker>; active: Set<Worker>; tokens: number; delegations: number; tools: number; sandboxes: Set<string>; sink: (event: Event) => void; status: string; budget: Config['budget']; budgetApproval?: Promise<void>; run?: OrchestratorRun; quotaBlocks: Map<string, number | undefined>; work: CoordinatorWork; failover?: Failover; tasks?: Task[]; /** Work since the list was last sent. */ sinceTasks: number; resumable?: LastCall; reminded: { count: number; tasks?: string }; /** The orchestrator's own work calls since it last delegated or was reminded. */ ownWork: number; delegationsSeen: number; delegationReminders: number };
/** How the orchestrator's last call ran, which an idle compaction repeats to meet the same cache. */
export type LastCall = { session: string; sessionKey: string; modelId: string; instructions: string; fresh: boolean; tools: string[]; effort?: Effort | undefined; totals?: Usage | undefined };
export type PendingApproval = { turn: Turn; finish: (allowed: boolean, reason?: string) => void };
/** `at` is when it was let through, Infinity until then. `failed` are the failures reported since it started. */
export type OpenRead = { at: number; failed: Set<string> };
/** A tool call in line for its turn. */
export type Waiting = { reading: boolean };
export type Context = { id: string; uid: number; turn: Turn; provider: string; nativeFiles: boolean; model: Model; role: 'orchestrator' | 'worker'; signal: AbortSignal; interrupt?: AbortController; worker?: Worker; busy: boolean; settled?: Promise<void>; native?: string; /** When it was let through. */ nativeAt?: number; nativeWrite?: boolean; /** Calls waiting for their turn, in the order they came. */ line?: Waiting[]; /** Native reads that are open, by tool ID; they may overlap each other only. */ reads?: Map<string, OpenRead>; failures: Map<string, number>; toolUse: ToolUse; /** A call that only writes a handoff summary: every tool is refused. */ summaryOnly?: boolean; /** Tools left out of this call's session. */ withheld?: readonly string[] };
/** What collaborators may use of the Orchestrator itself: its public surface, read live so that changes to it apply. */
export type Host = Pick<Orchestrator, 'copies' | 'toolUrl' | 'github' | 'githubSignedIn' | 'remote' | 'taskListRequired' | 'loginRetryMs' | 'workerWaitMs' | 'claudeWaitMs'
  | 'imageMs' | 'runPollMs' | 'runFindMs' | 'crashGraceMs' | 'closing' | 'turn' | 'createChat' | 'prepareChatWorkspace' | 'closeChatRuntime' | 'startResearch'>;
/** Joins attachments, dropping the oldest images once a request would exceed the limits. */
export function mergeImages(all: TurnImages[]): TurnImages {
  const images = all.flatMap(item => item.images);
  let size = images.reduce((sum, image) => sum + image.data.length, 0);
  while (images.length > imageLimits.count || size > imageLimits.total) size -= images.shift()!.data.length;
  return { images, omitted: all.reduce((sum, item) => sum + item.omitted, 0) };
}
export function quotaApplies(model: Model, window: string): boolean {
  const family = /(?:^|_)(opus|sonnet)(?:_|$)/.exec(window)?.[1];
  return !family || model.model.toLowerCase().includes(family);
}
/** Before a tool runs is the one point where stopping the model loses no work. */
export function yieldToSteer(ctx: Context): void {
  if (!ctx.interrupt || !ctx.turn.steers.length) return;
  ctx.interrupt.abort(new SteerInterrupt());
  throw new HttpError(409, 'Not run: the user sent a new message');
}
