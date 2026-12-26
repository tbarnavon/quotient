import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema } from '../src/config.js';
import { Orchestrator, ownWorkBeforeDelegating } from '../src/orchestrator.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

const opus = { id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 2 };
function setup(t: TestContext, script: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>, extra: object = {}, selection: string = orchestratorSelection) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-delegation-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' }, ...extra });
  const timeouts: number[] = [];
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async (_id, _command, timeout) => { timeouts.push(timeout); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }; } };
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    run: r => script(engine, r), auth: async () => ({ loggedIn: true, detail: 'test' }) };
  engine = new Orchestrator(config, store, { claude: provider, qoder: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, config, timeouts, chat: store.createChat(dir, selection) };
}
type Result = { quotient_note?: string };
const work = async (engine: Orchestrator, r: RunRequest, times: number) => {
  const notes: [number, string][] = [];
  for (let i = 1; i <= times; i++) {
    const { quotient_note } = await engine.tool(r.mcpToken, 'exec', { command: `step ${i}` }) as Result;
    if (quotient_note) notes.push([i, quotient_note]);
  }
  return notes;
};

test('much own work brings a reminder that names cheaper workers, at most twice, and refuses nothing', async t => {
  let notes: [number, string][] = [];
  const s = setup(t, async function* (engine, r) { notes = await work(engine, r, ownWorkBeforeDelegating * 3); yield { type: 'done' }; });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(notes.map(([call]) => call), [ownWorkBeforeDelegating, ownWorkBeforeDelegating * 2]);
  assert.match(notes[0]![1], /Available: claude-sonnet \(claude, usage unknown\)\./);
});

test('delegating restarts the count, and native file tools count and carry the reminder', async t => {
  let delegated: [number, string][] = [], native: string | undefined;
  const s = setup(t, async function* (engine, r) {
    if (r.role === 'worker') { assert.deepEqual(await work(engine, r, ownWorkBeforeDelegating + 1), []); yield { type: 'done' }; return; }
    await work(engine, r, ownWorkBeforeDelegating - 1);
    const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '' }) as { id: string };
    await engine.tool(r.mcpToken, 'wait_worker', { id });
    delegated = await work(engine, r, ownWorkBeforeDelegating - 1);
    await engine.nativeTool(r.mcpToken, { phase: 'before', id: 'a', name: 'Read', path: 'a.txt' });
    native = (await engine.nativeTool(r.mcpToken, { phase: 'after', id: 'a', name: 'Read', path: 'a.txt' }) as { note?: string }).note;
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(delegated, []); assert.match(native!, /claude-sonnet/);
});

for (const [name, extra, selection] of [
  ['there is no candidate', { models: [opus] }, orchestratorSelection],
  ['the user picked the model', {}, 'claude-opus'],
  ['no delegation is left', { budget: { max_delegations: 0 } }, orchestratorSelection],
] as const) {
  test(`no reminder when ${name}`, async t => {
    let notes: [number, string][] | undefined;
    const s = setup(t, async function* (engine, r) { notes = await work(engine, r, ownWorkBeforeDelegating * 2); yield { type: 'done' }; }, extra, selection);
    assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
    assert.deepEqual(notes, []);
  });
}

test('free models are named first and blocked accounts are left out', async t => {
  let note = '';
  const s = setup(t, async function* (engine, r) { note = (await work(engine, r, ownWorkBeforeDelegating))[0]![1]; yield { type: 'done' }; });
  const engine = s.engine as any;
  s.config.accounts.push({ id: 'spare', provider: 'claude', credential_home: '/tmp/spare' });
  s.config.models.push({ id: 'sonnet-spare', provider: 'claude', account: 'spare', model: 'sonnet', relative_cost: 1 }, { id: 'qoder-efficient', provider: 'qoder', model: 'efficient', relative_cost: 1 });
  engine.qoderRates = new Map([['efficient', 0]]); engine.qoderRatesObservedAt = Date.now();
  const quota = (subscription: string, percent: number) => s.store.quota({ subscription, window: 'five_hour', percent, resetsAt: Date.now() + 3_600_000, limited: false, source: 'cli' });
  quota('claude', 95); quota('claude/spare', 30);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.match(note, /Available: qoder-efficient \(free\), sonnet-spare \(claude\/spare, 70% left\)\./);
});

test('accounts of one model are listed with the most room first, and unknown usage is not zero', async t => {
  const prompts: string[] = []; let usage: { account_preference?: string } = {};
  const s = setup(t, async function* (engine, r) { prompts.push(r.prompt); usage = await engine.tool(r.mcpToken, 'get_usage', {}) as typeof usage; yield { type: 'done' }; });
  for (const id of ['half', 'fresh']) {
    s.config.accounts.push({ id, provider: 'claude', credential_home: `/tmp/${id}` });
    s.config.models.push({ id: `opus-${id}`, provider: 'claude', account: id, model: 'opus', relative_cost: 2 });
  }
  const quota = (subscription: string, percent: number) => s.store.quota({ subscription, window: 'five_hour', percent, resetsAt: Date.now() + 3_600_000, limited: false, source: 'cli' });
  quota('claude/half', 60);
  await s.engine.turn(s.chat.id, 'go', () => {});
  assert.match(prompts[0]!, /opus-half \(half account, 40% left\) then claude-opus \(main account, usage unknown\) then opus-fresh \(fresh account, usage unknown\)/);
  quota('claude/fresh', 10); quota('claude', 99);
  await s.engine.turn(s.chat.id, 'go again', () => {});
  assert.match(usage.account_preference!, /opus-fresh \(fresh account, 90% left\) then opus-half \(half account, 40% left\) then claude-opus \(main account, at its limit\)/);
});

test('a model is free only while its rate is current; an old rate that costs credits is still shown', async t => {
  const seen: string[] = [];
  const s = setup(t, async function* (_engine, r) { seen.push(r.instructions); yield { type: 'done' }; });
  const engine = s.engine as any;
  s.config.models.push({ id: 'qoder-efficient', provider: 'qoder', model: 'efficient', relative_cost: 1 }, { id: 'qoder-auto', provider: 'qoder', model: 'auto', relative_cost: 1 });
  engine.qoderRates = new Map([['efficient', 0], ['auto', 0.3]]);
  for (const observedAt of [Date.now(), 0]) { engine.qoderRatesObservedAt = observedAt; await s.engine.turn(s.chat.id, 'hi', () => {}); }
  assert.match(seen[0]!, /"id":"qoder-efficient"[^}]*"credit_multiplier":0,"free":true/);
  assert.doesNotMatch(seen[1]!, /"free":true|"credit_multiplier":0[,}]/);
  assert.match(seen[1]!, /"credit_multiplier":0.3/);
});

test('exec may run ten minutes for a Claude model', async t => {
  const s = setup(t, async function* (engine, r) {
    await engine.tool(r.mcpToken, 'exec', { command: 'npm test', timeout_ms: 600_000 });
    await engine.tool(r.mcpToken, 'exec', { command: 'pwd' });
    await assert.rejects(engine.tool(r.mcpToken, 'exec', { command: 'pwd', timeout_ms: 600_001 }));
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(s.timeouts, [600_000, 30_000]);
});

test('one install call waits for an install that takes longer than the spawner answers', async t => {
  let calls = 0, status = '';
  const s = setup(t, async function* (engine, r) {
    const running = engine.tool(r.mcpToken, 'install_packages', { packages: ['cmake'], reason: 'build' });
    status = (await running as { status: string }).status; yield { type: 'done' };
  });
  const sandbox = (s.engine as any).sandbox as Sandbox;
  sandbox.packages = async () => ({ installed: [], pending: ['cmake'] });
  sandbox.install = async (_path, packages) => ++calls < 3 ? { status: 'installing' } : { status: 'installed', packages };
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.equal(status, 'installed'); assert.equal(calls, 3);
});

test('the default orchestrator is the newest Opus, whatever order versions were found in', t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const engine = s.engine as any;
  for (const model of ['claude-opus-5-10', 'claude-opus-5-6', 'claude-opus-4-20250514']) s.config.models.push({ id: model, provider: 'claude', model, relative_cost: 2 });
  engine.replaceClaudeDefaults();
  assert.equal(s.engine.orchestratorModel, 'claude-opus-5-10');
});

test('the native file hook hands the reminder to Claude', async t => {
  let note: string | undefined = 'delegate';
  const server = createServer((req, res) => { req.resume(); req.on('end', () => res.end(JSON.stringify({ recorded: true, ...(note ? { note } : {}) }))); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const connection = Buffer.from(JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, token: 'x' })).toString('base64');
  const hook = () => new Promise<string>(resolve => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/native-hook.js', import.meta.url)), connection, 'after']);
    let out = ''; child.stdout.on('data', chunk => { out += chunk; }); child.on('close', () => resolve(out));
    child.stdin.end(JSON.stringify({ tool_use_id: 'a', tool_name: 'Read', hook_event_name: 'PostToolUse' }));
  });
  assert.deepEqual(JSON.parse(await hook()), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'delegate' } });
  note = undefined;
  assert.deepEqual(JSON.parse(await hook()), {});
});
