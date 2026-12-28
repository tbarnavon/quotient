import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ModelCheatSheet } from '../src/cheat-sheet.js';
import { configSchema } from '../src/config.js';
import { evaluate, evaluationSchema } from '../src/evaluation.js';
import { post } from '../src/http.js';
import { Orchestrator } from '../src/orchestrator.js';
import { taskCostFactors } from '../src/orchestrator/measured-costs.js';
import { apiServer, listen } from '../src/server.js';
import { Store } from '../src/store.js';
import { emptyUsage, type Provider, type RunRequest, type Usage } from '../src/types.js';

const token = 'x'.repeat(32);
type Run = { caseId: string; role: string; plain: boolean; prompt: string; sessionId: string | undefined; session: string; cwd: string };
type Fixture = {
  usage?: (run: Run) => Partial<Usage>;
  failed?: (run: Run) => boolean;
};

async function setup(t: TestContext, fixture: Fixture = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-compare-')), store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [root], scratch_root: join(root, 'scratch'), permissions: { default_mode: 'full-access' } });
  const runs: Run[] = [], owned = new Map<string, string>();
  let engine: Orchestrator;
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (r: RunRequest) {
      const run: Run = { caseId: /Evaluation case ([a-z0-9-]+)/.exec(r.prompt)![1], role: r.role, plain: r.plainExec === true, prompt: r.prompt,
        sessionId: r.sessionId, session: r.sessionId ?? `session-${runs.length}`, cwd: r.cwd };
      runs.push(run);
      yield { type: 'session', id: run.session };
      if (r.role === 'orchestrator' && r.instructions.includes('Delegate the entire evaluation task exactly once')) {
        const worker = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: r.prompt, context: '' }) as { id: string };
        await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
      }
      yield { type: 'tool', name: 'Read', input: { file_path: 'solution.mjs' } };
      yield { type: 'text', text: 'done' };
      yield { type: 'usage', usage: { ...emptyUsage(), input: run.plain ? 10 : 30, output: 5, cacheRead: 100, cacheWrite: 20, ...fixture.usage?.(run) } };
      yield { type: 'done' };
    },
  };
  engine = new Orchestrator(config, store, { claude: provider }, {
    create: async (id, path) => { owned.set(id, path); },
    exec: async id => {
      const failed = fixture.failed?.(runs.findLast(run => run.cwd === owned.get(id))!);
      return { stdout: '', stderr: '', exitCode: failed ? 1 : 0, timedOut: false, truncated: false };
    },
    stop: async id => { owned.delete(id); },
  });
  engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const count = (table: string) => Number(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
  return { root, store, engine, runs, count };
}

const three = ['numeric-sort', 'active-records', 'cached-usage'];
const input = { run: true, orchestrators: ['claude-opus'], worker: 'claude-haiku', max_tokens: 100000, cases: three, modes: ['standalone'], compare_feature: 'plain_exec' };

test('comparison options are validated', () => {
  assert.equal(evaluationSchema.parse(input).repeats, 1);
  assert.throws(() => evaluationSchema.parse({ ...input, compare_feature: 'unknown' }));
  for (const repeats of [0, 11, 1.5]) assert.throws(() => evaluationSchema.parse({ ...input, repeats }));
});

test('each case runs with the feature on and off in alternating order and stays out of routing evidence', async t => {
  const { store, engine, runs, count } = await setup(t, { failed: run => run.caseId === 'cached-usage' && !run.plain });
  const report = await evaluate(engine, input, new AbortController().signal);
  assert.equal(report.status, 'ok');
  assert.deepEqual(runs.map(run => [run.caseId, run.plain]), [
    ['numeric-sort', true], ['numeric-sort', false], ['active-records', false], ['active-records', true], ['cached-usage', true], ['cached-usage', false],
  ]);
  assert.deepEqual(report.comparisons, []);
  const { featureComparison } = report;
  assert.equal(featureComparison!.feature, 'plain_exec');
  assert.deepEqual(featureComparison!.notes, []);
  const [group] = featureComparison!.groups;
  assert.equal(group.pairs, 3);
  assert.equal(group.leftOut.total, 0);
  assert.match(group.conclusion, /^3 measured pairs/);
  // Opus: output costs 5, a cache read 0.05 and a cache write 2 times fresh input.
  const { durationMs: onMs, ...on } = group.on, { durationMs: offMs, ...off } = group.off, { durationMs, ...difference } = group.difference;
  assert.deepEqual(on, { finished: 3, cost: 240, costPerFinishedTask: 80, modelCalls: 3, input: 30, output: 15, cacheWrite: 60, cacheRead: 300, toolCalls: 3 });
  assert.deepEqual(off, { finished: 2, cost: 300, costPerFinishedTask: 150, modelCalls: 3, input: 90, output: 15, cacheWrite: 60, cacheRead: 300, toolCalls: 3 });
  assert.deepEqual(difference, { finished: 1, cost: -60, costPerFinishedTask: -70, modelCalls: 0, input: -60, output: 0, cacheWrite: 0, cacheRead: 0, toolCalls: 0 });
  assert.equal(durationMs, onMs! - offMs!);
  assert.deepEqual(report.samples.map(sample => sample.variant), ['on', 'off', 'off', 'on', 'on', 'off']);

  assert.equal(count('evaluation_samples'), 0);
  assert.deepEqual(store.evaluationResults(), []);
  assert.equal(count('comparison_samples'), 6);
  assert.equal(count('calls'), 6);
  assert.deepEqual(new ModelCheatSheet(store).measured(), []);
  const saved = store.db.prepare('SELECT enabled,payload FROM comparison_samples ORDER BY rowid').all();
  assert.deepEqual(saved.map(row => [row.enabled, JSON.parse(String(row.payload)).status]), [[1, 'ok'], [0, 'ok'], [0, 'ok'], [1, 'ok'], [1, 'ok'], [0, 'ok']]);

  // A normal evaluation still counts, and keeps each repeat as a run of its own.
  const plain = await evaluate(engine, { ...input, compare_feature: undefined, cases: ['numeric-sort'], repeats: 2 }, new AbortController().signal);
  assert.equal(plain.featureComparison, undefined);
  assert.equal(plain.comparisons[0].cases, 2);
  assert.deepEqual(store.db.prepare('SELECT run_id FROM evaluation_samples ORDER BY rowid').all().map(row => row.run_id), [plain.runId, `${plain.runId}#2`]);
  assert.equal(store.evaluationResults()[0].runs, 2);
  assert.equal(new ModelCheatSheet(store).measured()[0].runs, 2);
});

test('estimated samples are left out with their partner, and too few pairs are said to be too few', async t => {
  const { engine } = await setup(t, { usage: run => ({ estimated: run.caseId === 'active-records' && !run.plain }) });
  const report = await evaluate(engine, input, new AbortController().signal);
  const [group] = report.featureComparison!.groups;
  assert.equal(group.pairs, 2);
  assert.deepEqual(group.leftOut, { total: 2, cutShort: 0, unmeasured: 1, withoutPartner: 1 });
  assert.equal(group.on.input, 20);
  assert.equal(group.off.input, 60);
  assert.equal(group.conclusion, 'Too few samples to conclude: 2 measured pair(s), at least 3 are needed.');
});

test('the worker of a delegated comparison gets the same setting and its calls count', async t => {
  const { store, engine, runs } = await setup(t);
  const report = await evaluate(engine, { ...input, cases: ['numeric-sort'], modes: ['delegated'] }, new AbortController().signal);
  assert.deepEqual(runs.map(run => [run.role, run.plain]), [['orchestrator', true], ['worker', true], ['orchestrator', false], ['worker', false]]);
  assert.deepEqual(report.samples.map(sample => [sample.delegations, sample.usage!.modelCalls, sample.quality]), [[1, 2, 'passed'], [1, 2, 'passed']]);
  assert.deepEqual(new ModelCheatSheet(store).measured(), []);
});

test('cost factors from finished tasks skip the chats of a comparison', async t => {
  const { store, engine } = await setup(t);
  const chats: string[] = [];
  for (const [model, input] of [['opus', 1000], ['haiku', 100]] as const) {
    for (let task = 0; task < 5; task++) {
      const chat = await engine.createChat(undefined, 'claude-opus');
      chats.push(chat.id);
      const conversation = store.conversation(store.prompt(chat.id, 'task'), 'claude', model, 'worker');
      store.finishConversation(conversation, 'ok', undefined, { ...emptyUsage(), input }, 1, true);
    }
  }
  assert.ok(taskCostFactors(store, engine.config.models).size > 0);
  for (const chat of chats) store.saveComparisonSample(chat, 'run', 'plain_exec', 'off', 'case', {});
  assert.equal(taskCostFactors(store, engine.config.models).size, 0);
});

test('a case with follow-up messages runs them in one chat and session', async t => {
  const { engine, runs, count } = await setup(t);
  const report = await evaluate(engine, { ...input, cases: ['parking-fee-follow-up'], compare_feature: 'repeat_reads', repeats: 3 }, new AbortController().signal);
  assert.equal(report.status, 'ok');
  assert.equal(runs.length, 12);
  for (let index = 0; index < runs.length; index += 2) {
    const [first, second] = runs.slice(index, index + 2);
    assert.equal(first.sessionId, undefined);
    assert.equal(second.sessionId, first.session);
    assert.equal(second.cwd, first.cwd);
    assert.match(second.prompt, /next message\. Now add a daily cap/);
    assert.doesNotMatch(first.prompt, /daily cap/);
  }
  assert.deepEqual(report.samples.map(sample => [sample.repeat, sample.variant]), [[1, 'on'], [1, 'off'], [2, 'off'], [2, 'on'], [3, 'on'], [3, 'off']]);
  assert.ok(report.samples.every(sample => sample.toolCalls === 2 && sample.usage!.modelCalls === 2 && sample.usage!.cacheRead === 200 && sample.quality === 'passed'));
  // Both messages count in the sample. plain_exec keeps its default here, so each has 10 input.
  assert.ok(report.samples.every(sample => sample.measuredTokens === 2 * (10 + 5 + 100 + 20)));
  assert.equal(report.tokens, report.samples.reduce((sum, sample) => sum + sample.tokens, 0));
  assert.equal(report.featureComparison!.groups[0].pairs, 3);
  assert.equal(count('evaluation_samples'), 0);
});

test('the token limit of the run also stops the next message of a case', async t => {
  // The first message uses exactly the limit, so the second is never sent.
  const { engine, runs } = await setup(t, { usage: () => ({ input: 9975, output: 5, cacheRead: 0, cacheWrite: 20 }) });
  const report = await evaluate(engine, { ...input, cases: ['parking-fee-follow-up'], max_tokens: 10000 }, new AbortController().signal);
  assert.equal(report.status, 'budget_exhausted');
  assert.equal(runs.length, 1);
  assert.deepEqual(report.samples.map(sample => sample.usage!.modelCalls), [1]);
  assert.deepEqual(report.samples.map(sample => [sample.status, sample.quality, sample.tokens]), [['budget_exhausted', 'not_run', 10000]]);
  const [group] = report.featureComparison!.groups;
  assert.equal(group.pairs, 0);
  assert.deepEqual(group.leftOut, { total: 1, cutShort: 1, unmeasured: 0, withoutPartner: 0 });
  assert.equal(group.on.costPerFinishedTask, null);
  assert.match(group.conclusion, /^Too few samples/);
});

test('a comparison says when the chosen cases or mode cannot show the feature', async t => {
  const { engine } = await setup(t);
  const notes = async (compare_feature: string) =>
    (await evaluate(engine, { ...input, cases: ['numeric-sort'], compare_feature }, new AbortController().signal)).featureComparison!.notes;
  assert.match((await notes('task_tools'))[0], /changes nothing/);
  assert.match((await notes('instructions_once'))[0], /parking-fee-follow-up/);
});

test('the command line and HTTP entry start a comparison', async t => {
  const { root, engine, runs } = await setup(t);
  const server = apiServer(engine, token);
  await listen(server, 0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const report = await post<{ featureComparison: { feature: string } }>(`${url}/evaluate`, token, { ...input, cases: ['numeric-sort'] });
  assert.equal(report.featureComparison.feature, 'plain_exec');

  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ workspace_roots: [root], scratch_root: join(root, 'scratch') }));
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'evaluate', '--config', config, '--url', url,
    '--run', '--orchestrators', 'claude-opus', '--worker', 'claude-haiku', '--max-tokens', '100000', '--cases', 'numeric-sort', '--modes', 'standalone',
    '--compare-feature', 'task_compaction', '--repeats', '2'], { env: { ...process.env, QUOTIENT_TOKEN: token } });
  const printed = JSON.parse(stdout) as { featureComparison: { feature: string; repeats: number }; samples: unknown[] };
  assert.equal(printed.featureComparison.feature, 'task_compaction');
  assert.equal(printed.featureComparison.repeats, 2);
  assert.equal(printed.samples.length, 4);
  assert.equal(runs.length, 6);
});
