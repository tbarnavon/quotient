import { maxWorkBetweenLists } from '../../task-list.js';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../../http.js';
import { yieldToSteer, subscriptionOf, type Context } from '../types.js';
import { toolSchemas, listedWork, ownWorkTools } from '../tool-schemas.js';
import { rawSizes, type ToolHandler, type ToolDeps } from './handler.js';
import { workspaceTools } from './workspace-tools.js';
import { workerToolHandlers } from './worker-tools.js';
import { recordTools } from './record-tools.js';

/** These change the turn's own bookkeeping, so they cost no tool call. */
const uncounted = new Set(['request_budget', 'update_tasks']);
/** Checks every tool call a model makes, then hands it to the tool's handler. */
export class ToolDispatcher {
  private readonly handlers: Record<string, ToolHandler>;
  constructor(private readonly deps: ToolDeps, private readonly contexts: Map<string, Context>, private readonly allowed: (ctx: Context) => string[]) {
    this.handlers = { ...recordTools(deps), ...workspaceTools(deps), ...workerToolHandlers(deps) };
  }
  requireTasks(ctx: Context, tool: string): void {
    const t = ctx.turn;
    if (!this.deps.host.taskListRequired || ctx.role !== 'orchestrator' || !t.run) return;
    if (!t.tasks) throw new HttpError(409, `Write your task list with update_tasks first, then call ${tool} again`);
    const stale = !t.tasks.some(task => task.status === 'in_progress') ? 'No task is in_progress. Mark the one you are working on, or add it'
      : t.sinceTasks >= maxWorkBetweenLists ? 'Your task list may be out of date. Mark what is finished, started or new' : undefined;
    if (stale) throw new HttpError(409, `${stale} with update_tasks, then call ${tool} again`);
    t.sinceTasks++;
  }
  hasContext(token: string): boolean { return this.contexts.has(token); }
  providerToolNames(token: string, provider: string): string[] {
    const ctx = this.contexts.get(token);
    if (ctx?.provider !== provider) throw new HttpError(401, 'Expired provider tool capability');
    ctx.toolUse.connected = true;
    return this.allowed(ctx);
  }
  cancelContext(token: string): void {
    const ctx = this.contexts.get(token);
    // A CLI stopped on purpose drops its connection too.
    if (!ctx || ctx.signal.aborted) return;
    if (!ctx.worker && ctx.turn.budgetApproval) {
      ctx.turn.status = 'budget_exhausted';
      ctx.turn.controller.abort(new Error('Budget exhausted: this turn reached a limit, and the model’s CLI stopped waiting for your answer. Send "continue" to pick up where it left off, or raise the limits in Settings → Providers → Quotient.'));
      return;
    }
    const abort = () => (ctx.worker?.controller ?? ctx.turn.controller).abort(new Error('Tool client disconnected'));
    if (ctx.worker || !ctx.turn.failover) { abort(); return; }
    // A crashing CLI drops the connection before it is seen to exit. Cancelling here would stop its workers too.
    setTimeout(() => { if (this.contexts.get(token) === ctx && !ctx.signal.aborted) abort(); }, this.deps.host.crashGraceMs).unref();
  }
  async nativeTool(token: string, raw: unknown): Promise<unknown> {
    const ctx = this.contexts.get(token);
    if (!ctx) throw new HttpError(401, 'Expired tool capability');
    ctx.toolUse.reached++;
    if (ctx.summaryOnly) throw new HttpError(403, 'Tools are disabled while writing a handoff summary');
    if (!ctx.nativeFiles) throw new HttpError(403, 'Native file tools are unavailable for this provider');
    if (ctx.turn.operation) throw new HttpError(403, 'Native tools are disabled during auxiliary generation');
    if (ctx.turn.research) throw new HttpError(403, 'Native file tools are disabled during model research');
    if (ctx.role === 'orchestrator' && ctx.turn.evaluation?.mode === 'delegated') throw new HttpError(403, 'Native tools are disabled for full-delegation evaluation parents');
    const r = z.object({ phase: z.enum(['before', 'after']), id: z.string().min(1).max(256), name: z.enum(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit']), path: z.string().min(1).max(4096).optional(), failed: z.boolean().default(false) }).strict().parse(raw);
    if (r.phase === 'after') {
      if (ctx.native !== r.id) throw new HttpError(409, 'Native tool reservation does not match');
      if (ctx.nativeWrite) this.deps.log.markEffect(ctx, undefined, r.failed);
      ctx.nativeWrite = undefined;
      ctx.native = undefined; ctx.busy = false;
      if (!r.failed) this.deps.models.clearBroken(subscriptionOf(ctx.model));
      if (ctx.worker) {
        this.deps.workers.progress(ctx.turn, ctx.worker, r.name);
        if (!r.failed && r.path && ['Write', 'Edit', 'NotebookEdit'].includes(r.name)) ctx.worker.snapshot.changedFiles = [...new Set([...ctx.worker.snapshot.changedFiles, r.path])].slice(-100);
        this.deps.log.record(ctx.worker);
      }
      const key = `native:${r.name}:${r.path ?? '.'}`;
      const count = r.failed ? (ctx.failures.get(key) ?? 0) + 1 : 0;
      if (count > 1) ctx.turn.retries++;
      if (count) ctx.failures.set(key, count); else ctx.failures.delete(key);
      if (ctx.worker && r.failed) ctx.worker.snapshot.failures++;
      if (count >= 3) {
        if (ctx.worker) { ctx.worker.snapshot.status = 'escalated:blocked'; ctx.worker.snapshot.summary = 'Same native file operation failed three times'; ctx.worker.controller.abort(new Error('Same native file operation failed three times')); }
        else { ctx.turn.status = 'error'; ctx.turn.controller.abort(new Error('Same native file operation failed three times')); }
      }
      const note = this.deps.quota.delegationReminder(ctx);
      return { recorded: true, ...(note ? { note } : {}) };
    }
    ctx.signal.throwIfAborted();
    if (ctx.turn.status === 'quota_hit') throw new HttpError(409, 'Turn is waiting for quota');
    if (ctx.busy) throw new HttpError(409, 'Only one tool call at a time is allowed');
    yieldToSteer(ctx);
    if (ctx.role === 'orchestrator' && ctx.turn.active.size) throw new HttpError(409, 'Wait for the current worker before doing other work');
    if (['Write', 'Edit', 'NotebookEdit'].includes(r.name)) this.requireTasks(ctx, r.name);
    if (!r.path && ['Read', 'Write', 'Edit', 'NotebookEdit'].includes(r.name)) throw new HttpError(400, 'Native file path is required');
    ctx.busy = true;
    try {
      let candidate = resolve(ctx.turn.chat.workspace, r.path ?? '.');
      while (true) {
        try { candidate = await realpath(candidate); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(candidate) === candidate) throw error; candidate = dirname(candidate); }
      }
      const rel = relative(ctx.turn.chat.workspace, candidate);
      if (rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(403, 'Native path is outside the workspace');
      if (/(?:^|\/)\.credentials\.json(?:$|\/)/.test(candidate) || (r.path && /(?:^|\/)\.credentials\.json(?:$|\/)/.test(r.path))) throw new HttpError(403, 'Credential files are unavailable to model tools');
      if (++ctx.turn.tools > ctx.turn.budget.max_tool_calls) await this.deps.budgets.check(ctx.turn, ctx.signal, 'max_tool_calls');
      if (ctx.turn.tokens >= ctx.turn.budget.max_tokens) await this.deps.budgets.check(ctx.turn, ctx.signal);
      const writes = ['Write', 'Edit', 'NotebookEdit'].includes(r.name);
      await this.deps.approvals.toolPermission(ctx, r.name, { path: r.path }, writes);
      if (writes) this.deps.log.markEffect(ctx, r.name);
      ctx.nativeWrite = writes;
      ctx.native = r.id;
      return { authorized: true };
    } catch (error) { ctx.busy = false; throw error; }
  }
  async tool(token: string, name: string, raw: unknown): Promise<unknown> {
    const ctx = this.contexts.get(token);
    if (ctx) ctx.toolUse.reached++;
    let result: unknown;
    try { result = await this.runTool(token, name, raw); }
    catch (error) {
      // A refusal is read by the model too.
      if (ctx) this.measure(ctx, name, (error instanceof Error ? error.message : String(error)).length);
      throw error;
    }
    if (ctx) this.deps.models.clearBroken(subscriptionOf(ctx.model));
    const note = ctx && ownWorkTools.includes(name) ? this.deps.quota.delegationReminder(ctx) : undefined;
    const returned = note ? { ...result as object, quotient_note: note } : result;
    if (ctx) this.measure(ctx, name, JSON.stringify(returned)?.length ?? 0, result && typeof result === 'object' ? rawSizes.get(result) : undefined);
    return returned;
  }
  /** Sizes only. A failure to record them must not cost the call its result. */
  private measure(ctx: Context, name: string, returned: number, raw = returned): void {
    try { this.deps.store.recordToolResult(Object.hasOwn(toolSchemas, name) ? name : 'unknown', ctx.role, ctx.id, raw, returned); }
    catch (error) { console.error(`Could not record a tool result size: ${String(error)}`); }
  }
  private async runTool(token: string, name: string, raw: unknown): Promise<unknown> {
    const ctx = this.contexts.get(token);
    if (!ctx) throw new HttpError(401, 'Expired tool capability');
    if (ctx.turn.operation) throw new HttpError(403, 'Tools are disabled during auxiliary generation');
    if (ctx.summaryOnly) throw new HttpError(403, 'Tools are disabled while writing a handoff summary');
    if (!this.allowed(ctx).includes(name)) throw new HttpError(403, 'Tool is unavailable for this role');
    if (ctx.busy) throw new HttpError(409, 'Only one tool call at a time is allowed');
    ctx.signal.throwIfAborted();
    const t = ctx.turn;
    if (t.status === 'quota_hit') throw new HttpError(409, 'Turn is waiting for quota');
    yieldToSteer(ctx);
    if (listedWork.includes(name)) this.requireTasks(ctx, name);
    let settle!: () => void;
    if (ctx.role === 'orchestrator' && t.active.size && !['read_output', 'wait_worker', 'get_worker_status', 'ask_worker', 'redirect_worker', 'stop_worker', 'update_tasks', 'list_environments', ...(t.maxWorkers > 1 ? ['start_worker', 'resume_worker', 'start_remote_worker', 'get_usage'] : [])].includes(name)) throw new HttpError(409, 'Wait for the current worker before doing other work');
    ctx.busy = true;
    ctx.settled = new Promise<void>(resolve => { settle = resolve; });
    try {
      const args = toolSchemas[name as keyof typeof toolSchemas].parse(raw) as Record<string, any>;
      if (!uncounted.has(name)) {
        if (++t.tools > t.budget.max_tool_calls) await this.deps.budgets.check(t, ctx.signal, 'max_tool_calls');
        if (t.tokens >= t.budget.max_tokens) await this.deps.budgets.check(t, ctx.signal);
      }
      return await this.handlers[name]!(ctx, args, name);
    } finally { ctx.busy = false; settle(); }
  }
}
