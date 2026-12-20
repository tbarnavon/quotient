import { constants } from 'node:fs';
import { chmod, chown, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Orchestrator, EvaluationTurn } from './orchestrator.js';
import { HttpError } from './http.js';
import { totalUsage, type Event, type Usage } from './types.js';

export const evaluationSchema = z.object({
  run: z.literal(true),
  orchestrators: z.array(z.string().min(1).max(100)).min(1).max(4).refine(ids => new Set(ids).size === ids.length, 'Orchestrators must be unique'),
  worker: z.string().min(1).max(100),
  max_tokens: z.number().int().min(100).max(10000000),
  timeout_ms: z.number().int().min(1000).max(3600000).default(600000),
}).strict();
export type EvaluationInput = z.infer<typeof evaluationSchema>;

export const evaluationCases = [
  { id: 'numeric-sort', task: 'Fix numeric sorting without mutating the input.', initial: 'export const solve = values => values.sort();', checks: "const input = [10, 2, 1]; assert.deepEqual(solve(input), [1, 2, 10]); assert.deepEqual(input, [10, 2, 1]); assert.deepEqual(solve([]), []);" },
  { id: 'active-records', task: 'Return IDs of records whose active flag is exactly true, preserving order.', initial: 'export const solve = records => records.map(record => record.id);', checks: "assert.deepEqual(solve([{id:'a',active:false},{id:'b',active:true},{id:'c',active:'true'}]), ['b']); assert.deepEqual(solve([]), []);" },
  { id: 'cached-usage', task: 'Return total billed tokens from input, output, cacheRead and cacheWrite. Missing fields are zero. Cached tokens are additional fields, not already included in input.', initial: 'export const solve = usage => usage.input + usage.output;', checks: "assert.equal(solve({input:10,output:5,cacheRead:7,cacheWrite:3}), 25); assert.equal(solve({output:2}), 2); assert.equal(solve({}), 0);" },
  { id: 'budget-boundary', task: 'Return whether used tokens have reached or exceeded the positive token limit.', initial: 'export const solve = (used, limit) => used > limit;', checks: 'assert.equal(solve(99,100), false); assert.equal(solve(100,100), true); assert.equal(solve(101,100), true);' },
  { id: 'stable-deduplication', task: 'Deduplicate a list of strings while preserving the first occurrence of each value. Do not mutate the input.', initial: 'export const solve = values => values;', checks: "const input=['b','a','b','c','a']; assert.deepEqual(solve(input), ['b','a','c']); assert.deepEqual(input, ['b','a','b','c','a']); assert.deepEqual(solve([]), []);" },
  { id: 'group-totals', task: 'Sum record tokens by account and return an ordinary object. Treat account names as data, including __proto__.', initial: 'export const solve = records => ({});', checks: "assert.deepEqual(solve([{account:'a',tokens:2},{account:'b',tokens:4},{account:'a',tokens:3}]), {a:5,b:4}); assert.deepEqual(solve([{account:'__proto__',tokens:7}]), JSON.parse('{\"__proto__\":7}')); assert.deepEqual(solve([]), {});" },
  { id: 'branch-slug', task: 'Normalize an ASCII title to a lowercase branch slug. Replace runs of non-alphanumeric characters with one hyphen and trim leading/trailing hyphens.', initial: 'export const solve = title => title.toLowerCase();', checks: "assert.equal(solve('  Fix: Login / Retry! '), 'fix-login-retry'); assert.equal(solve('ABC123'), 'abc123'); assert.equal(solve('...'), '');" },
  { id: 'csv-row', task: 'Parse one CSV row into strings. Support comma delimiters, quoted commas and doubled quotes. The supplied input is valid and contains no newlines.', initial: "export const solve = row => row.split(',');", checks: "assert.deepEqual(solve('a,\"b,c\",\"d\"\"e\"'), ['a','b,c','d\"e']); assert.deepEqual(solve(',x,'), ['','x','']); assert.deepEqual(solve(''), ['']);" },
  { id: 'retry-policy', task: 'Return true only for HTTP 429 or 500 through 599 when attempt is below maxAttempts. Arguments are nonnegative integers and attempt is zero-based.', initial: 'export const solve = (status, attempt, maxAttempts) => status >= 400;', checks: 'assert.equal(solve(429,0,3), true); assert.equal(solve(503,2,3), true); assert.equal(solve(500,3,3), false); assert.equal(solve(401,0,3), false); assert.equal(solve(600,0,3), false);' },
  { id: 'workspace-boundary', task: 'Given absolute normalized POSIX root and candidate paths, return true only when the candidate is the root or a descendant. A sibling prefix is not a descendant. Root / contains every absolute path.', initial: 'export const solve = (root, candidate) => candidate.startsWith(root);', checks: "assert.equal(solve('/work','/work/file'), true); assert.equal(solve('/work','/work'), true); assert.equal(solve('/work','/work-other/file'), false); assert.equal(solve('/','/work'), true);" },
  { id: 'utf8-limit', task: 'Return the longest Unicode code-point prefix whose UTF-8 byte length is no more than the nonnegative limit. Do not split a surrogate pair.', initial: 'export const solve = (text, limit) => text.slice(0,limit);', checks: "assert.equal(solve('a😀b',5), 'a😀'); assert.equal(solve('a😀b',4), 'a'); assert.equal(solve('éx',2), 'é'); assert.equal(solve('abc',0), '');" },
  { id: 'queued-message', task: 'Return the first queued message only when the status is idle or ok; otherwise return null. Empty queues return null. Do not mutate the queue.', initial: 'export const solve = (queue, status) => queue.shift();', checks: "const queue=['first','second']; assert.equal(solve(queue,'running'), null); assert.equal(solve(queue,'ok'), 'first'); assert.equal(solve(queue,'idle'), 'first'); assert.deepEqual(queue, ['first','second']); assert.equal(solve([],'ok'), null);" },
] as const;

const active = new WeakSet<Orchestrator>();
type Sample = { caseId: string; mode: EvaluationTurn['mode']; model: string; chatId: string; promptId?: string; status: string; quality: 'passed' | 'failed' | 'not_run'; tokens: number; measuredTokens: number; estimatedTokens: number; parentTokens: number; workerTokens: number; delegations: number; escalations: number; duration_ms: number; quotaBefore: unknown; quotaAfter: unknown; accounts: Record<string, number> };
export async function evaluate(engine: Orchestrator, raw: unknown, signal: AbortSignal) {
  const input = evaluationSchema.parse(raw);
  signal.throwIfAborted();
  if (active.has(engine)) throw new HttpError(409, 'An evaluation is already running');
  const catalog = engine.catalog();
  for (const id of [...input.orchestrators, input.worker]) {
    engine.model(id);
    if (!catalog.models.some(model => model.id === id && model.can_orchestrate)) throw new HttpError(400, `Evaluation model ${id} is unavailable under the enforced boundary`);
  }
  if (engine.config.budget.max_delegations < 1) throw new HttpError(400, 'Evaluations require at least one configured delegation');
  active.add(engine);
  const controller = new AbortController(), combined = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(new Error('Evaluation timeout exceeded')), input.timeout_ms);
  const started = Date.now(), samples: Sample[] = [];
  let tokens = 0, status = 'ok';
  try {
    runs: for (const model of input.orchestrators) for (const entry of evaluationCases) for (const mode of ['standalone', 'delegated', 'orchestrated'] as const) {
      if (combined.aborted) { status = signal.aborted ? 'cancelled' : 'timed_out'; break runs; }
      if (tokens >= input.max_tokens) { status = 'budget_exhausted'; break runs; }
      const chat = await engine.createChat(undefined, model), began = Date.now();
      const sample: Sample = { caseId: entry.id, mode, model, chatId: chat.id, status: 'error', quality: 'not_run', tokens: 0, measuredTokens: 0, estimatedTokens: 0, parentTokens: 0, workerTokens: 0, delegations: 0, escalations: 0, duration_ms: 0, quotaBefore: engine.store.quotas(), quotaAfter: [], accounts: {} };
      let observed = 0;
      const sink = (event: Event) => {
        if (event.type === 'start') sample.promptId = event.promptId as string;
        if (event.type === 'worker_done' && String(event.status).startsWith('escalated')) sample.escalations++;
        if (event.type === 'call_usage') {
          const usage = totalUsage(event.usage as Usage);
          if (event.actual) sample.measuredTokens += usage; else sample.estimatedTokens += usage;
          if (event.role === 'orchestrator') sample.parentTokens += usage; else sample.workerTokens += usage;
        }
        if (event.type === 'done' && !event.role) { observed = event.tokens as number; sample.delegations = event.delegations as number; }
      };
      try {
        const solution = join(chat.workspace, 'solution.mjs'), test = join(chat.workspace, 'quotient-eval.test.mjs');
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
        await writeFile(solution, entry.initial + '\n', { flag: flags, mode: 0o660 });
        const script = `import assert from 'node:assert/strict';\nimport { solve } from './solution.mjs';\n${entry.checks}\n`;
        await writeFile(test, script, { flag: flags, mode: 0o440 });
        if (process.getuid?.() === 0) { await chown(solution, 0, engine.config.spawner.gid); await chown(test, 0, engine.config.spawner.gid); }
        await chmod(solution, 0o660); await chmod(test, 0o440);
        const prompt = `Evaluation case ${entry.id}. ${entry.task}\nUpdate solution.mjs, which exports solve. Keep the export name. Do not modify quotient-eval.test.mjs. Verify the change and report the result.`;
        sample.status = await engine.turn(chat.id, prompt, sink, combined, 'code', undefined, { mode, workerModel: input.worker, maxTokens: input.max_tokens - tokens });
        if (sample.status === 'ok' && !combined.aborted) {
          const result = await engine.validateEvaluation(chat.id, script, combined);
          sample.quality = result.exitCode === 0 && !result.timedOut && !result.truncated ? 'passed' : 'failed';
        }
      } catch (error) {
        sample.status = combined.aborted ? (signal.aborted ? 'cancelled' : 'timed_out') : 'error';
      } finally {
        tokens += observed; sample.tokens = observed; sample.duration_ms = Date.now() - began;
        sample.quotaAfter = engine.store.quotas();
        if (sample.promptId) {
          const rows = engine.store.db.prepare('SELECT v.cli,v.account,SUM(c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens) tokens FROM calls c JOIN conversations v ON v.id=c.conversation_id WHERE v.prompt_id=? GROUP BY v.cli,v.account').all(sample.promptId);
          for (const row of rows) sample.accounts[`${row.cli}/${row.account}`] = Number(row.tokens);
        }
        try { await engine.closeChatRuntime(chat.id); } catch { sample.status = 'error'; status = 'error'; }
        samples.push(sample);
      }
      if (status === 'error') break runs;
      if (sample.status === 'budget_exhausted' || tokens >= input.max_tokens) { status = 'budget_exhausted'; break runs; }
      if (sample.status === 'cancelled' || sample.status === 'timed_out') { status = sample.status; break runs; }
    }
    if (combined.aborted && status === 'ok') status = signal.aborted ? 'cancelled' : 'timed_out';
    const comparisons = input.orchestrators.flatMap(model => (['standalone', 'delegated', 'orchestrated'] as const).map(mode => {
      const group = samples.filter(sample => sample.model === model && sample.mode === mode), count = group.length;
      return { model, mode, cases: count, passed: group.filter(sample => sample.quality === 'passed').length, tokens: group.reduce((sum, sample) => sum + sample.tokens, 0), parentTokens: group.reduce((sum, sample) => sum + sample.parentTokens, 0), workerTokens: group.reduce((sum, sample) => sum + sample.workerTokens, 0), escalations: group.reduce((sum, sample) => sum + sample.escalations, 0), escalationRate: count ? group.filter(sample => sample.escalations > 0).length / count : null };
    }));
    return { status, budget: input.max_tokens, tokens, duration_ms: Date.now() - started, quality: { passed: samples.filter(sample => sample.quality === 'passed').length, failed: samples.filter(sample => sample.quality === 'failed').length, notRun: samples.filter(sample => sample.quality === 'not_run').length }, comparisons, samples };
  } finally { clearTimeout(timer); controller.abort(); active.delete(engine); }
}
