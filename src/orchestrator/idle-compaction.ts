import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import type { Config, Model } from '../config.js';
import { cacheHash } from '../cache-notice.js';
import { compactedInstructions } from '../instruction-notes.js';
import { sessionIdentity } from '../sessions.js';
import type { Chat, Store } from '../store.js';
import { openTasks } from '../task-list.js';
import type { OrchestratorRun } from '../orchestrator-run.js';
import { emptyUsage, orchestratorSelection, totalUsage, type Provider, type RunRequest, type Usage } from '../types.js';
import { quotaApplies, subscriptionOf, type Host, type LastCall, type Turn } from './types.js';
import type { ModelCatalog } from './catalog.js';
import type { QuotaRouting } from './quota-room.js';
import type { Handoff } from './handoff.js';
import { ownWords, pendingCompaction, workState } from './chat-record.js';

/** What the last turn of a chat left behind. `waiting` is the only state a compaction may start from. */
export type IdleRecord = LastCall & {
  state: 'waiting' | 'running' | 'done' | 'turn';
  promptId: string; taskType: string; endedAt: number; lastPromptAt: number; lastRequest: string;
  /** Why the last attempt changed nothing. */
  reason?: string;
  /** Goes with the next message to the compacted session. */
  note?: string;
};

const minute = 60_000;
/** Later than this after the planned time, the one-hour cache is gone, so a compaction would cost more than it saves. */
const lateMs = 8 * minute;
const noteBytes = 4096;
const summaryLength = 400;
const quotaPercent = 90;
const keep = 'This is Quotient, the application running this conversation, asking for a routine compaction. Keep: the open tasks, every decision and constraint of the user, the changed files, the checks run and their results, the user’s preferences, and where the work stands.';
const refusal = /^(?:i(?:'|’| a)?m (?:sorry|unable|not able)|i (?:can(?:no|')t|cannot|can’t|won(?:'|’)t|will not|must decline)|sorry\b|unfortunately\b|as an ai\b)/i;
/** Claude's own opening of a summary, which says nothing about this chat. */
const preamble = /^This session is being continued[\s\S]{0,600}?(?:Summary:|\n\n)/i;
const common = new Set(['this', 'that', 'with', 'from', 'have', 'what', 'when', 'then', 'them', 'they', 'your', 'please', 'should', 'would', 'could', 'there', 'their', 'which', 'about', 'into', 'also', 'make', 'sure', 'more', 'some', 'quotient', 'user', 'message', 'continue', 'conversation', 'session', 'summary']);
const words = (text: string): string[] => [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []).filter(word => !common.has(word)))];

/** Why a summary cannot stand in for the conversation; undefined when it can. */
export function summaryProblem(summary: string | undefined, requests: string[], files: string[]): string | undefined {
  const text = (summary ?? '').replace(preamble, '').trim();
  if (!text) return 'no summary';
  if (refusal.test(text.replace(/^(?:<\w+>|[#*\s])+/, ''))) return 'the summary is a refusal';
  if (text.length < summaryLength) return 'the summary is too short';
  // An unrelated answer stored as the summary would lose the history.
  const lower = text.toLowerCase();
  if (files.some(file => lower.includes(file.toLowerCase()))) return undefined;
  const said = words(requests.at(-1) ?? '');
  const expected = said.length >= 2 ? said : words(requests.join(' '));
  const found = expected.filter(word => lower.includes(word)).length;
  return found && found >= Math.min(2, expected.length) ? undefined : 'the summary mentions nothing from the chat';
}

/**
 * Coming back to a large chat after the cache expired writes its whole context again. Shortly before that, this
 * compacts a fork of the session and moves the chat to it only when the summary holds up. The user can also ask for it,
 * then also for Codex, Qoder and Kimi: their model writes the summary, and the next message starts a new session with it.
 */
export class IdleCompaction {
  timeoutMs = 5 * minute;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** `shared` marks a run in the session itself, which the next turn must not use at the same time. */
  private readonly running = new Map<string, { controller: AbortController; done: Promise<unknown>; manual?: true; shared?: true }>();
  private closed = false;
  constructor(private readonly config: Config, private readonly store: Store, private readonly providers: Record<string, Provider>,
    private readonly models: ModelCatalog, private readonly quota: QuotaRouting, private readonly turns: ReadonlyMap<string, Turn>, private readonly handovers: Handoff, private readonly host: Host) {
    // Timers do not survive a restart; the stored times do.
    for (const { chat, record } of store.idleRecords()) {
      if (record.state === 'running') store.saveIdleRecord(chat, { ...record, state: 'done', reason: 'interrupted by a restart' });
      if (record.state === 'waiting') this.arm(chat, record);
    }
  }

  /** After a turn: remembers how to repeat its last call, and waits. */
  schedule(t: Turn): void {
    const last = t.resumable, chat = this.store.chat(t.chat.id);
    if (this.closed || t.status !== 'ok' || !last || chat?.session_id !== last.session) return;
    const record: IdleRecord = { ...last, state: 'waiting', promptId: t.id, taskType: t.taskType, endedAt: Date.now(),
      lastPromptAt: this.store.lastPromptAt(chat.id), lastRequest: t.original.slice(-3000) };
    this.store.saveIdleRecord(chat.id, record);
    this.arm(chat.id, record);
  }

  /** A turn begins: the original session is the one to use. */
  cancel(chatId: string): void {
    clearTimeout(this.timers.get(chatId)); this.timers.delete(chatId);
    this.running.get(chatId)?.controller.abort(new Error('a new message arrived'));
    const record = this.store.idleRecord(chatId);
    if (record && (record.state === 'waiting' || record.state === 'running')) this.store.saveIdleRecord(chatId, { ...record, state: 'turn' });
  }

  /** Resolves once a cancelled run has left the session a turn is about to use. */
  async settled(chatId: string): Promise<void> {
    const run = this.running.get(chatId);
    if (run?.shared) await run.done;
  }

  /**
   * A compaction the user asked for, whatever the idle settings and savings say. Returns why nothing changed,
   * or undefined once the chat is on the compacted session, or its next message will start one.
   */
  async compact(chatId: string, signal?: AbortSignal): Promise<string | undefined> {
    const refused = this.refusal(chatId);
    if (refused) return refused;
    clearTimeout(this.timers.get(chatId)); this.timers.delete(chatId);
    const previous = this.running.get(chatId), controller = new AbortController();
    previous?.controller.abort(new Error('a compaction was requested'));
    const cancelled = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const shared = !this.forks(chatId);
    const done = (async () => {
      await previous?.done;
      // The attempt just stopped may have committed first.
      const late = this.refusal(chatId, true);
      if (late) return late;
      let reason: string | undefined;
      if (shared) reason = await this.summarise(chatId, cancelled).catch(error => error instanceof Error ? error.message : String(error));
      else {
        const record = this.store.idleRecord(chatId)!;
        this.store.saveIdleRecord(chatId, { ...record, state: 'running' });
        reason = await this.attempt(chatId, record, cancelled, true)
          .catch(error => this.finish(chatId, record, error instanceof Error ? error.message : String(error), true));
      }
      return reason && `Compaction failed: ${reason.replace(/\.+$/, '')}. The conversation is unchanged.`;
    })().finally(() => { if (this.running.get(chatId)?.controller === controller) this.running.delete(chatId); });
    this.running.set(chatId, { controller, done, manual: true, ...(shared ? { shared } : {}) });
    return done;
  }

  /** Stops a compaction the user asked for; false when none runs. */
  stop(chatId: string): boolean {
    const run = this.running.get(chatId);
    if (!run?.manual) return false;
    run.controller.abort(new Error('it was stopped'));
    return true;
  }

  note(chatId: string, session: string): string {
    const record = this.store.idleRecord(chatId);
    return record?.session === session && record.note ? record.note : '';
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const { controller } of this.running.values()) controller.abort(new Error('the server is shutting down'));
    await Promise.all([...this.running.values()].map(run => run.done));
  }

  /** Claude compacts a fork of the session. The other CLIs can neither compact nor fork one. */
  private forks(chatId: string): boolean {
    return (this.store.chat(chatId)?.session_key?.split('/')[0] ?? 'claude') === 'claude';
  }

  private refusal(chatId: string, started = false): string | undefined {
    if (this.closed) return 'Quotient is shutting down.';
    if (this.turns.has(chatId)) return 'Wait for the current turn to finish before compacting.';
    const active = this.running.get(chatId);
    if (!started && active?.manual && !active.controller.signal.aborted) return 'This chat is already being compacted.';
    const chat = this.store.chat(chatId);
    if (chat?.model !== orchestratorSelection) return 'Only Orchestrator chats can be compacted here.';
    const unchanged = 'Nothing to compact: nothing was added since the last compaction.', unfinished = 'Send a message and let it finish, then compact.';
    if (pendingCompaction(this.store, chatId)) return unchanged;
    if (!chat.session_id) return 'Nothing to compact yet: this chat has no conversation.';
    // Only Claude turns leave an idle record. Elsewhere the calls say which model holds the session.
    if (!this.forks(chatId)) return this.store.lastCoordinator(chatId, chat.session_id)?.modelId ? undefined : unfinished;
    const record = this.store.idleRecord(chatId);
    if (record?.session !== chat.session_id || record.sessionKey !== chat.session_key) return unfinished;
    if (record.note !== undefined && record.lastPromptAt === this.store.lastPromptAt(chatId)) return unchanged;
    return undefined;
  }

  private arm(chatId: string, record: IdleRecord): void {
    if (!this.config.compaction.idle) return;
    clearTimeout(this.timers.get(chatId));
    const timer = setTimeout(() => { void this.run(chatId); }, Math.max(0, record.endedAt + this.config.compaction.idle_minutes * minute - Date.now()));
    timer.unref();
    this.timers.set(chatId, timer);
  }

  /** One attempt, which the timer starts. */
  run(chatId: string): Promise<void> {
    const record = this.store.idleRecord(chatId);
    if (this.closed || !this.config.compaction.idle || record?.state !== 'waiting' || this.running.has(chatId) || this.turns.has(chatId)) return Promise.resolve();
    clearTimeout(this.timers.get(chatId)); this.timers.delete(chatId);
    const controller = new AbortController();
    // Saved first: whatever happens now, this session is not tried again before another turn.
    this.store.saveIdleRecord(chatId, { ...record, state: 'running' });
    const done = this.attempt(chatId, record, controller.signal).catch(error => {
      this.finish(chatId, record, error instanceof Error ? error.message : String(error));
    }).then(() => {}).catch(error => console.error(`Idle compaction failed: ${String(error)}`))
      .finally(() => { if (this.running.get(chatId)?.controller === controller) this.running.delete(chatId); });
    this.running.set(chatId, { controller, done });
    return done;
  }

  private finish(chatId: string, record: IdleRecord, reason: string, manual = false): string {
    // A turn that started meanwhile owns the record now.
    if (this.store.idleRecord(chatId)?.state === 'running') this.store.saveIdleRecord(chatId, { ...record, state: 'done', reason });
    this.store.event(record.promptId, { type: 'idle_compaction', accepted: false, reason, ...(manual ? { manual } : {}) });
    return reason;
  }

  /** The model to compact with, or why not now. */
  private async ready(chatId: string, record: IdleRecord, manual: boolean): Promise<{ model: Model; provider: Provider; version: string } | string> {
    const chat = this.store.chat(chatId);
    if (chat?.session_id !== record.session || chat.session_key !== record.sessionKey || chat.model !== orchestratorSelection) return 'the chat moved on';
    if (!manual) {
      if (Date.now() > record.endedAt + this.config.compaction.idle_minutes * minute + lateMs) return 'the cache has expired';
      const cached = this.store.cacheState(chatId);
      if (cached?.session !== record.session || cached.context <= this.config.compaction.idle_tokens) return 'the context is small';
    }
    let model: Model;
    try { model = this.models.model(record.modelId); } catch { return 'the model is gone'; }
    const provider = this.providers[model.provider];
    if (model.provider !== 'claude' || !provider?.version) return 'not a Claude chat';
    const unavailable = await this.unavailable(model, manual);
    if (unavailable) return unavailable;
    const version = await provider.version();
    if (!version) return 'the CLI version is unknown';
    if (!manual && this.store.idleCompactionDisabled() === version) return `turned off for Claude Code ${version}`;
    return { model, provider, version };
  }

  /** Why the model's account cannot take a compaction now. */
  private async unavailable(model: Model, manual: boolean): Promise<string | undefined> {
    const full = this.store.quotas().some(q => q.subscription === subscriptionOf(model) && quotaApplies(model, q.window) && (q.limited || (!manual && (q.percent ?? 0) > quotaPercent)));
    if (full || (!manual && this.quota.blocking(model).length) || this.models.knownUnavailable(model)) return `the subscription is ${manual ? '' : 'near or '}at its limit`;
    return await this.models.loggedIn(model.provider, false, model.account) === false ? 'not logged in' : undefined;
  }

  /**
   * A requested compaction without a fork. The session is asked for the summary and stays the chat's session; once
   * the summary holds up, the next message starts a new one with it. Returns why nothing changed.
   */
  private async summarise(chatId: string, cancelled: AbortSignal): Promise<string | undefined> {
    const chat = this.store.chat(chatId)!, session = chat.session_id!, prompted = this.store.lastPromptAt(chatId);
    const prompts = this.store.transcript(chatId), last = prompts.at(-1)!;
    const failed = (reason: string) => { this.store.event(last.id, { type: 'idle_compaction', accepted: false, reason, manual: true }); return reason; };
    const stopped = () => (cancelled.reason as Error).message;
    const ran = this.store.lastCoordinator(chatId, session)!;
    let model: Model;
    try { model = this.models.model(ran.modelId!); } catch { return failed('the model is gone'); }
    if (`${model.provider}/${model.account ?? 'default'}` !== chat.session_key) return failed('the chat moved on');
    const unavailable = await this.unavailable(model, true);
    if (unavailable || cancelled.aborted) return failed(unavailable ?? stopped());
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(this.timeoutMs)]);
    // Saved first: whatever happens now, the session holds the question.
    this.store.event(last.id, { type: 'compaction_asked', session });
    const { summary, failure } = await this.handovers.summarise(this.detached(chat, last.id, ran.taskType), model, session, signal);
    if (cancelled.aborted) return failed(stopped());
    if (signal.aborted) return failed('timed out');
    const problem = failure ?? summaryProblem(summary, prompts.slice(-3).map(prompt => prompt.original_text), this.files(chatId));
    if (problem) return failed(problem);
    // From here to the commit nothing is awaited, so no turn can begin in between.
    const now = this.store.chat(chatId);
    if (this.turns.has(chatId) || this.store.lastPromptAt(chatId) !== prompted || now?.session_id !== session || now.session_key !== chat.session_key || now.model !== orchestratorSelection) return failed('the chat moved on');
    const state = workState(this.store, [chatId]);
    const text = `${summary!.slice(0, 24_000)}${state ? `\n\n${state}` : ''}\n\nThe user’s last request before the compaction: ${ownWords(last.original_text).slice(-2000)}`;
    this.store.event(last.id, { type: 'handoff_summary', text, compacted: true });
    this.store.event(last.id, { type: 'idle_compaction', accepted: true, manual: true });
    return undefined;
  }

  /** The turn a summary call runs in. It is no prompt of the user's, and what it records goes with the last one. */
  private detached(chat: Chat, promptId: string, taskType: string): Turn {
    const mode = chat.orchestrator_mode === 'fast' && this.models.fastAvailable ? 'fast' : 'efficient';
    // A saved run only matters by being there: it lists the same tools as the session's turns, which keeps the cache.
    return { chat, id: promptId, taskType: taskType as Turn['taskType'], orchestratorMode: mode, maxWorkers: this.models.maxWorkers(mode), run: { id: promptId } as OrchestratorRun,
      budget: { ...this.config.budget }, controller: new AbortController(), sink: () => {}, status: 'ok', original: '', startedAt: Date.now(),
      attached: { images: [], omitted: 0 }, steers: [], steerable: false, workers: new Map(), active: new Set(), sandboxes: new Set(), work: { text: '', calls: [] },
      routeUsage: new Map(), quotaBlocks: new Map(), measuredUsage: emptyUsage(), estimatedUsage: { ...emptyUsage(), estimated: true }, reminded: { count: 0 },
      tokens: 0, delegations: 0, tools: 0, notesProposed: 0, guidesProposed: 0, sinceTasks: 0, ownWork: 0, delegationsSeen: 0, delegationReminders: 0, peakWorkers: 0, retries: 0, quotaHolds: 0 };
  }

  private async attempt(chatId: string, record: IdleRecord, cancelled: AbortSignal, manual = false): Promise<string | undefined> {
    // A turn that failed or was stopped leaves the record behind the chat, which a request of the user accepts.
    const prompted = manual ? this.store.lastPromptAt(chatId) : record.lastPromptAt, behind = prompted !== record.lastPromptAt;
    const ready = await this.ready(chatId, record, manual);
    if (typeof ready === 'string' || cancelled.aborted) return this.finish(chatId, record, typeof ready === 'string' ? ready : (cancelled.reason as Error).message, manual);
    const { model, provider, version } = ready, chat = this.store.chat(chatId)!;
    const cached = this.store.cacheState(chatId), context = cached?.session === record.session ? cached.context : 0;
    const identity = sessionIdentity(chatId, model.provider, model.account);
    const id = this.store.conversation(record.promptId, model.provider, model.model, 'compaction', model.account, record.taskType, model.id);
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(this.timeoutMs)]);
    // No tool context is ever registered for this token, so every Quotient and file tool call is refused.
    const request: RunRequest = { model: model.model, prompt: keep, instructions: record.instructions, ...(record.fresh ? { freshPrompt: true } : {}), ...(record.effort ? { effort: record.effort } : {}),
      cwd: chat.workspace, provider: model.provider, account: model.account, identity, sessionId: record.session, compact: true,
      mcpUrl: this.host.toolUrl, mcpToken: randomBytes(32).toString('hex'), toolNames: record.tools, role: 'orchestrator', signal };
    const started = Date.now();
    let session: string | undefined, summary: string | undefined, failure: string | undefined, compacted = false, totals: Usage | undefined;
    let usage = emptyUsage(), credits: number | undefined;
    try {
      for await (const event of provider.run(request)) {
        if (event.type === 'session') session = event.id;
        if (event.type === 'compacted') compacted = true;
        if (event.type === 'summary') summary = event.text;
        if (event.type === 'error') failure = event.message;
        if (event.type === 'done') totals = event.totals;
        if (event.type === 'credits') credits = (credits ?? 0) + event.credits;
        if (event.type === 'quota') this.store.quota({ ...event.quota, subscription: subscriptionOf(model) });
        if (event.type === 'usage') for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) usage[key] += event.usage[key];
        if (signal.aborted) break;
      }
    } catch (error) { failure = error instanceof Error ? error.message : String(error); }
    if (signal.aborted) failure = cancelled.aborted ? (cancelled.reason as Error).message : 'timed out';

    // A compaction's own tokens appear only in the session's totals, which a resumed session carries on.
    // Totals older than the last turn would count that turn's tokens again.
    const before = behind ? undefined : record.totals;
    if (totals) {
      const keys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
      if (before && keys.every(key => totals![key] >= before[key])) usage = { ...emptyUsage(), input: totals.input - before.input, output: totals.output - before.output, cacheRead: totals.cacheRead - before.cacheRead, cacheWrite: totals.cacheWrite - before.cacheWrite };
      else if (before) usage = totals;
    }
    const measured = totalUsage(usage) > 0;
    // The point of this is to read the warm cache. A run that read it shows so; otherwise stop until the CLI changes.
    if (!manual && compacted && !signal.aborted && usage.cacheRead < context / 2) {
      this.store.disableIdleCompaction(version);
      console.error(`Idle compaction read ${usage.cacheRead} of about ${context} tokens from the cache. Turned off for Claude Code ${version}.`);
    }

    const requests = this.store.transcript(chatId).slice(-3).map(prompt => prompt.original_text);
    const reason = failure ?? (!compacted ? 'the CLI did not compact' : !session || session === record.session ? 'no forked session'
      : summaryProblem(summary, requests, this.files(chatId)));
    // Without a boundary or summary to check, every further attempt would be paid for and refused.
    if (!manual && !failure && (!compacted || !summary)) {
      this.store.disableIdleCompaction(version);
      console.error(`Idle compaction got ${compacted ? 'no summary' : 'no compaction'}. Turned off for Claude Code ${version}.`);
    }
    let accepted = false;
    // From here to the commit nothing is awaited, so no turn can begin in between.
    if (!reason && !this.turns.has(chatId) && this.store.lastPromptAt(chatId) === prompted) {
      accepted = this.store.replaceSession(chatId, record.session, record.sessionKey, session!, () => {
        const kept = behind ? { ...record, lastPromptAt: prompted, lastRequest: requests.at(-1)!.slice(-3000) } : record;
        this.store.saveIdleRecord(chatId, { ...kept, session: session!, state: 'done', reason: undefined, note: this.handover(chatId, kept, manual), totals });
        this.store.saveSessionInstructions(session!, compactedInstructions(record.instructions));
        const before = this.store.cacheState(chatId);
        this.store.saveCacheState(chatId, { session: session!, model: model.model, instructions: cacheHash(record.instructions), tools: cacheHash(JSON.stringify(record.tools)),
          at: Date.now(), turnAt: before?.turnAt ?? before?.at ?? record.endedAt, context: Math.ceil((record.instructions.length + summary!.length) / 4) });
      });
    }
    this.store.finishConversation(id, accepted ? 'ok' : cancelled.aborted ? 'cancelled' : 'error', accepted ? session : undefined, { ...usage, estimated: !measured }, Date.now() - started, measured, credits);
    if (!accepted) return this.finish(chatId, record, reason ?? 'the chat moved on', manual);
    // The summary is kept for a later move to another account, which must not lose it.
    this.store.event(record.promptId, { type: 'idle_compaction', accepted: true, context, summary: summary!.slice(0, 24_000), ...(manual ? { manual } : {}) });
    return undefined;
  }

  private files(chatId: string): string[] {
    const files = new Set<string>();
    for (const { event } of this.store.chatEvents(chatId).slice(-600)) {
      const { type, name, input, changedFiles } = event as { type?: string; name?: string; input?: { file_path?: unknown }; changedFiles?: unknown };
      if (type === 'tool' && (name === 'Write' || name === 'Edit') && typeof input?.file_path === 'string') files.add(basename(input.file_path));
      if (type === 'worker_done' && Array.isArray(changedFiles)) for (const file of changedFiles) files.add(basename(String(file)));
    }
    // A very short name, such as "a", would match any text.
    return [...files].filter(file => file.length >= 4).slice(-40);
  }

  /** What the summary must not have lost, taken from the record itself. */
  private handover(chatId: string, record: IdleRecord, manual: boolean): string {
    const tasks = openTasks(this.store.latestTasks(chatId) ?? []);
    const text = `\n\n[Quotient: the conversation was compacted ${manual ? 'at the user’s request' : 'while idle'}.${tasks.length ? ` Open tasks: ${JSON.stringify(tasks).slice(0, 2000)}` : ''}\nThe user’s last request was: ${record.lastRequest.slice(-2000)}]`;
    // Cut by bytes, without leaving half a character.
    return Buffer.byteLength(text) <= noteBytes ? text : `${Buffer.from(text).subarray(0, noteBytes - 4).toString().replace(/�+$/, '')}…]`;
  }
}
