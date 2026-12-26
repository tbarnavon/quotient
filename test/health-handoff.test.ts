import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { chatUsage } from '../src/orchestrator/chat-usage.js';
import { contextTokens } from '../src/orchestrator/chat-record.js';
import { taskCostFactors } from '../src/orchestrator/measured-costs.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

function setup(t: TestContext, script: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-handoff-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    run: r => script(engine, r), auth: async () => ({ loggedIn: true, detail: 'test' }) };
  engine = new Orchestrator(config, store, { claude: provider, qoder: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  config.accounts.push({ id: 'spare', provider: 'claude', credential_home: '/tmp/spare' });
  config.models.push({ id: 'opus-spare', provider: 'claude', account: 'spare', model: 'opus', relative_cost: 2 }, { id: 'qoder-auto', provider: 'qoder', model: 'auto', relative_cost: 1 });
  return { engine, store, config, chat: store.createChat(dir, orchestratorSelection) };
}

type WorkerResult = { id: string; status: string; error?: string; advice?: string };
async function delegate(t: TestContext, worker: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>) {
  let result!: WorkerResult;
  const events: Event[] = [];
  const s = setup(t, async function* (engine, r) {
    if (r.role === 'worker') { yield* worker(engine, r); return; }
    const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'qoder-auto', task: 'x', context: '' }) as { id: string };
    result = await engine.tool(r.mcpToken, 'wait_worker', { id }) as WorkerResult;
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'go', event => events.push(event));
  return { result, done: events.find(event => event.type === 'worker_done')!, engine: s.engine as any };
}
const refused = (call: string): ProviderEvent[] => [{ type: 'tool', name: 'mcp__quotient__exec', input: {}, call }, { type: 'tool_result', error: true, call }];

test('a worker whose CLI refuses every tool call ends as a broken provider, which is then not suggested', async t => {
  const { result, done, engine } = await delegate(t, async function* () {
    yield* refused('a'); yield* refused('b'); yield { type: 'text', text: 'Done.' }; yield { type: 'done' };
  });
  assert.equal(result.status, 'provider_broken');
  assert.match(result.error!, /refused every Quotient tool call/);
  assert.match(result.advice!, /another provider/);
  assert.match(String(done.error), /Provider broken/);
  assert.ok(engine.models.isBroken('qoder'));
});

test('a text-only answer, a failed command and a connected CLI are not a broken provider', async t => {
  const textOnly = await delegate(t, async function* () { yield { type: 'text', text: 'The answer is 4.' }; yield { type: 'done' }; });
  assert.equal(textOnly.result.status, 'ok');
  const failed = await delegate(t, async function* (engine, r) {
    for (const call of ['a', 'b']) {
      await engine.tool(r.mcpToken, 'exec', { command: 'false' });
      yield* refused(call);
    }
    yield { type: 'done' };
  });
  assert.equal(failed.result.status, 'ok');
});

test('a tool server that never connects, or an answer saying the tools are missing, is a broken provider', async t => {
  const down = await delegate(t, async function* () { yield { type: 'tools_unavailable' }; yield { type: 'done' }; });
  assert.equal(down.result.status, 'provider_broken');
  const silent = await delegate(t, async function* () { yield { type: 'text', text: 'I could not access the tools, so nothing was run.' }; yield { type: 'done' }; });
  assert.equal(silent.result.status, 'provider_broken');
});

const usage = (input: number): ProviderEvent => ({ type: 'usage', scope: 'request', usage: { input, output: 10, cacheRead: 0, cacheWrite: 0, estimated: false } });
function switching(t: TestContext, context: number, summary: (r: RunRequest) => Iterable<ProviderEvent> = function* () { yield { type: 'text', text: 'SUMMARY' }; }) {
  const calls: RunRequest[] = [];
  const s = setup(t, async function* (_engine, r) {
    calls.push(r);
    if (r.prompt.startsWith('Quotient is moving')) { yield* summary(r); yield { type: 'done' }; return; }
    yield { type: 'session', id: `session-${r.account ?? 'main'}` };
    yield { type: 'text', text: 'answer' }; yield usage(context); yield { type: 'done' };
  });
  const events: Event[] = [];
  const turn = (text: string) => s.engine.turn(s.chat.id, text, event => events.push(event));
  return { ...s, calls, events, turn };
}

test('a long conversation is summarised by the old account before another continues it', async t => {
  const s = switching(t, 80_000);
  await s.turn('build it'); s.engine.setOrchestratorModel('opus-spare'); await s.turn('go on');
  const [, summary, next] = s.calls;
  assert.equal(summary!.account, undefined); assert.equal(summary!.sessionId, 'session-main');
  assert.equal(summary!.instructions, s.calls[0]!.instructions);
  assert.equal(next!.account, 'spare'); assert.equal(next!.sessionId, undefined);
  assert.match(next!.prompt, /SUMMARY[\s\S]*Current user request:[\s\S]*go on/);
  assert.equal(s.events.filter(event => event.type === 'cache_notice').length, 1);
});

test('a blocked old account leaves the summary to the new one, and a short chat gets none', async t => {
  const blocked = switching(t, 80_000);
  await blocked.turn('build it'); blocked.engine.setOrchestratorModel('opus-spare');
  blocked.store.quota({ subscription: 'claude', window: 'five_hour', percent: 100, resetsAt: Date.now() + 3_600_000, limited: true, source: 'cli' });
  await blocked.turn('go on');
  assert.equal(blocked.calls[1]!.account, 'spare'); assert.equal(blocked.calls[1]!.sessionId, undefined);
  assert.match(blocked.calls[1]!.prompt, /<record>[\s\S]*build it/);
  assert.match(blocked.calls[2]!.prompt, /SUMMARY/);
  const short = switching(t, 10_000);
  await short.turn('build it'); short.engine.setOrchestratorModel('opus-spare'); await short.turn('go on');
  assert.equal(short.calls.length, 2);
  assert.match(short.calls[1]!.prompt, /Recent chat history/);
});

test('a summary that fails falls back to the recent history', async t => {
  const s = switching(t, 80_000, function* () { yield { type: 'error', message: 'nope' }; });
  await s.turn('build it'); s.engine.setOrchestratorModel('opus-spare');
  assert.equal(await s.turn('go on'), 'ok');
  assert.match(s.calls.at(-1)!.prompt, /Recent chat history[\s\S]*build it/);
});

test('chat usage adds up by model and account and says when the chat is expensive', async t => {
  const s = switching(t, 200_000);
  s.config.budget.max_tokens = 10_000_000;
  await s.turn('build it');
  const spent = chatUsage(s.store, s.chat.id);
  assert.deepEqual(spent.byModel.map(row => [row.provider, row.account, row.model, row.total]), [['claude', 'default', 'opus', 200_010]]);
  assert.equal(spent.totals.total, 200_010);
  assert.equal(spent.contextTokens, 200_000);
  assert.equal(spent.expensive, true);
});

test('finished worker tasks refine costs only with enough of them, clamped', t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const prompt = s.store.prompt(s.chat.id, 'x');
  const task = (cli: string, model: string, tokens: number, credits?: number) => {
    const id = s.store.conversation(prompt, cli, model, 'worker', 'default', 'code');
    s.store.finishConversation(id, 'ok', undefined, { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, estimated: credits !== undefined }, 1, true, credits);
  };
  for (let i = 0; i < 4; i++) { task('claude', 'opus', 1000); task('claude', 'sonnet', 100_000); }
  assert.equal(taskCostFactors(s.store, s.config.models).size, 0);
  task('claude', 'opus', 1000); task('claude', 'sonnet', 100_000);
  const factors = taskCostFactors(s.store, s.config.models);
  assert.deepEqual(factors.get('claude\u0000opus'), { factor: 0.5, cases: 5, basis: 'measured_tokens' });
  assert.equal(factors.get('claude\u0000sonnet')!.factor, 1.9801980198019802);
  s.config.models.push({ id: 'qoder-lite', provider: 'qoder', model: 'lite', relative_cost: 1 });
  for (let i = 0; i < 5; i++) { task('qoder', 'auto', 10, 3); task('qoder', 'lite', 10, 1); }
  assert.deepEqual(taskCostFactors(s.store, s.config.models).get('qoder\u0000lite'), { factor: 0.5, cases: 5, basis: 'measured_credits' });
});

/** A long first chat, then the new one T3 opens for the same thread, with its excerpt of the first. */
async function newSession(t: TestContext, context: number, summary?: (r: RunRequest) => Iterable<ProviderEvent>, more = '') {
  const s = switching(t, context, summary);
  await s.turn('build it');
  const next = s.store.createChat(s.chat.workspace, orchestratorSelection);
  const excerpt = `Context handoff (full_thread_summary):\nitem=turn-item:provider:quotient:native-item:provider-instance%3Aquotient%3A${s.chat.id}%3Aturn%3A1%3Aassistant%3A0\nRAW EXCERPT${more}`;
  const message = 'do the new thing\n\nwith two paragraphs';
  const status = await s.engine.turn(next.id, `<user_request>\n${excerpt}\n\nUser message:\n${message}\n</user_request>`, () => {}, undefined, 'general', undefined, undefined, false, undefined, undefined, undefined, excerpt);
  assert.equal(status, 'ok');
  return { ...s, next, excerpt, message, last: s.calls.at(-1)! };
}

test('a new T3 session gets a summary of the old core chat instead of the excerpt, written by the old account', async t => {
  const s = await newSession(t, 80_000);
  const asked = s.calls[1]!;
  assert.equal(asked.sessionId, 'session-main'); assert.match(asked.prompt, /^Quotient is moving/);
  assert.match(s.last.prompt, /quotient_summary[\s\S]*not a new request[\s\S]*SUMMARY/);
  assert.doesNotMatch(s.last.prompt, /RAW EXCERPT/);
  assert.ok(s.last.prompt.includes(`\n\nUser message:\n${s.message}\n</user_request>`));
  assert.equal(s.last.prompt.match(/SUMMARY/g)!.length, 1);
});

test('the excerpt stays when the chat is short or no summary can be written', async t => {
  const short = await newSession(t, 10_000);
  assert.equal(short.calls.length, 2); assert.ok(short.last.prompt.includes(short.excerpt));
  const failed = await newSession(t, 80_000, function* () { yield { type: 'error', message: 'nope' }; });
  // The old account, then the new one, were both asked.
  assert.equal(failed.calls.length, 4); assert.ok(failed.last.prompt.includes(failed.excerpt));
  assert.ok(failed.last.prompt.includes(failed.message));
  // Another agent's turns are in no core chat, so nothing replaces them.
  const mixed = await newSession(t, 80_000, undefined, '\nitem=turn-item:provider:codex:native-item:provider-instance%3Acodex%3Aitem_1');
  assert.equal(mixed.calls.length, 2); assert.ok(mixed.last.prompt.includes(mixed.excerpt));
});

test('the size of a session without reported context counts all that was recorded', t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const prompt = s.store.prompt(s.chat.id, 'x');
  for (let i = 0; i < 40; i++) s.store.event(prompt, { type: 'tool_result', role: 'orchestrator', error: false, exec: { output: 'y'.repeat(8_000), failed: false } });
  assert.ok(contextTokens(s.store, s.chat.id, undefined, 'none') > 50_000);
});
