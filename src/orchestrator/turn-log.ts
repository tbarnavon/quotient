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
    this.store.event(t.id, event); t.sink(event);
  }
  saveRun(t: Turn, notify = true): void {
    if (!t.run) return;
    this.store.saveOrchestratorRun(t.run);
    if (notify) t.sink({ type: 'orchestrator_run', activity: orchestratorRunActivity(t.run) });
  }
  noteQuotaBlock(t: Turn, model: string, resetAt?: number): void {
    t.quotaBlocks.set(model, resetAt);
    if (t.run) t.run.quotaBlocks = [...t.quotaBlocks].map(([model, resetAt]) => ({ model, resetAt }));
  }
  saveWorker(t: Turn, w: Worker): void {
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
  }
}
