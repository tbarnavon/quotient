import type { Config, Model } from '../config.js';
import { HttpError } from '../http.js';
import { originalSince } from '../prompts.js';
import { PromptingGuides } from '../prompting.js';
import type { Worker, Turn, Context, TurnImages } from './types.js';
import { TurnLog } from './turn-log.js';
import { Runtimes } from './runtimes.js';
import { ModelCalls } from './model-call.js';
import { RemoteWorkers } from './remote-workers.js';

/** The life of a worker: running it, its messages, its progress and its end. */
export class Workers {
  constructor(private readonly config: Config, private readonly log: TurnLog, private readonly runtimes: Runtimes, private readonly prompting: PromptingGuides,
    private readonly calls: Pick<ModelCalls, 'call'>, private readonly remotes: Pick<RemoteWorkers, 'follow'>) {}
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
  async run(t: Turn, w: Worker, model: Model, signal: AbortSignal, initial?: string, attached?: TurnImages): Promise<void> {
    if (initial) await this.calls.call(t, model, initial, 'worker', signal, w, attached);
    while (w.queue.length && ['ok', 'running'].includes(w.snapshot.status)) {
      signal.throwIfAborted();
      if (!w.sessionId) throw new Error('Provider did not return a resumable worker session');
      const message = w.queue.shift()!;
      w.snapshot.status = 'running'; this.progress(t, w); this.log.saveWorker(t, w);
      this.log.emit(t, { type: 'worker_message_delivered', workerId: w.snapshot.id, messageId: message.id, kind: message.kind, text: message.text });
      // The session holds the request from its brief. A received task's request is that brief.
      const added = t.remote ? '' : originalSince(w.original, t.original);
      w.original = t.original;
      this.log.given(t, w);
      await this.calls.call(t, model, `${message.kind === 'question' ? 'Answer this question about your work' : 'Redirect your remaining work'}:\n${message.text}${added}`, 'worker', signal, w, { images: message.images ?? [], omitted: 0 });
    }
  }
  drive(t: Turn, w: Worker, model: Model, initial?: string, attached?: TurnImages): void {
    t.active.add(w); t.peakWorkers = Math.max(t.peakWorkers, t.active.size); w.snapshot.status = 'running'; w.error = undefined;
    const signal = AbortSignal.any([t.controller.signal, w.controller.signal]);
    this.progress(t, w);
    this.log.saveWorker(t, w);
    w.done = (w.remote ? this.remotes.follow(t, w, signal) : this.run(t, w, model, signal, initial, attached))
      .catch(error => { if (!w.snapshot.status.startsWith('escalated')) w.snapshot.status = signal.aborted ? 'cancelled' : 'error'; w.error = String(error); })
      .finally(async () => {
        if (w.idleTimer) clearTimeout(w.idleTimer); w.idleTimer = undefined;
        try { await this.runtimes.close(w.snapshot.id); t.sandboxes.delete(w.snapshot.id); }
        catch (error) { w.snapshot.status = 'error'; w.error = String(error); }
        // A message that reached a received task as it finished starts its next turn.
        for (const message of t.remote && w.snapshot.status === 'ok' ? [] : w.queue.splice(0)) this.log.emit(t, { type: 'worker_message_cancelled', workerId: w.snapshot.id, messageId: message.id });
        if (w.snapshot.status === 'cancelled' && ['interrupted', 'quota_hit'].includes(t.status)) w.snapshot.status = 'interrupted';
        t.active.delete(w); this.log.saveWorker(t, w);
        if (!t.research && !w.remote) this.prompting.finishBrief(w.snapshot.id, w.snapshot.status, w.snapshot.failures, (w.spent ?? 0) + (t.routeUsage.get(w.snapshot.id)?.tokens ?? 0));
        this.log.emit(t, { type: 'worker_done', ...w.snapshot, error: w.error, worker_tokens: w.remote ? w.snapshot.tokens : this.tokens(t, w) });
      });
  }
  find(t: Turn, id: string): Worker {
    const worker = t.workers.get(id);
    if (!worker) throw new HttpError(404, 'Worker is not part of this prompt');
    return worker;
  }
  /** A long call is not silence: neither the turn nor the worker may look idle meanwhile. */
  keepAlive(ctx: Context): () => void {
    const t = ctx.turn;
    const every = Math.max(20, Math.min(20_000, t.budget.timeout_ms / 3, this.config.workers.idle_timeout_ms / 3));
    const timer = setInterval(() => { t.silence?.refresh(); if (ctx.worker) this.progress(t, ctx.worker); }, every);
    return () => clearInterval(timer);
  }
}
