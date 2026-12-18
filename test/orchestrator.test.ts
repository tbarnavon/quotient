import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { emptyUsage, type Provider, type ProviderEvent, type RunRequest, type Event } from '../src/types.js';
import type { Sandbox } from '../src/spawner.js';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { resolve, promise }; }
function setup(t: any, run: (r: RunRequest) => AsyncIterable<ProviderEvent>, budget: object = {}, orchestrator: object = {}, sandboxOverride?: Sandbox) {
  const dir = mkdtempSync(join(tmpdir(), 'quotient-engine-'));
  const store = new Store(dir); const config = configSchema.parse({ workspace_roots: [dir], budget, orchestrator });
  const calls: string[] = [];
  const sandbox: Sandbox = { create: async () => { calls.push('create'); }, exec: async (_id, command) => { calls.push(command); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }; }, stop: async () => { calls.push('stop'); } };
  const provider: Provider = { run, auth: async () => ({ loggedIn: true, detail: 'test' }) };
  const engine = new Orchestrator(config, store, { claude: provider }, sandboxOverride ?? sandbox, 'http://localhost/tools');
  t.after(async () => { await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { engine, store, calls, chat: store.createChat(dir, 'claude-opus') };
}

test('one active turn per chat, independent chats run concurrently, cancellation persists', async t => {
  const first = deferred(), second = deferred(); let count = 0;
  const s = setup(t, async function* (r) {
    (++count === 1 ? first : second).resolve();
    await new Promise<void>(resolve => r.signal.addEventListener('abort', () => resolve(), { once: true }));
    r.signal.throwIfAborted(); yield { type: 'done' };
  });
  const chat2 = s.store.createChat(s.chat.workspace, 'claude-opus');
  const one = s.engine.turn(s.chat.id, 'one', () => {}); await first.promise;
  await assert.rejects(s.engine.turn(s.chat.id, 'same chat', () => {}), /already running/);
  const two = s.engine.turn(chat2.id, 'two', () => {}); await second.promise;
  s.engine.stop(s.chat.id); s.engine.stop(chat2.id);
  assert.equal(await one, 'cancelled'); assert.equal(await two, 'cancelled');
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM prompts WHERE status='cancelled'").get()!.n, 2);
});

test('delegation is serial, scoped, waits without worker tokens and preserves original', async t => {
  let s: ReturnType<typeof setup>; const gate = deferred(), workerReady = deferred(); let workerToken = '';
  s = setup(t, async function* (r) {
    if (r.role === 'worker') {
      workerToken = r.mcpToken; assert.match(r.prompt, /ORIGINAL USER PROMPT.*\noriginal request/);
      workerReady.resolve();
      await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'bad', context: '' }), /unavailable/);
      await s.engine.tool(r.mcpToken, 'report_progress', { step: 'testing', done: 'edited', next: 'verify' });
      await gate.promise;
      yield { type: 'text', text: 'verified' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 10, output: 2 } }; yield { type: 'done' }; return;
    }
    const worker = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'implement and test', context: 'file x; return tests' }) as { id: string };
    await workerReady.promise;
    await assert.rejects(s.engine.tool(r.mcpToken, 'exec', { command: 'pwd' }), /Wait for the current worker/);
    const snapshot = await s.engine.tool(r.mcpToken, 'get_worker_status', { id: worker.id }) as { status: string };
    assert.equal(snapshot.status, 'running');
    gate.resolve();
    const final = await s.engine.tool(r.mcpToken, 'wait_worker', { id: worker.id }) as { status: string; summary: string };
    assert.equal(final.status, 'ok'); assert.equal(final.summary, 'verified');
    await s.engine.tool(r.mcpToken, 'exec', { command: 'pwd' });
    yield { type: 'text', text: 'reviewed' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 20, output: 3 } }; yield { type: 'done' };
  });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'original request', e => events.push(e)), 'ok');
  assert.deepEqual(s.calls, ['create', 'pwd', 'stop']);
  assert.equal(events.at(-1)?.tokens, 35); assert.equal(events.at(-1)?.delegations, 1);
  assert.equal(s.engine.hasContext(workerToken), false);
  await assert.rejects(s.engine.tool(workerToken, 'get_usage', {}), /Expired/);
});

test('opt-in workers run concurrently within their cap and own separate conversation sandboxes', async t => {
  let s: ReturnType<typeof setup>; const gate = deferred(), ready = deferred(); let workers = 0;
  const creations: string[] = [], stops: string[] = [];
  s = setup(t, async function* (r) {
    if (r.role === 'worker') {
      await s.engine.tool(r.mcpToken, 'exec', { command: 'worker-check' });
      if (++workers === 2) ready.resolve();
      await gate.promise;
      yield { type: 'done' }; return;
    }
    const first = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'one', context: '' }) as { id: string };
    const second = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'two', context: '' }) as { id: string };
    await ready.promise;
    await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'three', context: '' }), /worker limit/);
    await assert.rejects(s.engine.tool(r.mcpToken, 'exec', { command: 'parent-check' }), /Wait/);
    gate.resolve();
    for (const w of [first, second]) await s.engine.tool(r.mcpToken, 'wait_worker', { id: w.id });
    await s.engine.tool(r.mcpToken, 'exec', { command: 'parent-check' });
    yield { type: 'done' };
  }, {}, { parallelism: { enabled: true, max_workers: 2, native_subagents: false } }, {
    create: async (id, _path, owner) => { assert.equal(owner.chatId, s.chat.id); creations.push(id); },
    exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
    stop: async id => { stops.push(id); },
  });
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'ok');
  assert.equal(creations.length, 3); assert.equal(new Set(creations).size, 3);
  assert.ok(!creations.includes(s.chat.id)); assert.deepEqual(new Set(stops), new Set(creations));
});

test('quota gate rejects workers on the same exhausted subscription and budget caps delegation', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'do work', context: '' }), /quota switch/);
    yield { type: 'text', text: 'wait for reset' }; yield { type: 'done' };
  });
  s.store.quota({ subscription: 'claude', window: 'seven_day', percent: 96, resetsAt: Date.now() + 100000, limited: false, source: 'cli' });
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'ok');
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE role='worker'").get()!.n, 0);
  let limited: ReturnType<typeof setup>;
  limited = setup(t, async function* (r) {
    await assert.rejects(limited.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'do work', context: '' }), /Delegation budget/);
    yield { type: 'done' };
  }, { max_delegations: 0 });
  assert.equal(await limited.engine.turn(limited.chat.id, 'work', () => {}), 'ok');
});

test('observed token limit aborts further model work and records tokens', async t => {
  const s = setup(t, async function* (r) {
    yield { type: 'usage', usage: { ...emptyUsage(), input: 110 } };
    r.signal.throwIfAborted(); yield { type: 'text', text: 'must not appear' };
  }, { max_tokens: 100 });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => events.push(e)), 'budget_exhausted');
  assert.ok(!events.some(e => e.text === 'must not appear')); assert.equal(events.at(-1)?.tokens, 110);
});

test('tool-call cap cancels runaway work and failed provider results are not success', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) { await s.engine.tool(r.mcpToken, 'get_usage', {}); await s.engine.tool(r.mcpToken, 'get_usage', {}); yield { type: 'done' }; }, { max_tool_calls: 1 });
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'budget_exhausted');
  const failure = setup(t, async function* () { yield { type: 'error', message: 'quota exhausted', rateLimited: true }; yield { type: 'done' }; });
  assert.equal(await failure.engine.turn(failure.chat.id, 'work', () => {}), 'quota_hit');
  assert.equal(failure.store.quotas()[0].limited, true);
});

test('native file gates reserve one operation, reject escapes and share the MCP hard budget', async t => {
  let s: ReturnType<typeof setup>, cap = '';
  s = setup(t, async function* (r) {
    cap = r.mcpToken;
    await assert.rejects(s.engine.nativeTool(cap, { phase: 'before', id: 'escape', name: 'Read', path: '../outside' }), /outside/);
    const before = s.engine.nativeTool(cap, { phase: 'before', id: 'file', name: 'Write', path: 'new.txt' });
    await assert.rejects(s.engine.nativeTool(cap, { phase: 'before', id: 'race', name: 'Read', path: '.' }), /one tool call/);
    await before;
    await assert.rejects(s.engine.tool(cap, 'exec', { command: 'pwd' }), /one tool call/);
    await assert.rejects(s.engine.nativeTool(cap, { phase: 'after', id: 'wrong', name: 'Write' }), /does not match/);
    await s.engine.nativeTool(cap, { phase: 'after', id: 'file', name: 'Write', path: 'new.txt' });
    await assert.rejects(s.engine.tool(cap, 'get_usage', {}), /Tool-call budget/);
    yield { type: 'done' };
  }, { max_tool_calls: 1 });
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'budget_exhausted');
  await assert.rejects(s.engine.nativeTool(cap, { phase: 'before', id: 'old', name: 'Read', path: '.' }), /Expired/);
});

test('worker escalation is terminal and reports changes without another model', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.role === 'worker') {
      await s.engine.tool(r.mcpToken, 'escalate', { status: 'needs_decision', report: 'Need schema choice; no files changed' });
      r.signal.throwIfAborted(); return;
    }
    const w = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'work', context: 'inspect' }) as { id: string };
    const result = await s.engine.tool(r.mcpToken, 'wait_worker', { id: w.id }) as { status: string; summary: string };
    assert.equal(result.status, 'escalated:needs_decision'); assert.match(result.summary, /no files changed/);
    yield { type: 'text', text: 'Please choose schema' }; yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'ok');
});
