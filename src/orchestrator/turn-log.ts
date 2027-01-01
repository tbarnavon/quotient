import { Store } from '../store.js';
import { orchestratorRunActivity } from '../orchestrator-run.js';
import type { Event } from '../types.js';
import type { Worker, Turn, Context } from './types.js';

/** Records what happens in a turn: its events, the saved run and its checkpoints. */
export class TurnLog {
  constructor(private readonly store: Store) {}
  emit(t: Turn, event: Event): void {
    // Any work restarts the silence limit. Alerts are Quotient's own, so they are not a sign of life.
    if (event.type !== 'worker_alert') t.silence?.refresh();
    // The patch of a diff is kept with the diff.
    this.store.event(t.id, event.type === 'changes_proposed' ? { ...event, changes: { ...event.changes as object, patch: undefined } } : event); t.sink(event);
  }
  saveRun(t: Turn, notify = true): void {
    if (!t.run) return;
    this.store.saveOrchestratorRun(t.run);
    if (notify) t.sink({ type: 'orchestrator_run', activity: orchestratorRunActivity(t.run) });
  }
  /** Starts the saved record of a new worker. */
  remember(t: Turn, w: Worker, brief: { title?: string | undefined; task: string; context: string; copyNote?: string | undefined }): void {
    if (!t.run) return;
    w.saved = { id: w.snapshot.id, chatId: t.chat.id, workspace: t.chat.workspace, promptId: t.id, seen: 0, original: t.original, task: brief.task, context: brief.context,
      modelId: w.model.id, provider: w.model.provider, model: w.model.model, account: w.model.account, title: brief.title, reason: w.reason, effort: w.snapshot.effort, short: w.short, taskType: w.taskType,
      status: w.snapshot.status, step: w.snapshot.step, done: '', next: '', summary: '', changedFiles: [], resumes: 0, ...(w.copy || w.remote?.copy ? { copy: true, copyNote: brief.copyNote } : {}), ...(w.remote ? { remote: w.remote.environment } : {}) };
    this.given(t, w);
  }
  noteQuotaBlock(t: Turn, model: string, resetAt?: number): void {
    t.quotaBlocks.set(model, resetAt);
    if (t.run) t.run.quotaBlocks = [...t.quotaBlocks].map(([model, resetAt]) => ({ model, resetAt }));
  }
  /** Writes down what a later prompt needs to resume this worker, without telling the client anything. */
  record(w: Worker): void {
    if (!w.saved) return;
    const { status, step, done, next, summary, changedFiles } = w.snapshot;
    Object.assign(w.saved, { status, step, done, next, summary: summary.slice(-6000), changedFiles, error: w.error?.slice(0, 500), sessionId: w.sessionId ?? w.saved.sessionId, contextTokens: w.snapshot.contextTokens, usedTools: w.usedTools,
      pendingEffect: w.checkpoint?.pendingEffect, needsReview: w.checkpoint?.needsReview });
    this.store.saveWorkerRecord(w.saved);
  }
  /** The worker now has the request as this turn's stored prompt holds it. */
  given(t: Turn, w: Worker): void {
    if (!w.saved) return;
    w.saved.promptId = t.id; w.saved.seen = this.store.promptText(t.id).length;
    this.record(w);
  }
  saveWorker(t: Turn, w: Worker): void {
    this.record(w);
    if (!w.checkpoint) return;
    const { status, step, done, next, summary, changedFiles } = w.snapshot;
    Object.assign(w.checkpoint, { status, step, done, next, summary: summary.slice(-6000), changedFiles, error: w.error?.slice(0, 500) });
    this.saveRun(t);
  }
  markEffect(ctx: Context, effect?: string, uncertain = false): void {
    const checkpoint = ctx.worker?.checkpoint ?? ctx.turn.run;
    if (!checkpoint) return;
    checkpoint.pendingEffect = effect;
    if (uncertain) checkpoint.needsReview = true;
    this.saveRun(ctx.turn, uncertain);
    if (ctx.worker) this.record(ctx.worker);
  }
}
