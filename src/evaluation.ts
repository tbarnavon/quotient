import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, chown, mkdir, open } from 'node:fs/promises';
import { dirname, join, normalize, isAbsolute, sep } from 'node:path';
import { z } from 'zod';
import type { Orchestrator } from './orchestrator.js';
import { HttpError } from './http.js';
import { budgetUsage, totalUsage, type Event, type Usage } from './types.js';
import { largeEvaluationCases, mediumEvaluationCases, workspaceEvaluationCheck } from './evaluation-cases.js';
import type { EvaluationSample } from './store.js';
import { tokenFeatures, type TokenFeature } from './token-features.js';
import { tokenWeights } from './token-weights.js';

const evaluationSizes = ['small', 'medium', 'large'] as const;
// A large case takes longer than the default turn timeout, which covers an unattended turn's whole duration.
const largeCaseTimeoutMs = 45 * 60_000;
const evaluationModes = ['standalone', 'delegated', 'orchestrated'] as const;
type EvaluationCase = {
  id: string;
  size: typeof evaluationSizes[number];
  task: string;
  files: Readonly<Record<string, string>>;
  checks?: string;
  preserveSources?: boolean;
  /** Further messages sent in the same chat, for features that only act from the second one. The check runs after the last. */
  followUps?: readonly string[];
};

const smallEvaluationCases = [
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

export const evaluationCases: readonly EvaluationCase[] = [
  ...smallEvaluationCases.map(({id, task, initial, checks}) => ({
    id, size: 'small' as const, task, files: {'solution.mjs': initial},
    checks: `import { solve } from './solution.mjs';
${checks}`,
  })),
  ...mediumEvaluationCases.map(entry => ({...entry, size: 'medium' as const})),
  ...largeEvaluationCases,
];

function selectedCases({cases, sizes}: {cases?: string[] | undefined; sizes?: string[] | undefined}) {
  const selectedSizes = sizes ?? (cases ? evaluationSizes : ['small']);
  return evaluationCases.filter(entry => selectedSizes.includes(entry.size) && (!cases || cases.includes(entry.id)));
}

const uniqueSelection = <T extends z.ZodType>(item: T) =>
  z.array(item).min(1).refine(values => new Set(values).size === values.length, 'Selection values must be unique');

export const evaluationSchema = z.object({
  run: z.literal(true),
  orchestrators: z.array(z.string().min(1).max(100)).min(1).max(4).refine(ids => new Set(ids).size === ids.length, 'Orchestrators must be unique'),
  worker: z.string().min(1).max(100),
  max_tokens: z.number().int().min(100).max(10000000),
  timeout_ms: z.number().int().min(1000).max(4 * 3600000).default(600000),
  cases: uniqueSelection(z.enum(evaluationCases.map(entry => entry.id))).optional(),
  sizes: uniqueSelection(z.enum(evaluationSizes)).optional(),
  modes: uniqueSelection(z.enum(evaluationModes)).optional(),
  /** Runs every case with this token feature on and off, and reports both and the difference. */
  compare_feature: z.enum(tokenFeatures).optional(),
  repeats: z.number().int().min(1).max(10).default(1),
}).strict().refine(input => selectedCases(input).length > 0, 'No evaluation cases match the selection');
export type EvaluationInput = z.infer<typeof evaluationSchema>;


export function evaluationCheck(entry: EvaluationCase) {
  const verifySources = entry.preserveSources ? `
    for (const [file, contents] of ${JSON.stringify(Object.entries(entry.files))}) {
      assert.equal(await (await import('node:fs/promises')).readFile(file, 'utf8'), contents, file);
    }` : '';
  return `import assert from 'node:assert/strict';\n${entry.checks ?? workspaceEvaluationCheck(entry.id)}\n${verifySources}\n`;
}

async function setupCase(root: string, files: Readonly<Record<string, string>>, gid: number) {
  const directories = new Set([root]);
  async function createDirectory(path: string) {
    if (directories.has(path)) return;
    await createDirectory(dirname(path));
    // Exclusive creation rejects pre-existing directories and symlinks alike.
    await mkdir(path, { mode: 0o770 });
    if (process.getuid?.() === 0) await chown(path, 0, gid);
    await chmod(path, 0o770);
    directories.add(path);
  }

  for (const [name, content] of Object.entries(files)) {
    if (isAbsolute(name) || normalize(name) !== name || name.split(sep).some(part => part === '..' || part === '.')) {
      throw new Error(`Invalid evaluation fixture path: ${name}`);
    }
    const path = join(root, name);
    await createDirectory(dirname(path));
    const readOnly = name === 'quotient-eval.test.mjs';
    const mode = readOnly ? 0o440 : 0o660;
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      await file.writeFile(content);
      if (process.getuid?.() === 0) await file.chown(0, gid);
      await file.chmod(mode);
    } finally { await file.close(); }
  }
}

const active = new WeakSet<Orchestrator>();
type Variant = 'on' | 'off';
/** What one comparison run used, from the stored calls. `measured` is false when any of them is estimated. */
type SampleUsage = { measured: boolean; modelCalls: number; input: number; output: number; cacheWrite: number; cacheRead: number; cost: number };
type Sample = EvaluationSample & { chatId: string; promptId?: string; accounts: Record<string, number>; repeat: number;
  variant?: Variant; toolCalls?: number; usage?: SampleUsage; cutShort?: boolean };
type CallRow = { cli: string; account: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number; estimated: number };

function sampleUsage(calls: readonly CallRow[]): SampleUsage {
  const usage = { measured: calls.length > 0 && calls.every(call => !call.estimated), modelCalls: calls.length, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
  for (const call of calls) {
    const weights = tokenWeights(call.model);
    for (const kind of ['input', 'output', 'cacheWrite', 'cacheRead'] as const) {
      usage[kind] += call[kind];
      usage.cost += call[kind] * weights[kind];
    }
  }
  return usage;
}

/** Fewer measured pairs than this say nothing about a feature. */
const minimumPairs = 3;
const measures = ['finished', 'cost', 'costPerFinishedTask', 'modelCalls', 'input', 'output', 'cacheWrite', 'cacheRead', 'toolCalls', 'durationMs'] as const;
type Measures = Record<typeof measures[number], number | null>;

function totals(samples: readonly Sample[]): Measures {
  const sum = (value: (sample: Sample) => number) => samples.reduce((total, sample) => total + value(sample), 0);
  const finished = sum(sample => Number(sample.quality === 'passed')), cost = sum(sample => sample.usage!.cost);
  return { finished, cost, costPerFinishedTask: finished ? cost / finished : null,
    modelCalls: sum(sample => sample.usage!.modelCalls), input: sum(sample => sample.usage!.input), output: sum(sample => sample.usage!.output),
    cacheWrite: sum(sample => sample.usage!.cacheWrite), cacheRead: sum(sample => sample.usage!.cacheRead),
    toolCalls: sum(sample => sample.toolCalls!), durationMs: sum(sample => sample.duration_ms) };
}

/** A pair is one case run both ways. Only pairs with both runs measured and complete count, so the two sides cover the same work. */
function compareVariants(samples: readonly Sample[], model: string, mode: Sample['mode']) {
  const group = samples.filter(sample => sample.model === model && sample.mode === mode);
  const usable = (sample: Sample) => !sample.cutShort && sample.usage!.measured;
  const byRun = new Map<string, Sample[]>();
  for (const sample of group.filter(usable)) {
    const key = JSON.stringify([sample.caseId, sample.repeat]);
    byRun.set(key, [...byRun.get(key) ?? [], sample]);
  }
  const paired = [...byRun.values()].filter(pair => pair.length === 2).flat(), pairs = paired.length / 2;
  const on = totals(paired.filter(sample => sample.variant === 'on')), off = totals(paired.filter(sample => sample.variant === 'off'));
  const difference = Object.fromEntries(measures.map(name => [name, on[name] === null || off[name] === null ? null : on[name] - off[name]])) as Measures;
  const cutShort = group.filter(sample => sample.cutShort).length, unmeasured = group.filter(sample => !sample.cutShort && !sample.usage!.measured).length;
  return { model, mode, pairs, leftOut: { total: group.length - paired.length, cutShort, unmeasured, withoutPartner: group.length - paired.length - cutShort - unmeasured },
    on, off, difference,
    conclusion: pairs < minimumPairs
      ? `Too few samples to conclude: ${pairs} measured pair(s), at least ${minimumPairs} are needed.`
      : `${pairs} measured pairs. This is the observed difference, not a statistical test.` };
}

/** Why a comparison of this feature may show nothing with the chosen cases. */
function comparisonNotes(feature: TokenFeature, cases: readonly EvaluationCase[]): string[] {
  if (feature === 'task_tools') return ['Evaluation turns never offer the GitHub, install and network tools, so task_tools changes nothing here.'];
  if (['repeat_reads', 'task_compaction', 'instructions_once'].includes(feature) && !cases.some(entry => entry.followUps)) {
    return [`${feature} acts over several messages in one chat, and no selected case has more than one. Select parking-fee-follow-up.`];
  }
  return [];
}

export async function evaluate(engine: Orchestrator, raw: unknown, signal: AbortSignal) {
  const input = evaluationSchema.parse(raw);
  signal.throwIfAborted();
  if (active.has(engine)) throw new HttpError(409, 'An evaluation is already running');
  const catalog = engine.catalog();
  for (const id of [...input.orchestrators, input.worker]) {
    engine.model(id);
    if (!catalog.models.some(model => model.id === id && model.can_orchestrate)) throw new HttpError(400, `Evaluation model ${id} is unavailable under the enforced boundary`);
  }
  const cases = selectedCases(input), modes = input.modes ?? evaluationModes;
  if (modes.some(mode => mode !== 'standalone') && engine.config.budget.max_delegations < 1) throw new HttpError(400, 'Evaluations require at least one configured delegation');
  active.add(engine);
  const controller = new AbortController(), combined = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(new Error('Evaluation timeout exceeded')), input.timeout_ms);
  const runId = randomUUID(), started = Date.now(), samples: Sample[] = [];
  let tokens = 0, status = 'ok';
  const feature = input.compare_feature;
  // The variant that goes first alternates between cases and repeats: the second one may find a warm cache.
  const planned = input.orchestrators.flatMap(model => cases.flatMap((entry, index) => modes.flatMap(mode =>
    Array.from({ length: input.repeats }, (_, repeat) => repeat).flatMap(repeat => {
      const variants: (Variant | undefined)[] = !feature ? [undefined] : (index + repeat) % 2 ? ['off', 'on'] : ['on', 'off'];
      return variants.map(variant => ({ model, entry, mode, repeat: repeat + 1, variant }));
    }))));
  try {
    runs: for (const { model, entry, mode, repeat, variant } of planned) {
      if (combined.aborted) { status = signal.aborted ? 'cancelled' : 'timed_out'; break runs; }
      if (tokens >= input.max_tokens) { status = 'budget_exhausted'; break runs; }
      const chat = await engine.createChat(undefined, model), began = Date.now();
      const sample: Sample = { runId, ts: began, caseId: entry.id, size: entry.size, mode, model, worker: input.worker, routingFingerprint: engine.evaluationRoutingFingerprint(model, input.worker, mode), chatId: chat.id, repeat, ...(variant ? { variant, toolCalls: 0 } : {}), status: 'error', quality: 'not_run', tokens: 0, measuredTokens: 0, estimatedTokens: 0, fullyMeasured: true, parentTokens: 0, workerTokens: 0, delegations: 0, escalations: 0, duration_ms: 0, quotaBefore: engine.store.quotas(), quotaAfter: [], accounts: {} };
      // Budget units, where cache reads count at the model's rate, as in the turn's own limit.
      // `observed` and `reported` are of the running turn; `spent` is what the case's earlier messages used.
      let observed = 0, reported = 0, spent = 0;
      const settle = () => { spent += Math.max(observed, reported); observed = reported = 0; };
      const prompts: string[] = [];
      // Listed before it runs, so that even an interrupted one never counts as routing evidence.
      if (variant) engine.store.saveComparisonSample(chat.id, runId, feature!, variant, entry.id, sample);
      const budget = { parent: 0, worker: 0 };
      const sink = (event: Event) => {
        if (event.type === 'start') { sample.promptId = event.promptId as string; prompts.push(sample.promptId); }
        if (event.type === 'tool' && variant) sample.toolCalls!++;
        if (event.type === 'worker_done' && String(event.status).startsWith('escalated')) sample.escalations++;
        if (event.type === 'call_usage') {
          const usage = totalUsage(event.usage as Usage);
          const units = budgetUsage(event.usage as Usage, event.model as string | undefined);
          reported += units;
          budget[event.role === 'orchestrator' ? 'parent' : 'worker'] += units;
          if (event.actual) sample.measuredTokens += usage;
          else { sample.estimatedTokens += usage; sample.fullyMeasured = false; }
          if (event.role === 'orchestrator') sample.parentTokens += usage; else sample.workerTokens += usage;
        }
        if (event.type === 'done' && !event.role) { observed = event.tokens as number; sample.delegations += event.delegations as number; }
      };
      try {
        const script = evaluationCheck(entry);
        await setupCase(chat.workspace, entry.size === 'small'
          ? { ...entry.files, 'quotient-eval.test.mjs': script }
          : entry.files, engine.config.spawner.gid);
        const prompt = `Evaluation case ${entry.id}. ${entry.task}
${entry.size === 'small'
          ? 'Update solution.mjs, which exports solve. Keep the export name. Do not modify quotient-eval.test.mjs. '
          : ''}Verify the change and report the result.`;
        const messages = [prompt, ...(entry.followUps ?? []).map(message => `Evaluation case ${entry.id}, next message. ${message}\nVerify the change and report the result.`)];
        for (const [index, message] of messages.entries()) {
          if (index) {
            settle();
            combined.throwIfAborted();
            if (tokens + spent >= input.max_tokens) { sample.status = 'budget_exhausted'; break; }
          }
          sample.status = await engine.turn(chat.id, message, sink, combined, 'code', undefined, { mode, workerModel: input.worker, maxTokens: input.max_tokens - tokens - spent,
            ...(entry.size === 'large' ? { minTimeoutMs: largeCaseTimeoutMs } : {}), ...(variant ? { features: { [feature!]: variant === 'on' } } : {}) });
          if (combined.aborted && (sample.status === 'cancelled' || sample.status === 'ok')) combined.throwIfAborted();
          if (sample.status !== 'ok') break;
        }
        if (sample.status === 'ok') {
          const result = await engine.validateEvaluation(chat.id, script, combined);
          combined.throwIfAborted();
          sample.quality = result.exitCode === 0 && !result.timedOut && !result.truncated ? 'passed' : 'failed';
        }
      } catch {
        sample.status = combined.aborted ? (signal.aborted ? 'cancelled' : 'timed_out') : 'error';
      } finally {
        settle();
        tokens += spent; sample.tokens = spent; sample.duration_ms = Date.now() - began;
        sample.quotaAfter = engine.store.quotas();
        const calls = engine.store.db.prepare(`SELECT v.cli,v.account,v.model,c.input_tokens AS input,c.output_tokens AS output,c.cache_read_tokens AS cacheRead,
          c.cache_write_tokens AS cacheWrite,c.estimated FROM calls c JOIN conversations v ON v.id=c.conversation_id
          WHERE v.prompt_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(prompts)) as CallRow[];
        for (const call of calls) {
          const account = `${call.cli}/${call.account}`;
          sample.accounts[account] = (sample.accounts[account] ?? 0) + call.input + call.output + call.cacheRead + call.cacheWrite;
        }
        try { await engine.closeChatRuntime(chat.id); } catch { sample.status = 'error'; status = 'error'; }
        if (variant) {
          // A run stopped from outside did less work than its partner, whatever it cost.
          sample.cutShort = combined.aborted || ['cancelled', 'interrupted', 'quota_hit', 'budget_exhausted'].includes(sample.status);
          sample.usage = sampleUsage(calls);
          engine.store.saveComparisonSample(chat.id, runId, feature!, variant, entry.id, sample);
        // Repeats are runs of their own in the saved results, which hold one sample per case and run.
        } else engine.store.saveEvaluationSample(repeat > 1 ? { ...sample, runId: `${runId}#${repeat}` } : sample, budget);
        samples.push(sample);
      }
      if (status === 'error') break runs;
      if (sample.status === 'budget_exhausted' || tokens >= input.max_tokens) { status = 'budget_exhausted'; break runs; }
      // A turn that ran out of its own time is a result; only the evaluation's own limits stop the rest.
      if (combined.aborted) { status = signal.aborted ? 'cancelled' : 'timed_out'; break runs; }
    }
    if (combined.aborted && status === 'ok') status = signal.aborted ? 'cancelled' : 'timed_out';
    // Totals by model and mode would add both variants together.
    const comparisons = feature ? [] : input.orchestrators.flatMap(model => modes.map(mode => {
      const group = samples.filter(sample => sample.model === model && sample.mode === mode), count = group.length;
      return { model, mode, cases: count, passed: group.filter(sample => sample.quality === 'passed').length, tokens: group.reduce((sum, sample) => sum + sample.tokens, 0), parentTokens: group.reduce((sum, sample) => sum + sample.parentTokens, 0), workerTokens: group.reduce((sum, sample) => sum + sample.workerTokens, 0), escalations: group.reduce((sum, sample) => sum + sample.escalations, 0), escalationRate: count ? group.filter(sample => sample.escalations > 0).length / count : null };
    }));
    return { runId, status, budget: input.max_tokens, tokens, duration_ms: Date.now() - started, quality: { passed: samples.filter(sample => sample.quality === 'passed').length, failed: samples.filter(sample => sample.quality === 'failed').length, notRun: samples.filter(sample => sample.quality === 'not_run').length }, comparisons,
      ...(feature ? { featureComparison: { feature, repeats: input.repeats, costUnit: 'fresh-input token equivalents at list-price ratios', notes: comparisonNotes(feature, cases),
        groups: input.orchestrators.flatMap(model => modes.map(mode => compareVariants(samples, model, mode))) } } : {}),
      samples };
  } finally { clearTimeout(timer); controller.abort(); active.delete(engine); }
}
