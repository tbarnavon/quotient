import { maxWorkBetweenLists } from '../../task-list.js';
import { setTimeout as delay } from 'node:timers/promises';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../../http.js';
import { readTextChars, type ReadResult } from '../../read-memory.js';
import { workspaceOf, yieldToSteer, subscriptionOf, SteerInterrupt, type Context, type OpenRead, type Waiting } from '../types.js';
import { toolSchemas, listedWork, ownWorkTools } from '../tool-schemas.js';
import { isCommandResult, plainResult } from '../../output.js';
import { tokenFeature } from '../../token-features.js';
import { rawSizes, type ToolHandler, type ToolDeps } from './handler.js';
import { workspaceTools } from './workspace-tools.js';
import { changeToolHandlers } from './change-tools.js';
import { workerToolHandlers } from './worker-tools.js';
import { recordTools } from './record-tools.js';

/** These change the turn's own bookkeeping, so they cost no tool call. */
const uncounted = new Set(['request_budget', 'update_tasks']);
const nativeWrites = ['Write', 'Edit', 'NotebookEdit'], nativeReads = ['Read', 'Glob', 'Grep'];
const size = z.number().int().nonnegative();
/** What the hook adds to a finished call. The call is released even when something here is not as expected. */
const resultFields = {
  chars: size.optional().catch(undefined), session: z.string().min(1).max(256).optional().catch(undefined), range: z.string().max(200).optional().catch(undefined),
  read: z.object({ start: size, lines: size, total: size, hash: z.string().length(64), text: z.string().max(readTextChars).optional() }).optional().catch(undefined),
};
const compactionSchema = z.object({ phase: z.literal('compact'), session: z.string().min(1).max(256) }).strict();
/** Why a path cannot be looked up. The system's own message would name folders on the server. */
const pathFaults: Record<string, string> = {
  ENOTDIR: 'a part of this path is a file, not a folder', EACCES: 'permission to reach this path was denied', EPERM: 'permission to reach this path was denied',
  ENAMETOOLONG: 'this path is too long', ELOOP: 'this path has a loop of symbolic links', ERR_INVALID_ARG_VALUE: 'this path holds a character that is not allowed',
};
/**
 * What the model is told when a call is refused before it runs. Only a 4xx reason reaches it, so every expected failure
 * gets one, in fixed words. Anything else stays a server error and is logged here, where its text is safe.
 */
function refused(ctx: Context, error: unknown): unknown {
  if (error instanceof HttpError) return error;
  if (ctx.signal.aborted) return new HttpError(409, ctx.signal.reason instanceof SteerInterrupt ? 'Not run: the user sent a new message'
    : ctx.turn.status === 'budget_exhausted' ? 'Not run: this turn reached its limit. Make no more tool calls'
    : 'Not run: this turn or worker is being stopped. Make no more tool calls');
  if (error instanceof z.ZodError) {
    const fields = [...new Set(error.issues.map(issue => issue.path.join('.')).filter(Boolean))].join(', ');
    return new HttpError(400, `Not run: this call has an invalid ${fields || 'argument'}. Correct it and call again`);
  }
  console.error(`Could not check a native file call: ${String(error)}`);
  return error;
}
/** Checks every tool call a model makes, then hands it to the tool's handler. */
export class ToolDispatcher {
  private readonly handlers: Record<string, ToolHandler>;
  constructor(private readonly deps: ToolDeps, private readonly contexts: Map<string, Context>, private readonly allowed: (ctx: Context) => string[]) {
    const workerTools = workerToolHandlers(deps);
    this.handlers = { ...recordTools(deps), ...workspaceTools(deps), ...workerTools, ...changeToolHandlers(deps, workerTools.redirect_worker!) };
  }
  /** After `lost`, a file call that never reported its end is given up. */
  readonly waits = { lost: 60_000 };
  /** Whether a call has to wait for one that runs, or for one that came first. Only file reads overlap each other. */
  private held(ctx: Context, line: Waiting[], place: Waiting): boolean {
    if (ctx.busy || line.slice(0, line.indexOf(place)).some(earlier => !place.reading || !earlier.reading)) return true;
    return !place.reading && [...ctx.reads?.values() ?? []].some(read => Date.now() - read.at < this.waits.lost);
  }
  /**
   * Models send several calls at once, and Codex starts them all together. They run in the order they came, one at a
   * time. `reserve` takes the place of the call in the same step in which the wait ends, so no other can slip in.
   */
  private async inTurn<T>(token: string, ctx: Context, reading: boolean, reserve: () => T): Promise<T> {
    const line = ctx.line ??= [], place: Waiting = { reading };
    line.push(place);
    try {
      while (this.held(ctx, line, place)) await this.pause(token, ctx);
      ctx.signal.throwIfAborted();
      if (ctx.turn.status === 'quota_hit') throw new HttpError(409, 'Turn is waiting for quota');
      yieldToSteer(ctx);
      return reserve();
    } finally { line.splice(line.indexOf(place), 1); }
  }
  private async pause(token: string, ctx: Context): Promise<void> {
    // An approved file change takes moments. One whose end was never reported must not hold the others forever.
    if (ctx.native && Date.now() - (ctx.nativeAt ?? 0) > this.waits.lost) throw new HttpError(409, 'Not run: an earlier file call never reported that it finished. If this happens again, stop and tell the user');
    await delay(10, undefined, { signal: ctx.signal }).catch(() => { throw refused(ctx, ctx.signal.reason); });
    if (this.contexts.get(token) !== ctx) throw new HttpError(401, 'Expired tool capability');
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
  /** Whether this caller's command results are sent as plain text. */
  plainExec(token: string): boolean {
    const ctx = this.contexts.get(token);
    return ctx !== undefined && tokenFeature(this.deps.config, ctx.turn, 'plain_exec');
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
    const compaction = compactionSchema.safeParse(raw);
    if (compaction.success) { this.deps.reads.forget(ctx.role, compaction.data.session); return { recorded: true }; }
    ctx.toolUse.reached++;
    if (ctx.summaryOnly) throw new HttpError(403, 'Tools are disabled while writing a handoff summary');
    if (!ctx.nativeFiles) throw new HttpError(403, 'Native file tools are unavailable for this provider');
    if (ctx.turn.operation) throw new HttpError(403, 'Native tools are disabled during auxiliary generation');
    if (ctx.turn.research) throw new HttpError(403, 'Native file tools are disabled during model research');
    if (ctx.role === 'orchestrator' && ctx.turn.evaluation?.mode === 'delegated') throw new HttpError(403, 'Native tools are disabled for full-delegation evaluation parents');
    const before = (raw as { phase?: unknown } | null)?.phase === 'before';
    try { return await this.fileCall(token, ctx, raw); }
    catch (error) { throw before ? refused(ctx, error) : error; }
  }
  private async fileCall(token: string, ctx: Context, raw: unknown): Promise<unknown> {
    const r = z.object({ phase: z.enum(['before', 'after']), id: z.string().min(1).max(256), name: z.enum(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit']), path: z.string().min(1).max(4096).optional(), failed: z.boolean().default(false), ...resultFields }).strict().parse(raw);
    if (r.phase === 'after') {
      const read = ctx.reads?.get(r.id);
      if (read) ctx.reads!.delete(r.id);
      else {
        if (ctx.native !== r.id) throw new HttpError(409, 'Native tool reservation does not match');
        if (ctx.nativeWrite) this.deps.log.markEffect(ctx, undefined, r.failed);
        ctx.nativeWrite = undefined;
        ctx.native = undefined; ctx.busy = false;
      }
      if (!r.failed) this.deps.models.clearBroken(subscriptionOf(ctx.model));
      if (ctx.worker) {
        this.deps.workers.progress(ctx.turn, ctx.worker, r.name);
        if (!r.failed && r.path && ['Write', 'Edit', 'NotebookEdit'].includes(r.name)) ctx.worker.snapshot.changedFiles = [...new Set([...ctx.worker.snapshot.changedFiles, r.path])].slice(-100);
        this.deps.log.record(ctx.worker);
      }
      const key = `native:${r.name}:${r.path ?? '.'}`;
      // Reads of one batch fail together: the model could not learn from the first before it made the others.
      const earlier = ctx.failures.get(key) ?? 0, count = !r.failed ? 0 : read?.failed.has(key) ? earlier : earlier + 1;
      if (r.failed) for (const open of ctx.reads?.values() ?? []) open.failed.add(key);
      if (count > 1 && count > earlier) ctx.turn.retries++;
      if (count) ctx.failures.set(key, count); else ctx.failures.delete(key);
      if (ctx.worker && r.failed) ctx.worker.snapshot.failures++;
      if (count >= 3) {
        if (ctx.worker) { ctx.worker.snapshot.status = 'escalated:blocked'; ctx.worker.snapshot.summary = 'Same native file operation failed three times'; ctx.worker.controller.abort(new Error('Same native file operation failed three times')); }
        else { ctx.turn.status = 'error'; ctx.turn.controller.abort(new Error('Same native file operation failed three times')); }
      }
      const warning = count === 2 && count > earlier && tokenFeature(this.deps.config, ctx.turn, 'failure_warning')
        ? `This is the second time in a row that ${r.name} failed on ${r.path ?? 'the workspace'}. The next such failure stops ${ctx.worker ? 'you. Try a clearly different approach, or call escalate with what you found.' : 'this turn. Try a clearly different approach, or explain the blocker to the user.'}` : undefined;
      const note = [warning, this.deps.quota.delegationReminder(ctx)].filter(Boolean).join('\n');
      const content = this.repeated(ctx, r);
      if (r.chars !== undefined) this.record(ctx, r.name, (content?.length ?? r.chars) + note.length, r.chars);
      return { recorded: true, ...(note ? { note } : {}), ...(content === undefined ? {} : { content }) };
    }
    const reading = nativeReads.includes(r.name) && tokenFeature(this.deps.config, ctx.turn, 'parallel_reads');
    const read = await this.inTurn(token, ctx, reading, (): OpenRead | undefined => {
      if (nativeWrites.includes(r.name)) this.requireTasks(ctx, r.name);
      if (!r.path && ['Read', ...nativeWrites].includes(r.name)) throw new HttpError(400, 'Native file path is required');
      if (!reading) { ctx.busy = true; return undefined; }
      const open: OpenRead = { at: Infinity, failed: new Set() };
      (ctx.reads ??= new Map()).set(r.id, open);
      return open;
    });
    try {
      const root = workspaceOf(ctx.turn, ctx.worker);
      let candidate = resolve(root, r.path ?? '.');
      while (true) {
        try { candidate = await realpath(candidate); break; }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? '';
          if (code === 'ENOENT' && dirname(candidate) !== candidate) { candidate = dirname(candidate); continue; }
          if (pathFaults[code]) throw new HttpError(400, `Not run: ${pathFaults[code]}. Check the path, for example with Glob`);
          throw error;
        }
      }
      const rel = relative(root, candidate);
      if (rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(403, 'Native path is outside the workspace');
      if (/(?:^|\/)\.credentials\.json(?:$|\/)/.test(candidate) || (r.path && /(?:^|\/)\.credentials\.json(?:$|\/)/.test(r.path))) throw new HttpError(403, 'Credential files are unavailable to model tools');
      if (++ctx.turn.tools > ctx.turn.budget.max_tool_calls) await this.deps.budgets.check(ctx.turn, ctx.signal, 'max_tool_calls');
      if (ctx.turn.tokens >= ctx.turn.budget.max_tokens) await this.deps.budgets.check(ctx.turn, ctx.signal);
      const writes = nativeWrites.includes(r.name);
      await this.deps.approvals.toolPermission(ctx, r.name, { path: r.path }, writes).catch((error: unknown) => {
        const answer = error instanceof Error ? error.message : '';
        if (ctx.signal.aborted || (answer !== 'Approval denied' && answer !== 'Approval expired')) throw error;
        throw new HttpError(403, `Not run: ${answer === 'Approval denied' ? 'the user denied this' : 'nobody answered the request to approve this'} ${r.name}. Do not try it again unless the user asks; say what you wanted to change`);
      });
      if (writes) this.deps.log.markEffect(ctx, r.name);
      if (read) read.at = Date.now();
      else { ctx.nativeWrite = writes; ctx.native = r.id; ctx.nativeAt = Date.now(); }
      return { authorized: true };
    } catch (error) { if (read) ctx.reads!.delete(r.id); else ctx.busy = false; throw error; }
  }
  /** The shorter text for a file the session already read. A failure here must not cost the model its result. */
  private repeated(ctx: Context, r: { name: string; failed: boolean; path?: string | undefined; session?: string | undefined; range?: string | undefined; read?: ReadResult | undefined }): string | undefined {
    if (r.name !== 'Read' || r.failed || !r.path || !r.session || r.range === undefined || !tokenFeature(this.deps.config, ctx.turn, 'repeat_reads')) return undefined;
    try { return this.deps.reads.see(ctx.role, r.session, r.path, r.range, r.read); }
    catch (error) { console.error(`Could not compare a file read: ${String(error)}`); return undefined; }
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
    const sent = name === 'exec' && this.plainExec(token) && isCommandResult(returned) ? plainResult(returned) : JSON.stringify(returned);
    if (ctx) this.measure(ctx, name, sent?.length ?? 0, result && typeof result === 'object' ? rawSizes.get(result) : undefined);
    return returned;
  }
  /** Sizes only. A failure to record them must not cost the call its result. */
  private measure(ctx: Context, name: string, returned: number, raw = returned): void { this.record(ctx, Object.hasOwn(toolSchemas, name) ? name : 'unknown', returned, raw); }
  private record(ctx: Context, name: string, returned: number, raw: number): void {
    try { this.deps.store.recordToolResult(name, ctx.role, ctx.id, raw, returned); }
    catch (error) { console.error(`Could not record a tool result size: ${String(error)}`); }
  }
  private async runTool(token: string, name: string, raw: unknown): Promise<unknown> {
    const ctx = this.contexts.get(token);
    if (!ctx) throw new HttpError(401, 'Expired tool capability');
    if (ctx.turn.operation) throw new HttpError(403, 'Tools are disabled during auxiliary generation');
    if (ctx.summaryOnly) throw new HttpError(403, 'Tools are disabled while writing a handoff summary');
    if (name.startsWith('-') || !this.allowed(ctx).includes(name)) throw new HttpError(403, 'Tool is unavailable for this role');
    const t = ctx.turn;
    let settle!: () => void;
    await this.inTurn(token, ctx, false, () => {
      if (listedWork.includes(name)) this.requireTasks(ctx, name);
      // The orchestrator may work beside its workers; its instructions say how to stay out of their way. A pause would drop them.
      if (name === 'pause_for_quota' && t.active.size) throw new HttpError(409, 'Wait for the running workers before pausing');
      ctx.busy = true;
      ctx.settled = new Promise<void>(resolve => { settle = resolve; });
    });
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
