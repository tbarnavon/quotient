import { sandboxDetail, type SandboxRequest } from '../sandbox-approvals.js';
import type { Config } from '../config.js';
import { budgetAnswerMs, HttpError } from '../http.js';
import { Store, QuotaNotes, type Approval } from '../store.js';
import type { Turn, Context, PendingApproval, Host } from './types.js';
import { TurnLog } from './turn-log.js';

const budgetKeys = ['max_tokens', 'max_tool_calls', 'max_delegations'] as const;
type BudgetKey = typeof budgetKeys[number];
const budgetCaps: Record<BudgetKey, number> = { max_tokens: 10_000_000, max_tool_calls: 10_000, max_delegations: 100 };
const budgetNames: Record<BudgetKey, { label: string; unit: string; setting: string }> = {
  max_tokens: { label: 'Prompt token', unit: 'tokens', setting: 'Tokens per turn' },
  max_tool_calls: { label: 'Tool-call', unit: 'tool calls', setting: 'Tool calls per turn' },
  max_delegations: { label: 'Delegation', unit: 'delegations', setting: 'Delegations per turn' },
};
export class ApprovalRefused extends Error {
  constructor(readonly outcome: string) { super('Approval ' + outcome); }
}
/** Questions to the user, and what may run without one. */
export class Approvals {
  private readonly pending = new Map<string, PendingApproval>();
  constructor(private readonly config: Config, private readonly store: Store, private readonly log: TurnLog, private readonly host: Host) {}
  /** Whether the turn is waiting for the user's answer. */
  waiting(t: Turn): boolean { return Boolean(t.remote?.approvals?.waiting) || [...this.pending.values()].some(approval => approval.turn === t); }
  /** The only approvals a received task may send back. All other requests still go through request(). */
  async sandbox(ctx: Context, input: SandboxRequest, project: string): Promise<void> {
    const remote = ctx.turn.remote?.approvals;
    if (remote) await remote.ask(input, ctx.signal);
    else await this.ask(ctx, sandboxDetail(input, project));
    ctx.signal.throwIfAborted();
  }
  /** Asks the user to allow a tool call, and says how long the answer took. */
  async ask(ctx: Context, detail: unknown): Promise<number> {
    const started = Date.now();
    await this.request(ctx.turn, 'tool', detail, ctx.signal, ctx.worker?.snapshot.id);
    ctx.signal.throwIfAborted();
    return Date.now() - started;
  }
  request(t: Turn, kind: Approval['kind'], detail: unknown, signal: AbortSignal, workerId?: string): Promise<void> {
    signal.throwIfAborted();
    // Received work must never open a local approval.
    if (t.remote) return Promise.reject(new HttpError(403, 'This needs an approval, and a task from another environment cannot ask for one'));
    const approval = this.store.createApproval(t.chat.id, t.id, kind, detail);
    const checkpoint = { id: approval.id, kind, ...(workerId ? { workerId } : {}), status: 'pending' };
    if (t.run) {
      t.run.approvals.push(checkpoint);
      this.log.saveRun(t);
    }
    return new Promise<void>((resolve, reject) => {
      const finish = (allowed: boolean, reason = allowed ? 'approved' : 'denied') => {
        if (!this.pending.delete(approval.id)) return;
        clearTimeout(timer); signal.removeEventListener('abort', abort);
        this.store.resolveApproval(approval.id, reason);
        checkpoint.status = reason;
        if (t.run) {
          t.run.approvals = [
            ...t.run.approvals.filter(item => item.status === 'pending'),
            ...t.run.approvals.filter(item => item.status !== 'pending').slice(-16),
          ];
          this.log.saveRun(t);
        }
        this.log.emit(t, { type: 'approval_resolved', id: approval.id, status: reason });
        if (allowed) resolve(); else reject(new ApprovalRefused(reason));
      };
      const abort = () => finish(false, 'cancelled');
      const timer = setTimeout(() => finish(false, 'expired'), kind === 'budget' ? budgetAnswerMs : this.config.permissions.approval_timeout_ms);
      this.pending.set(approval.id, { turn: t, finish });
      signal.addEventListener('abort', abort, { once: true });
      this.log.emit(t, { type: 'approval_required', ...checkpoint, detail });
    });
  }
  approve(chatId: string, id: string, allowed: boolean): void {
    const approval = this.pending.get(id);
    if (!approval || approval.turn.chat.id !== chatId) throw new HttpError(404, 'Pending approval not found in this chat');
    approval.finish(allowed);
  }
  /** Asks if the permission mode requires it. Returns how long the user took, 0 when nothing was asked. */
  async toolPermission(ctx: Context, operation: string, detail: unknown, writes: boolean): Promise<number> {
    const mode = ctx.turn.chat.runtime_mode ?? this.config.permissions.default_mode;
    // Allowing work from an environment is the consent to its sandboxed commands and edits.
    if (ctx.turn.remote) return 0;
    if (!writes || mode === 'full-access' || (mode === 'auto-edits' && !['exec', 'github', 'git push', 'set_github_secret'].includes(operation))) return 0;
    return await this.ask(ctx, { operation, detail, mode });
  }
}
/** The limits of a turn, and asking the user for more. */
export class Budgets {
  constructor(private readonly config: Config, private readonly approvals: Approvals, private readonly notes: Map<string, QuotaNotes>) {}
  account(t: Turn, delta: number): void {
    t.tokens += delta;
    this.notes.get(t.chat.id)?.budget(t.id, t.tokens, t.delegations, t.budget.max_tokens, this.config.quota.budget_thresholds);
  }
  async increase(t: Turn, requested: Partial<Config['budget']>, reason: string, signal: AbortSignal): Promise<void> {
    if (t.evaluation || t.research || t.remote) throw new HttpError(403, `${t.research ? 'Model research' : t.remote ? 'Remote task' : 'Evaluation'} budgets cannot be increased`);
    const proposed = { ...t.budget, ...requested };
    if (budgetKeys.some(key => proposed[key] > budgetCaps[key])) throw new HttpError(400, 'Requested budget exceeds supported limits');
    if (proposed.max_tokens < t.budget.max_tokens || proposed.max_tool_calls < t.budget.max_tool_calls || proposed.max_delegations < t.budget.max_delegations) throw new HttpError(400, 'Budget increases cannot lower a limit');
    await this.approvals.request(t, 'budget', { current: t.budget, proposed, reason }, signal);
    signal.throwIfAborted();
    for (const key of budgetKeys) t.budget[key] = Math.max(t.budget[key], proposed[key]);
  }
  stopAt(t: Turn, resource: BudgetKey, why: string): unknown {
    const { label, unit, setting } = budgetNames[resource];
    t.status = 'budget_exhausted';
    t.controller.abort(new Error(`${label} budget exhausted: this turn reached its limit of ${t.budget[resource]} ${unit}, ${why}. Send "continue" to pick up where it left off, or raise "${setting}" in Settings → Providers → Quotient.`));
    return t.controller.signal.reason;
  }
  async check(t: Turn, signal: AbortSignal, resource: BudgetKey = 'max_tokens'): Promise<void> {
    const used = resource === 'max_tokens' ? t.tokens : resource === 'max_tool_calls' ? t.tools : t.delegations;
    const exhausted = used >= t.budget[resource];
    if (!exhausted) return;
    if (t.operation || t.evaluation || t.research || t.remote) {
      t.status = 'budget_exhausted';
      t.controller.abort(new Error(`${t.evaluation ? 'Evaluation' : t.research ? 'Model research' : t.remote ? 'Remote task' : 'Auxiliary'} ${resource} budget exhausted`));
      throw t.controller.signal.reason;
    }
    if (!t.budgetApproval) {
      const cap = budgetCaps[resource];
      if (used >= cap) throw this.stopAt(t, resource, 'the most one turn can have');
      const limit = Math.min(cap, Math.max(t.budget[resource] * 2, used + 1));
      t.budgetApproval = this.increase(t, { [resource]: limit },
        `This turn used its ${t.budget[resource]} ${budgetNames[resource].unit}. Approve to allow ${limit} and continue, or deny to stop the turn.`, t.controller.signal).finally(() => { t.budgetApproval = undefined; });
    }
    try { await t.budgetApproval; signal.throwIfAborted(); }
    catch (error) {
      // Stopping the turn or this worker while it waits is not an answer about the budget.
      if (t.controller.signal.aborted) throw t.controller.signal.reason;
      if (signal.aborted) throw signal.reason;
      throw this.stopAt(t, resource, error instanceof Error && error.message === 'Approval expired'
        ? `and nobody answered the request for more within ${budgetAnswerMs / 3_600_000} hours` : 'and the request for more was not approved');
    }
    const current = resource === 'max_tokens' ? t.tokens : resource === 'max_tool_calls' ? t.tools : t.delegations;
    if (current >= t.budget[resource]) await this.check(t, signal, resource);
  }
}
