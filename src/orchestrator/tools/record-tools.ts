import { openTasks, type Task } from '../../task-list.js';
import { modelKeyOf, modelKeyString } from '../../cheat-sheet.js';
import { HttpError } from '../../http.js';
import { readUsageSql } from '../../analytics-query.js';
import { quotaRates } from '../../quota-rates.js';
import { quotaForecasts } from '../../quota-forecast.js';
import { memoryKey } from '../../memory.js';
import type { GuideTarget } from '../../prompting.js';
import { futureReset } from '../../provider-limits.js';
import { Store } from '../../store.js';
import type { ToolHandler, ToolDeps } from './handler.js';

/** Rounded to keep the tool result short. */
function recentQuotaRates(store: Store) {
  const now = Date.now();
  const round = (value: number) => Number(value.toPrecision(3));
  return quotaRates(store, now - 30 * 86_400_000, now).map(rate => ({ ...rate,
    percentPerMillion: round(rate.percentPerMillion), percentPerMillionWeighted: round(rate.percentPerMillionWeighted),
    cacheReadShare: round(rate.cacheReadShare), percentObserved: round(rate.percentObserved) }));
}
/** Tools that record or read something: tasks, budget, usage, memory, notes, proposals and quota decisions. */
export function recordTools(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    request_budget: async (ctx, args) => {
      const t = ctx.turn;
      const requested = Object.fromEntries(['max_tokens', 'max_tool_calls', 'max_delegations'].filter(key => args[key] !== undefined).map(key => [key, args[key]]));
      if (!Object.keys(requested).length) throw new HttpError(400, 'Specify a budget increase');
      await deps.budgets.increase(t, requested, args.reason, ctx.signal);
      return { budget: { ...t.budget } };
    },
    update_tasks: async (ctx, args) => {
      const t = ctx.turn;
      t.tasks = args.tasks as Task[]; t.sinceTasks = 0;
      deps.log.emit(t, { type: 'tasks', tasks: t.tasks });
      return { recorded: true, open: openTasks(t.tasks).length };
    },
    record_task: async (ctx, args) => {
      const t = ctx.turn;
      t.taskType = args.task_type; deps.store.recordTask(t.id, args.task_type, args.summary);
      return { recorded: true };
    },
    read_sql: async (ctx, args) => await readUsageSql(deps.store.path, args.sql, ctx.signal),
    get_usage: async (ctx, args) => {
      const t = ctx.turn;
      // The history and catalog are long and stay in the conversation, so they come only on request.
      const all = args.detail ? { ...deps.store.usage() as object, models: deps.models.forPrompt(t, ctx.role) } : { quotas: deps.store.quotas() };
      return { ...all, quotaRates: recentQuotaRates(deps.store), quotaForecasts: quotaForecasts(deps.store), prompt: { tokens: t.tokens, delegations: t.delegations, budget: t.budget }, account_preference: ctx.role === 'orchestrator' && t.orchestratorMode ? deps.quota.accountPreference(t) : undefined };
    },
    remember: async (ctx, args) => {
      const t = ctx.turn;
      return { notes: deps.memory.change(await memoryKey(t.chat.workspace, deps.config), args.id ?? null, args.text) };
    },
    record_model_note: async (ctx, args) => {
      const t = ctx.turn;
      const model = deps.models.model(args.model);
      if (args.scope === 'project' && t.chat.workspace_kind !== 'project') throw new HttpError(400, 'This chat has no project; use the global scope');
      const result = deps.cheatSheet.proposeNote({ ...modelKeyOf(model), kind: args.kind, text: args.text, scope: args.scope === 'project' ? t.chat.workspace : null,
        source_chat: t.chat.id, source_prompt: t.id, cli_version: deps.models.cliVersionOf(model.provider) }, t.notesProposed);
      if (result.recorded) t.notesProposed++;
      return { ...result, status: result.recorded ? 'pending_review' : 'skipped' };
    },
    report_bug: async (ctx, args) => {
      const t = ctx.turn, model = ctx.model;
      const status = deps.store.recordBug({ chat: t.chat.id, prompt: t.id, role: ctx.role, model: model.id, cliVersion: deps.models.cliVersionOf(model.provider),
        tool: args.tool ?? null, summary: args.summary, details: args.details });
      if (status !== 'recorded') return { recorded: false, reason: status === 'duplicate' ? 'Already reported in this prompt' : 'This prompt has reached its limit of bug reports' };
      // On one line, as a client without notices gets it as a quoted line.
      const text = `${ctx.role === 'worker' ? 'Worker ' : ''}${model.name ?? model.model} reported a Quotient bug${args.tool ? ` (${args.tool})` : ''}: ${args.summary}`.replace(/\s+/g, ' ');
      deps.log.emit(t, { type: 'bug_report', role: ctx.role, text, ...(ctx.worker ? { workerId: ctx.worker.snapshot.id } : {}) });
      return { recorded: true };
    },
    propose_model_profile: async (ctx, args) => {
      const t = ctx.turn;
      const model = deps.models.model(args.model);
      if (!t.research?.targets.has(modelKeyString(modelKeyOf(model)))) throw new HttpError(403, 'This model is not part of the current research run');
      const proposed = deps.cheatSheet.proposeItems(modelKeyOf(model), args.items, t.id);
      // Counts as researched now, so a run that fails later does not research it again.
      deps.cheatSheet.markResearched([modelKeyOf(model)]);
      return proposed;
    },
    propose_prompt_guide: async (ctx, args) => {
      const t = ctx.turn;
      if (!t.research?.guideProviders.has(args.provider)) throw new HttpError(403, 'This provider’s guide is not part of the current research run');
      let target: GuideTarget = { kind: 'provider', provider: args.provider };
      if (args.model) {
        const model = deps.models.model(args.model);
        if (model.provider !== args.provider) throw new HttpError(400, 'That model belongs to another provider');
        target = { kind: 'model', provider: model.provider, model: model.model };
      }
      const proposed = deps.prompting.proposeFromResearch(target, args.text, args.source_urls, t.id);
      deps.prompting.markResearched([args.provider]);
      return proposed;
    },
    propose_prompt_guide_change: async (ctx, args) => {
      const t = ctx.turn;
      let target: GuideTarget;
      if (args.model) { const model = deps.models.model(args.model); target = { kind: 'model', provider: model.provider, model: model.model }; }
      else {
        if (!deps.providers[args.provider!]) throw new HttpError(400, 'Unknown provider');
        target = { kind: 'provider', provider: args.provider! };
      }
      if (args.worker_id) deps.workers.find(t, args.worker_id);
      const result = deps.prompting.proposeAddition(target, args.addition, args.reason, { chat: t.chat.id, prompt: t.id, ...(args.worker_id ? { worker: args.worker_id } : {}) }, t.guidesProposed);
      if (result.recorded) t.guidesProposed++;
      return { ...result, status: result.recorded ? 'pending_review' : 'skipped' };
    },
    record_quota_decision: async (ctx, args) => {
      const t = ctx.turn;
      if (!t.quotaBlocks.size) throw new HttpError(409, 'This run has no observed quota block');
      t.run!.decision = args.reason;
      deps.log.saveRun(t);
      return { recorded: true };
    },
    pause_for_quota: async (ctx, args) => {
      const t = ctx.turn;
      const run = t.run!;
      if (!t.quotaBlocks.has(args.model)) throw new HttpError(409, 'This run has no observed quota block for that model');
      const resetAt = futureReset(t.quotaBlocks.get(args.model));
      t.status = run.status = 'quota_hit';
      run.resetAt = resetAt;
      run.decision = args.reason;
      deps.log.saveRun(t);
      deps.log.emit(t, { type: 'error', role: 'orchestrator', message: args.reason, rateLimited: true, ...(resetAt ? { resetAt } : {}) });
      return { status: 'quota_hit', resetAt: resetAt ?? null };
    },
  };
}
