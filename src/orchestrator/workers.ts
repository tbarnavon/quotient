import type { Config, Model } from '../config.js';
import { HttpError } from '../http.js';
import { brief, originalSince } from '../prompts.js';
import { PromptingGuides } from '../prompting.js';
import type { Worker, Turn, Context, TurnImages } from './types.js';
import { compactAboveTokens } from './chat-record.js';
import { summaryProblem } from './idle-compaction.js';
import { compactedStart, compactRequest, serverClosing, workerCard } from './worker-records.js';
import { TurnLog } from './turn-log.js';
import type { ProjectCopies } from '../copies.js';
import { changesInfo } from '../changes.js';
import { Runtimes } from './runtimes.js';
import { ModelCalls } from './model-call.js';
import { RemoteWorkers } from './remote-workers.js';

const compactMs = 5 * 60_000;
/** The life of a worker: running it, its messages, its progress and its end. */
export class Workers {
  constructor(private readonly config: Config, private readonly log: TurnLog, private readonly runtimes: Runtimes, private readonly prompting: PromptingGuides,
    private readonly calls: Pick<ModelCalls, 'call'>, private readonly remotes: Pick<RemoteWorkers, 'follow' | 'fetchChanges'>, private readonly copies: ProjectCopies) {}
  /** What the provider reported for a worker's finished calls, cache reads included and estimates left out. */
  tokens(t: Turn, w: Worker): number {
    const usage = t.routeUsage.get(w.snapshot.id);
    return usage ? usage.tokens - usage.estimatedTokens : 0;
  }
  usage(t: Turn, w: Worker, delta: number): void {
    w.snapshot.tokens += delta;
    const share = t.budget.max_tokens / t.maxWorkers;
    const percent = w.snapshot.tokens / share * 100;
    const threshold = Math.max(0, ...this.config.quota.budget_thresholds.filter(value => percent >= value));
    if (threshold > w.budgetThreshold) { w.budgetThreshold = threshold; this.log.emit(t, { type: 'worker_alert', workerId: w.snapshot.id, kind: 'budget_share', tokens: w.snapshot.tokens, share, threshold }); }
  }
  progress(t: Turn, w: Worker, tool?: string): void {
    w.snapshot.lastProgressAt = Date.now();
    if (tool) w.snapshot.recentTools = [...w.snapshot.recentTools, tool.slice(0, 200)].slice(-20);
    if (w.idleTimer) clearTimeout(w.idleTimer);
    w.idleTimer = setTimeout(() => {
      w.idleTimer = undefined;
      if (t.active.has(w) && !w.controller.signal.aborted) this.log.emit(t, { type: 'worker_alert', workerId: w.snapshot.id, kind: 'idle', idle_ms: Date.now() - w.snapshot.lastProgressAt });
    }, this.config.workers.idle_timeout_ms);
  }
  /**
   * Asks the worker's session for a summary, for a new session to start from. Undefined keeps the old session, whose
   * whole context is still there; the worker then goes on in it.
   */
  private async compact(t: Turn, w: Worker, model: Model, signal: AbortSignal): Promise<string | undefined> {
    const saved = w.saved, size = w.snapshot.contextTokens;
    const kept = (why: string) => { w.snapshot.compaction = `not compacted: ${why}`; return undefined; };
    if (!saved?.held || !w.sessionId) return kept('its session holds no work yet');
    if (size && size < compactAboveTokens) return kept(`its context is only about ${Math.round(size / 1000)}k tokens`);
    const { summary: report } = w.snapshot;
    w.snapshot.compaction = 'running';
    await this.calls.call(t, model, compactRequest, 'worker', AbortSignal.any([signal, AbortSignal.timeout(compactMs)]), w, { images: [], omitted: 0 }, true);
    const { status, summary } = w.snapshot, error = w.error;
    w.snapshot.summary = report;
    signal.throwIfAborted();
    // No other call can run on this subscription now, so the worker ends and stays resumable.
    if (status === 'quota_hit') return kept('the subscription reached its limit');
    w.snapshot.status = 'running'; w.error = undefined;
    const problem = status === 'ok' ? summaryProblem(summary, [saved.task], w.snapshot.changedFiles) : error?.split('\n')[0]!.slice(0, 200) ?? status;
    if (problem) kept(problem);
    else {
      w.snapshot.compaction = 'done'; delete w.snapshot.contextTokens;
      this.log.emit(t, { type: 'cache_notice', role: 'worker', workerId: w.snapshot.id, text: `Quotient compacted the worker${saved.title ? ` “${saved.title}”` : ''} before it goes on${size ? ` (its context was about ${Math.round(size / 1000)}k tokens)` : ''}.` });
    }
    this.log.saveWorker(t, w);
    return problem ? undefined : summary.trim().slice(0, 24_000);
  }
  /** Sends the worker a message, in a new session that starts from a summary when `compact` asks for it. */
  private async send(t: Turn, w: Worker, model: Model, signal: AbortSignal, prompt: string, attached: TurnImages | undefined, compact: boolean | undefined): Promise<void> {
    const summary = compact ? await this.compact(t, w, model, signal) : undefined;
    if (w.snapshot.status !== 'running') return;
    if (!summary) return await this.calls.call(t, model, prompt, 'worker', signal, w, attached);
    const saved = w.saved!, old = w.sessionId!;
    delete w.sessionId; saved.held = false;
    try {
      // The new session has none of the images the old one was given.
      await this.calls.call(t, model, compactedStart(brief(saved.original, saved.task, saved.context, saved.copyNote), summary) + prompt, 'worker', signal, w, { images: w.given?.images ?? [], omitted: 0 });
    } finally {
      // The new session never got the summary, so the old one is still the worker's.
      if (!saved.held) { w.sessionId = old; saved.held = true; this.log.saveWorker(t, w); }
    }
  }
  async run(t: Turn, w: Worker, model: Model, signal: AbortSignal, initial?: string, attached?: TurnImages, compact?: boolean): Promise<void> {
    if (initial) await this.send(t, w, model, signal, initial, attached, compact);
    while (w.queue.length && ['ok', 'running'].includes(w.snapshot.status)) {
      signal.throwIfAborted();
      if (!w.sessionId) throw new Error('Provider did not return a resumable worker session');
      const message = w.queue.shift()!;
      // The client shows work after the report in a thread of its own.
      if (w.reported && w.saved) {
        w.saved.followUps = (w.saved.followUps ?? 0) + 1;
        w.saved.card = workerCard(w.saved.id, w.saved.resumes, w.saved.followUps);
      }
      w.reported = false;
      w.snapshot.status = 'running'; this.progress(t, w); this.log.saveWorker(t, w);
      this.log.emit(t, { type: 'worker_message_delivered', workerId: w.snapshot.id, messageId: message.id, kind: message.kind, text: message.text });
      // The session holds the request from its brief. A received task's request is that brief.
      const added = t.remote ? '' : originalSince(w.original, t.original);
      w.original = t.original;
      this.log.given(t, w);
      await this.send(t, w, model, signal, `${message.kind === 'question' ? 'Answer this question about your work' : 'Redirect your remaining work'}:\n${message.text}${added}`, { images: message.images ?? [], omitted: 0 }, message.compact);
    }
  }
  drive(t: Turn, w: Worker, model: Model, initial?: string, attached?: TurnImages, compact?: boolean): void {
    t.active.add(w); t.peakWorkers = Math.max(t.peakWorkers, t.active.size); w.snapshot.status = 'running'; w.error = undefined;
    const signal = AbortSignal.any([t.controller.signal, w.controller.signal]);
    this.progress(t, w);
    this.log.saveWorker(t, w);
    if (w.copy || w.remote?.copy) this.copies.working(w.snapshot.id);
    w.done = (w.remote ? this.remotes.follow(t, w, signal) : this.run(t, w, model, signal, initial, attached, compact))
      .catch(error => { if (!w.snapshot.status.startsWith('escalated')) w.snapshot.status = signal.aborted ? 'cancelled' : 'error'; w.error = String(error); })
      .finally(async () => {
        w.settling = true;
        if (w.idleTimer) clearTimeout(w.idleTimer); w.idleTimer = undefined;
        try { await this.runtimes.close(w.snapshot.id); t.sandboxes.delete(w.snapshot.id); }
        catch (error) { w.snapshot.status = 'error'; w.error = String(error); }
        // A message that reached a received task as it finished starts its next turn.
        for (const message of t.remote && w.snapshot.status === 'ok' ? [] : w.queue.splice(0)) this.log.emit(t, { type: 'worker_message_cancelled', workerId: w.snapshot.id, messageId: message.id });
        if (w.snapshot.status === 'cancelled' && ['interrupted', 'quota_hit'].includes(t.status)) w.snapshot.status = 'interrupted';
        if (w.saved && ['cancelled', 'interrupted'].includes(w.snapshot.status) && t.controller.signal.reason === serverClosing) w.saved.closed = true;
        // Part of the work, so the card is still open and the worker still counts as running.
        await this.collect(t, w);
        t.active.delete(w); w.reported = true; this.log.saveWorker(t, w);
        if (!t.research && !w.remote) this.prompting.finishBrief(w.snapshot.id, w.snapshot.status, w.snapshot.failures, (w.spent ?? 0) + (t.routeUsage.get(w.snapshot.id)?.tokens ?? 0));
        this.log.emit(t, { type: 'worker_done', ...w.snapshot, error: w.error, worker_tokens: w.remote ? w.snapshot.tokens : this.tokens(t, w) });
      });
  }
  /** Offers what a worker changed in its copy as a diff, also when it ended badly. */
  private async collect(t: Turn, w: Worker): Promise<void> {
    // The next start collects what a closing server leaves behind.
    if (!w.copy && !w.remote?.copy || t.controller.signal.reason === serverClosing) { w.settling = false; return; }
    const unfinished = w.snapshot.status !== 'ok', quiet = setInterval(() => t.silence?.refresh(), Math.max(20, Math.min(20_000, t.budget.timeout_ms / 3)));
    delete w.snapshot.changes; delete w.snapshot.no_changes;
    try {
      const record = w.remote ? await this.remotes.fetchChanges(t, w, unfinished) : await this.copies.collect(w.snapshot.id, unfinished);
      if (record) {
        w.snapshot.changes = changesInfo(record);
        this.log.emit(t, { type: 'changes_proposed', workerId: w.snapshot.id, changes: await this.copies.changes.view(record, true) });
      } else w.snapshot.no_changes = 'It changed no files of its copy since it was last reviewed.';
    } catch (error) {
      this.copies.ended(w.snapshot.id);
      w.snapshot.no_changes = `Its changes could not be read: ${error instanceof Error ? error.message : 'unknown error'}`;
    } finally { clearInterval(quiet); w.settling = false; }
  }
  find(t: Turn, id: string): Worker {
    const worker = t.workers.get(id);
    if (!worker) throw new HttpError(404, 'Worker is not part of this prompt');
    return worker;
  }
  /** A long call is not silence: neither the turn nor the worker may look idle meanwhile. */
  keepAlive(ctx: Pick<Context, 'turn' | 'worker'>): () => void {
    const t = ctx.turn;
    const every = Math.max(20, Math.min(20_000, t.budget.timeout_ms / 3, this.config.workers.idle_timeout_ms / 3));
    const timer = setInterval(() => { t.silence?.refresh(); if (ctx.worker) this.progress(t, ctx.worker); }, every);
    return () => clearInterval(timer);
  }
}
