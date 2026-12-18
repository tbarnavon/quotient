import { randomBytes, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { Config, Model } from './config.js';
import { HttpError } from './http.js';
import { brief, instructions } from './prompts.js';
import type { Sandbox } from './spawner.js';
import { Store, QuotaNotes, type Chat } from './store.js';
import { emptyUsage, totalUsage, type Usage, type Event, type Provider } from './types.js';

export type WorkerStatus = { id: string; model: string; status: string; step: string; summary: string; tokens: number; startedAt: number; lastProgressAt: number; failures: number };
type Worker = { snapshot: WorkerStatus; controller: AbortController; done: Promise<void>; error?: string };
type Turn = { chat: Chat; id: string; original: string; controller: AbortController; workers: Map<string, Worker>; active: Set<Worker>; tokens: number; delegations: number; tools: number; sandboxes: Set<string>; sink: (event: Event) => void; status: string };
type Context = { id: string; turn: Turn; role: 'orchestrator' | 'worker'; signal: AbortSignal; worker?: Worker; busy: boolean; native?: string; failures: Map<string, number> };

export const toolSchemas = {
  exec: z.object({ command: z.string().min(1).max(65536), timeout_ms: z.number().int().min(100).max(120000).default(30000) }).strict(),
  get_usage: z.object({}).strict(),
  start_worker: z.object({ model: z.string(), task: z.string().min(1).max(65536), context: z.string().max(65536) }).strict(),
  get_worker_status: z.object({ id: z.uuid() }).strict(),
  wait_worker: z.object({ id: z.uuid(), timeout_ms: z.number().int().min(100).max(60000).default(30000) }).strict(),
  stop_worker: z.object({ id: z.uuid() }).strict(),
  report_progress: z.object({ step: z.string().max(2000), done: z.string().max(4000), next: z.string().max(4000) }).strict(),
  escalate: z.object({ status: z.enum(['blocked', 'needs_decision', 'scope_too_large']), report: z.string().min(1).max(16000) }).strict(),
};
export const workerTools = ['exec', 'get_usage', 'report_progress', 'escalate'];
export const orchestratorTools = ['exec', 'get_usage', 'start_worker', 'get_worker_status', 'wait_worker', 'stop_worker'];
export class Orchestrator {
  private turns = new Map<string, Turn>();
  private contexts = new Map<string, Context>();
  private notes = new Map<string, QuotaNotes>();
  constructor(readonly config: Config, readonly store: Store, private providers: Record<string, Provider>, private sandbox: Sandbox, public toolUrl = '') {}
  private emit(t: Turn, event: Event): void { this.store.event(t.id, event); t.sink(event); }
  private model(id: string): Model {
    const model = this.config.models.find(m => m.id === id);
    if (!model) throw new HttpError(400, 'Unknown model');
    if (model.provider === 'codex') throw new HttpError(400, 'Codex event parsing is implemented, but execution is disabled in v0 until its native file tools can be securely isolated');
    return model;
  }
  async turn(chatId: string, prompt: string, sink: (event: Event) => void, signal?: AbortSignal): Promise<string> {
    const chat = this.store.chat(chatId);
    if (!chat) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'A turn is already running in this chat');
    this.model(chat.model);
    const controller = new AbortController();
    const forward = () => controller.abort(signal?.reason);
    if (signal?.aborted) forward(); else signal?.addEventListener('abort', forward, { once: true });
    const t: Turn = { chat, id: this.store.prompt(chat.id, prompt), original: prompt, controller, workers: new Map(), active: new Set(), tokens: 0, delegations: 0, tools: 0, sandboxes: new Set(), sink, status: 'ok' };
    this.turns.set(chatId, t);
    const timer = setTimeout(() => { t.status = 'timed_out'; controller.abort(new Error('Prompt timeout exceeded')); }, this.config.budget.timeout_ms);
    try {
      this.emit(t, { type: 'start', promptId: t.id });
      let notes = this.notes.get(chatId);
      if (!notes) { notes = new QuotaNotes(this.config.quota.step_percent); this.notes.set(chatId, notes); }
      for (const q of this.store.quotas()) notes.update(q);
      const note = notes.take();
      if (note) this.emit(t, { type: 'quota_note', text: note });
      await this.call(t, this.model(chat.model), `${note}\n${prompt}`, 'orchestrator', controller.signal);
      if (t.active.size) { for (const w of t.active) w.controller.abort(new Error('Orchestrator ended without waiting')); await Promise.all([...t.active].map(w => w.done)); t.status = 'error'; }
    } catch (e) {
      if (t.status === 'ok') t.status = controller.signal.aborted ? 'cancelled' : 'error';
      this.emit(t, { type: 'error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', forward);
      controller.abort();
      await Promise.all([...t.workers.values()].map(w => w.done));
      for (const id of t.sandboxes) {
        try { await this.sandbox.stop(id); } catch (e) { t.status = 'error'; this.emit(t, { type: 'error', message: `Sandbox cleanup failed: ${String(e)}` }); }
      }
      this.store.finishPrompt(t.id, t.status);
      this.turns.delete(chatId);
      this.emit(t, { type: 'done', status: t.status, tokens: t.tokens, delegations: t.delegations });
    }
    return t.status;
  }
  private async call(t: Turn, model: Model, prompt: string, role: 'orchestrator' | 'worker', signal: AbortSignal, worker?: Worker): Promise<void> {
    const provider = this.providers[model.provider];
    if (!provider) throw new Error('Provider unavailable');
    signal.throwIfAborted();
    if (t.tokens >= this.config.budget.max_tokens) throw new Error('Prompt token budget exhausted');
    const id = this.store.conversation(t.id, model.provider, model.model, role);
    const token = randomBytes(32).toString('hex');
    this.contexts.set(token, { id, turn: t, role, signal, worker, busy: false, failures: new Map() });
    let usage: Usage = emptyUsage(), hasUsage = false, session: string | undefined, status = 'ok', output = '';
    const started = Date.now();
    try {
      for await (const event of provider.run({ model: model.model, prompt, instructions: instructions(this.config.models, role, this.config.budget, this.config.orchestrator.parallelism), cwd: t.chat.workspace, identity: role === 'orchestrator' ? t.chat.id : id, sessionId: role === 'orchestrator' ? t.chat.session_id ?? undefined : undefined, mcpUrl: this.toolUrl, mcpToken: token, role, signal })) {
        signal.throwIfAborted();
        if (event.type === 'session') {
          session = event.id;
          if (role === 'orchestrator') this.store.session(t.chat.id, session);
        }
        if (event.type === 'text') {
          output += event.text;
          if (worker) worker.snapshot.summary = output.slice(-32000);
        }
        if (event.type === 'usage') {
          const delta = totalUsage(event.usage);
          usage = { input: usage.input + event.usage.input, output: usage.output + event.usage.output, cacheRead: usage.cacheRead + event.usage.cacheRead, cacheWrite: usage.cacheWrite + event.usage.cacheWrite, estimated: usage.estimated || event.usage.estimated };
          hasUsage = true; t.tokens += delta;
          if (worker) worker.snapshot.tokens += delta;
          if (t.tokens >= this.config.budget.max_tokens) { t.status = 'budget_exhausted'; t.controller.abort(new Error('Prompt token budget exhausted')); }
        }
        if (event.type === 'quota') {
          this.store.quota(event.quota);
          for (const note of this.notes.values()) note.update(event.quota);
        }
        if (event.type === 'error') {
          status = event.rateLimited ? 'quota_hit' : 'error';
          if (!worker) t.status = status;
          if (worker) worker.error = event.message;
          if (event.rateLimited) this.store.quota({ subscription: model.provider, window: 'unknown', percent: null, resetsAt: null, limited: true, source: 'cli_error' });
        }
        if (worker && (event.type === 'text' || event.type === 'tool')) worker.snapshot.lastProgressAt = Date.now();
        this.emit(t, { ...event, role, conversationId: id, ...(worker ? { workerId: worker.snapshot.id } : {}) });
      }
      if (status !== 'ok' && worker) worker.snapshot.status = status;
    } catch (e) {
      status = signal.aborted ? (worker?.snapshot.status.startsWith('escalated') ? 'escalated' : 'cancelled') : 'error';
      if (worker) {
        if (worker.snapshot.status === 'running') worker.snapshot.status = status;
        worker.error = e instanceof Error ? e.message : String(e);
      } else throw e;
    } finally {
      if (this.contexts.get(token)?.native) { status = 'error'; if (worker) worker.error = 'Native tool completion was not confirmed'; else t.status = 'error'; }
      this.contexts.delete(token);
      if (t.sandboxes.has(id)) {
        try { await this.sandbox.stop(id); t.sandboxes.delete(id); }
        catch (error) { status = 'error'; if (worker) { worker.error = String(error); worker.snapshot.status = 'error'; } else t.status = 'error'; this.emit(t, { type: 'error', conversationId: id, message: 'Conversation sandbox cleanup failed' }); }
      }
      if (!hasUsage) {
        usage = { ...emptyUsage(), input: Math.ceil(prompt.length / 4), output: Math.ceil(output.length / 4), estimated: true };
        t.tokens += totalUsage(usage);
        if (worker) worker.snapshot.tokens = totalUsage(usage);
      }
      this.store.finishConversation(id, status, session, usage, Date.now() - started, hasUsage);
      if (worker && worker.snapshot.status === 'running') worker.snapshot.status = status;
    }
  }
  private routeAllowed(model: Model): void {
    const blocked = this.store.quotas().some(q => {
      const family = /(?:^|_)(opus|sonnet)(?:_|$)/.exec(q.window)?.[1];
      if (family && !model.model.toLowerCase().includes(family)) return false;
      return q.subscription === model.provider && (q.limited || (q.percent !== null && q.percent >= this.config.quota.switch_percent));
    });
    if (blocked) throw new Error(`${model.provider} is above the quota switch threshold or rate-limited; choose another subscription or wait`);
  }
  private worker(t: Turn, id: string): Worker {
    const worker = t.workers.get(id);
    if (!worker) throw new HttpError(404, 'Worker is not part of this prompt');
    return worker;
  }
  hasContext(token: string): boolean { return this.contexts.has(token); }
  async nativeTool(token: string, raw: unknown): Promise<unknown> {
    const ctx = this.contexts.get(token);
    if (!ctx) throw new HttpError(401, 'Expired tool capability');
    const r = z.object({ phase: z.enum(['before', 'after']), id: z.string().min(1).max(256), name: z.enum(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit']), path: z.string().min(1).max(4096).optional(), failed: z.boolean().default(false) }).strict().parse(raw);
    if (r.phase === 'after') {
      if (ctx.native !== r.id) throw new HttpError(409, 'Native tool reservation does not match');
      ctx.native = undefined; ctx.busy = false;
      const key = `native:${r.name}:${r.path ?? '.'}`;
      const count = r.failed ? (ctx.failures.get(key) ?? 0) + 1 : 0;
      if (count) ctx.failures.set(key, count); else ctx.failures.delete(key);
      if (ctx.worker && r.failed) ctx.worker.snapshot.failures++;
      if (count >= 3) {
        if (ctx.worker) { ctx.worker.snapshot.status = 'escalated:blocked'; ctx.worker.snapshot.summary = 'Same native file operation failed three times'; ctx.worker.controller.abort(new Error('Same native file operation failed three times')); }
        else { ctx.turn.status = 'error'; ctx.turn.controller.abort(new Error('Same native file operation failed three times')); }
      }
      return { recorded: true };
    }
    ctx.signal.throwIfAborted();
    if (ctx.busy) throw new HttpError(409, 'Only one tool call at a time is allowed');
    if (ctx.role === 'orchestrator' && ctx.turn.active.size) throw new HttpError(409, 'Wait for the current worker before doing other work');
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
      if (r.path && /(?:^|\/)\.credentials\.json(?:$|\/)/.test(r.path)) throw new HttpError(403, 'Credential files are unavailable to model tools');
      if (++ctx.turn.tools > this.config.budget.max_tool_calls) { ctx.turn.status = 'budget_exhausted'; ctx.turn.controller.abort(new Error('Tool-call budget exhausted')); throw new Error('Tool-call budget exhausted'); }
      if (ctx.turn.tokens >= this.config.budget.max_tokens) throw new Error('Prompt token budget exhausted');
      ctx.native = r.id;
      return { authorized: true };
    } catch (error) { ctx.busy = false; throw error; }
  }
  async tool(token: string, name: string, raw: unknown): Promise<unknown> {
    const ctx = this.contexts.get(token);
    if (!ctx) throw new HttpError(401, 'Expired tool capability');
    const allowed = ctx.role === 'worker' ? workerTools : orchestratorTools;
    if (!allowed.includes(name)) throw new HttpError(403, 'Tool is unavailable for this role');
    if (ctx.busy) throw new HttpError(409, 'Only one tool call at a time is allowed');
    ctx.signal.throwIfAborted();
    const t = ctx.turn;
    if (ctx.role === 'orchestrator' && t.active.size && !['wait_worker', 'get_worker_status', 'stop_worker', ...(this.config.orchestrator.parallelism.enabled ? ['start_worker', 'get_usage'] : [])].includes(name)) throw new HttpError(409, 'Wait for the current worker before doing other work');
    if (++t.tools > this.config.budget.max_tool_calls) { t.status = 'budget_exhausted'; t.controller.abort(new Error('Tool-call budget exhausted')); throw new Error('Tool-call budget exhausted'); }
    if (t.tokens >= this.config.budget.max_tokens) throw new Error('Prompt token budget exhausted');
    ctx.busy = true;
    try {
      const args = toolSchemas[name as keyof typeof toolSchemas].parse(raw) as Record<string, any>;
      if (name === 'get_usage') return { ...this.store.usage() as object, prompt: { tokens: t.tokens, delegations: t.delegations, budget: this.config.budget }, models: this.config.models };
      if (name === 'start_worker') {
        if (t.active.size >= (this.config.orchestrator.parallelism.enabled ? this.config.orchestrator.parallelism.max_workers : 1)) throw new HttpError(409, 'Per-chat worker limit reached');
        if (t.delegations >= this.config.budget.max_delegations) throw new Error('Delegation budget exhausted');
        const model = this.model(args.model); this.routeAllowed(model);
        if (!(await this.providers[model.provider].auth()).loggedIn) throw new Error(`${model.provider} is not logged in`);
        t.delegations++;
        const w: Worker = { snapshot: { id: randomUUID(), model: model.id, status: 'running', step: 'recon', summary: '', tokens: 0, startedAt: Date.now(), lastProgressAt: Date.now(), failures: 0 }, controller: new AbortController(), done: Promise.resolve() };
        t.active.add(w); t.workers.set(w.snapshot.id, w);
        const workerSignal = AbortSignal.any([t.controller.signal, w.controller.signal]);
        w.done = this.call(t, model, brief(t.original, args.task, args.context), 'worker', workerSignal, w)
          .catch(e => { w.snapshot.status = 'error'; w.error = String(e); })
          .finally(() => { t.active.delete(w); this.emit(t, { type: 'worker_done', ...w.snapshot, error: w.error }); });
        this.emit(t, { type: 'worker_started', ...w.snapshot });
        return { ...w.snapshot };
      }
      if (['get_worker_status', 'wait_worker', 'stop_worker'].includes(name)) {
        const w = this.worker(t, args.id);
        if (name === 'stop_worker') { w.controller.abort(new Error('Worker stopped')); await w.done; }
        if (name === 'wait_worker') {
          let timer: NodeJS.Timeout | undefined;
          try { await Promise.race([w.done, new Promise<void>(resolve => { timer = setTimeout(resolve, args.timeout_ms); })]); }
          finally { if (timer) clearTimeout(timer); }
        }
        return { ...w.snapshot, error: w.error, elapsed_ms: Date.now() - w.snapshot.startedAt, idle_ms: Date.now() - w.snapshot.lastProgressAt };
      }
      if (name === 'report_progress') {
        ctx.worker!.snapshot.step = args.step; ctx.worker!.snapshot.lastProgressAt = Date.now();
        this.emit(t, { type: 'progress', workerId: ctx.worker!.snapshot.id, ...args });
        return { recorded: true };
      }
      if (name === 'escalate') {
        ctx.worker!.snapshot.status = `escalated:${args.status}`; ctx.worker!.snapshot.summary = args.report;
        ctx.worker!.controller.abort(new Error(args.report));
        return { recorded: true };
      }
      if (!t.sandboxes.has(ctx.id)) { t.sandboxes.add(ctx.id); await this.sandbox.create(ctx.id, t.chat.workspace, { chatId: t.chat.id, role: ctx.role }, ctx.signal); }
      const command = args.command;
      const result = await this.sandbox.exec(ctx.id, command, args.timeout_ms ?? 30000, ctx.signal);
      const failed = result.exitCode !== 0 || result.timedOut;
      if (failed) {
        const count = (ctx.failures.get(command) ?? 0) + 1; ctx.failures.set(command, count);
        if (ctx.worker) ctx.worker.snapshot.failures++;
        if (count >= 3) {
          if (ctx.worker) { ctx.worker.snapshot.status = 'escalated:blocked'; ctx.worker.snapshot.summary = 'Same command failed three times'; ctx.worker.controller.abort(new Error('Same command failed three times')); }
          else { t.status = 'error'; t.controller.abort(new Error('Same command failed three times')); }
        }
      } else ctx.failures.delete(command);
      return result;
    } finally { ctx.busy = false; }
  }
  setModel(chatId: string, model: string): void {
    if (!this.store.chat(chatId)) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'Cannot change model during a turn');
    this.model(model); this.store.setModel(chatId, model);
  }
  stop(chatId: string): void { const turn = this.turns.get(chatId); if (!turn) throw new HttpError(404, 'No active turn'); turn.controller.abort(new Error('Turn stopped')); }
  async close(): Promise<void> {
    for (const t of this.turns.values()) t.controller.abort(new Error('Server shutting down'));
    while (this.turns.size) await new Promise<void>(resolve => setImmediate(resolve));
  }
}
