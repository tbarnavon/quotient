import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { instructions, workerEconomy } from '../src/prompts.js';
import { tokenWeights } from '../src/token-weights.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { budgetUsage, emptyUsage, orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

function setup(t: TestContext, script: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-report-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    run: r => script(engine, r), auth: async () => ({ loggedIn: true, detail: 'test' }) };
  engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, config, chat: store.createChat(dir, orchestratorSelection) };
}
type Status = { status: string; summary: string };
/** Runs one worker to its end and returns what the orchestrator gets back. */
async function report(t: TestContext, worker: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>) {
  let result: Status | undefined; const live: string[] = [];
  const s = setup(t, async function* (engine, r) {
    if (r.role === 'worker') { yield* worker(engine, r); return; }
    const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '' }) as { id: string };
    result = await engine.tool(r.mcpToken, 'wait_worker', { id }) as Status;
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'go', event => { if (event.type === 'text' && event.role === 'worker') live.push(String(event.text)); });
  return { ...result!, live };
}
const say = (text: string): ProviderEvent => ({ type: 'text', text });
const tool: ProviderEvent = { type: 'tool', name: 'Read', input: {} };

test('an escalation report stays the summary when the worker writes on', async t => {
  const result = await report(t, async function* (engine, r) {
    yield say('Looking.');
    await engine.tool(r.mcpToken, 'escalate', { status: 'blocked', report: 'No access to the file.' });
    yield say('I have escalated.');
    yield { type: 'done' };
  });
  assert.equal(result.status, 'escalated:blocked');
  assert.equal(result.summary, 'No access to the file.');
});

test('the summary is the final message, while live text and the fallback keep the rest', async t => {
  const result = await report(t, async function* () { yield say('Looking. '); yield tool; yield say('Editing. '); yield tool; yield say('Done: '); yield say('all tests pass.'); yield { type: 'done' }; });
  assert.equal(result.summary, 'Done: all tests pass.');
  assert.deepEqual(result.live, ['Looking. ', 'Editing. ', 'Done: ', 'all tests pass.']);
});

test('a progress report after the final message does not replace it', async t => {
  const result = await report(t, async function* () { yield say('Looking. '); yield tool; yield say('The report. '); yield { type: 'tool', name: 'mcp__quotient__report_progress', input: {} }; yield say('Done.'); yield { type: 'done' }; });
  assert.equal(result.summary, 'The report. Done.');
});

test('with nothing after the last tool call the earlier message is the summary', async t => {
  const result = await report(t, async function* () { yield say('Looking.'); yield tool; yield say('The report.'); yield tool; yield tool; yield { type: 'done' }; });
  assert.equal(result.summary, 'The report.');
});

test('a final message is cut to its last 32000 characters', async t => {
  const result = await report(t, async function* () { yield tool; yield say('a'.repeat(40_000) + 'end'); yield { type: 'done' }; });
  assert.equal(result.summary.length, 32_000);
  assert.ok(result.summary.endsWith('end'));
});

test('a worker keeps its effort for follow-ups and in the saved run; without one the CLI default applies', async t => {
  const efforts: (string | undefined)[] = [];
  const s = setup(t, async function* (engine, r) {
    if (r.role === 'worker') { efforts.push(r.effort); yield { type: 'session', id: `session-${efforts.length}` }; yield say('ok'); yield { type: 'done' }; return; }
    assert.equal(r.effort, undefined);
    for (const effort of ['low', undefined]) {
      const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '', ...(effort ? { effort } : {}) }) as { id: string };
      await engine.tool(r.mcpToken, 'wait_worker', { id });
      await engine.tool(r.mcpToken, 'ask_worker', { id, question: 'sure?' });
      await engine.tool(r.mcpToken, 'wait_worker', { id });
    }
    await assert.rejects(engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '', effort: 'max' }));
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}, undefined, 'general', undefined, undefined, false, undefined), 'ok');
  assert.deepEqual(efforts, ['low', 'low', undefined, undefined]);
});

test('a follow-up does not repeat the request the session holds, only what the user added', async t => {
  const prompts: string[] = []; let chat = '', id = '';
  const s = setup(t, async function* (engine, r) {
    if (r.role === 'worker') { prompts.push(r.prompt); yield { type: 'session', id: 'session-1' }; yield say('ok'); yield { type: 'done' }; return; }
    const ask = async (question: string) => { await engine.tool(r.mcpToken, 'ask_worker', { id, question }); await engine.tool(r.mcpToken, 'wait_worker', { id }); };
    if (!id) {
      id = (await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '' }) as { id: string }).id;
      await engine.tool(r.mcpToken, 'wait_worker', { id });
      await ask('first?');
      // The orchestrator reads this once its call ends, and goes on in another.
      engine.steer(chat, 'also check the docs');
    } else { await ask('second?'); await ask('third?'); }
    yield { type: 'done' };
  });
  chat = s.chat.id;
  await s.engine.turn(chat, 'original request', () => {});
  assert.match(prompts[0]!, /original request/);
  assert.equal(prompts[1], 'Answer this question about your work:\nfirst?');
  assert.match(prompts[2]!, /second\?[\s\S]*also check the docs/);
  assert.doesNotMatch(prompts[2]!, /original request/);
  assert.equal(prompts[3], 'Answer this question about your work:\nthird?');
});

test('workers, and only workers, get the short fixed rules', () => {
  const of = (role: 'orchestrator' | 'worker', tokens: number) => instructions([], role, { max_tokens: tokens, max_delegations: 1 }, 1, undefined, '', 'm');
  assert.ok(of('worker', 1).includes(workerEconomy));
  assert.ok(!of('orchestrator', 1).includes(workerEconomy));
  // About four characters a token.
  assert.ok(workerEconomy.length < 1000);
  assert.match(workerEconomy, /tests the brief asks for, and a real check of your change, are always required/);
});

test('token weights follow each model’s prices and the cache lifetime', () => {
  for (const model of ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5-20260901', 'opus', 'sonnet[1m]']) assert.equal(tokenWeights(model).cacheRead, 0.05, model);
  for (const model of ['claude-haiku-5-5', 'haiku', 'claude-opus-5', 'claude-sonnet-4-6', 'kimi-code/kimi-for-coding', 'efficient']) assert.equal(tokenWeights(model).cacheRead, 0.1, model);
  assert.deepEqual(tokenWeights('claude-opus-5-6'), { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 2 });
  assert.equal(tokenWeights('claude-opus-5-6', '5m').cacheWrite, 1.25);
  assert.deepEqual(tokenWeights('gpt-5.6-sol'), { input: 1, output: 6, cacheRead: 0.1, cacheWrite: 1.25 });
  assert.equal(tokenWeights('gpt-6.2-sol').cacheRead, 0.05);
  assert.equal(tokenWeights('kimi-code/kimi-for-coding').cacheWrite, 1.25);
  const usage = { ...emptyUsage(), input: 100, output: 10, cacheWrite: 20, cacheRead: 1001 };
  assert.equal(budgetUsage(usage, 'claude-opus-5-6'), 181);
  assert.equal(budgetUsage(usage, 'haiku'), 231);
  assert.equal(budgetUsage(usage), 231);
  assert.equal(budgetUsage({ ...emptyUsage(), cacheRead: 60 }, 'sonnet'), 3);
});

test('get_usage is short unless detail is asked for', async t => {
  let short: Record<string, unknown> = {}, long: Record<string, unknown> = {};
  const s = setup(t, async function* (engine, r) {
    short = await engine.tool(r.mcpToken, 'get_usage', {}) as typeof short;
    long = await engine.tool(r.mcpToken, 'get_usage', { detail: true }) as typeof long;
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'go', () => {});
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(short))).filter(key => key !== 'account_preference').sort(), ['prompt', 'quotaForecasts', 'quotaRates', 'quotas']);
  for (const key of ['models', 'byModel', 'daily', 'quotas', 'quotaRates', 'prompt']) assert.ok(key in long, key);
});

test('a cheat sheet is sent once for a model on several accounts', async t => {
  let models: { id: string; account?: string; cheat_sheet?: object; cheat_sheet_of?: string }[] = [], text = '';
  const s = setup(t, async function* (engine, r) {
    text = r.instructions;
    models = (await engine.tool(r.mcpToken, 'get_usage', { detail: true }) as { models: typeof models }).models;
    yield { type: 'done' };
  });
  s.config.accounts.push({ id: 'spare', provider: 'claude', credential_home: '/tmp/spare' });
  s.config.models.push({ id: 'sonnet-spare', provider: 'claude', account: 'spare', model: 'sonnet', relative_cost: 1 });
  await s.engine.applyCheatSheetAction({ action: 'item.create', provider: 'claude', model: 'sonnet', kind: 'strength', text: 'Quick at edits' });
  await s.engine.turn(s.chat.id, 'go', () => {});
  const first = models.find(model => model.id === 'claude-sonnet')!, second = models.find(model => model.id === 'sonnet-spare')!;
  assert.ok(first.cheat_sheet);
  assert.equal(second.cheat_sheet, undefined);
  assert.equal(second.cheat_sheet_of, 'claude-sonnet');
  assert.equal(second.account, 'spare');
  assert.equal(text.split('Quick at edits').length, 2);
});
