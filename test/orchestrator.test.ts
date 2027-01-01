import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema } from '../src/config.js';
import { Store, type EvaluationSample } from '../src/store.js';
import { memoryKey } from '../src/memory.js';
import { Orchestrator } from '../src/orchestrator.js';
import { OrchestratorRunInterrupted } from '../src/orchestrator-run.js';
import { emptyUsage, orchestratorSelection, type Provider, type ProviderEvent, type RunRequest, type Event } from '../src/types.js';
import { HttpError } from '../src/http.js';
import type { Sandbox } from '../src/spawner.js';
import { apiServer } from '../src/server.js';
import { approvalView, toolTitle } from '../src/worker-view.js';
import { plainResult } from '../src/output.js';
import { claudeEvents } from '../src/providers.js';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { resolve, promise }; }
function setup(t: any, run: (r: RunRequest) => AsyncIterable<ProviderEvent>, budget: object = {}, orchestrator: object = {}, sandboxOverride?: Sandbox) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-engine-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state')); const config = configSchema.parse({ workspace_roots: [dir], budget, orchestrator, permissions: { default_mode: 'full-access', approval_timeout_ms: 1000 } });
  const calls: string[] = [];
  const sandbox: Sandbox = { create: async () => { calls.push('create'); }, exec: async (_id, command) => { calls.push(command); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }; }, stop: async () => { calls.push('stop'); } };
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true }, run, auth: async () => ({ loggedIn: true, detail: 'test' }) };
  const engine = new Orchestrator(config, store, { claude: provider }, sandboxOverride ?? sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, calls, chat: store.createChat(dir, orchestratorSelection) };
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

test('a reopened store preserves completed work and reconciles interrupted writes and approvals', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const run = s.store.startOrchestratorRun(s.chat.id, 'original workspace request', 'code', id => ({
    id, rootId: id, mode: 'efficient', coordinator: 'claude-opus', status: 'running', workers: [], approvals: [],
  }));
  const completed = { id: 'finished', model: 'claude-haiku', task: 'inspect', status: 'ok', step: 'done', done: 'checked files', next: '', summary: 'existing result', changedFiles: [] };
  run.workers.push(completed, { ...completed, id: 'unfinished', status: 'running', pendingEffect: 'Write', sandboxUsed: true });
  const approval = s.store.createApproval(s.chat.id, run.id, 'tool', { operation: 'Write' });
  run.approvals.push({ id: approval.id, kind: 'tool', status: 'pending', workerId: 'unfinished' });
  s.store.saveOrchestratorRun(run);
  const reopened = new Store(dirname(s.store.path));
  t.after(() => reopened.close());
  const checkpoint = reopened.orchestratorCheckpoint(s.chat.id)!;
  assert.equal(checkpoint.original, 'original workspace request');
  assert.equal(checkpoint.attempts[0].status, 'interrupted');
  assert.deepEqual(checkpoint.attempts[0].workers[0], completed);
  assert.equal(checkpoint.attempts[0].workers[1].status, 'interrupted');
  assert.equal(checkpoint.attempts[0].workers[1].pendingEffect, 'Write');
  assert.equal(checkpoint.attempts[0].approvals[0].status, 'interrupted');
  assert.deepEqual(reopened.approvals(s.chat.id), []);
  const cleaned: string[] = [];
  const sandbox: Sandbox = {
    create: async () => { throw new Error('No sandbox should be created for recovery'); },
    exec: async () => { throw new Error('No prior command should be replayed'); },
    stop: async id => { cleaned.push(id); },
  };
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (request) {
      assert.deepEqual(cleaned, ['unfinished']);
      assert.match(request.prompt, /original workspace request/);
      assert.match(request.prompt, /existing result/);
      assert.match(request.prompt, /uncertain effects/);
      yield { type: 'done' };
    },
  };
  const recovered = new Orchestrator(s.engine.config, reopened, { claude: provider }, sandbox); recovered.taskListRequired = false;
  assert.equal(await recovered.turn(s.chat.id, 'Continue where you left off.', () => {}), 'ok');
  assert.equal(reopened.orchestratorRuns(s.chat.id).at(-1)?.resumedWithUncertainEffects, true);
});

test('disconnecting during a native write keeps the pending operation visible for recovery', async t => {
  const ready = deferred();
  const stop = new AbortController();
  const s = setup(t, async function* (request) {
    await s.engine.nativeTool(request.mcpToken, { phase: 'before', id: 'write-1', name: 'Write', path: 'example.txt' });
    ready.resolve();
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    request.signal.throwIfAborted();
    yield { type: 'done' };
  });
  const turn = s.engine.turn(s.chat.id, 'write example', () => {}, stop.signal);
  await ready.promise;
  assert.equal(s.store.orchestratorRuns(s.chat.id)[0].pendingEffect, 'Write');
  stop.abort(new OrchestratorRunInterrupted('Disconnected'));
  assert.equal(await turn, 'interrupted');
  const saved = s.store.orchestratorCheckpoint(s.chat.id)?.attempts[0];
  assert.equal(saved?.status, 'interrupted');
  assert.equal(saved?.pendingEffect, 'Write');
});

test('delegation is scoped, lets the orchestrator work meanwhile, waits without worker tokens and preserves original', async t => {
  let s: ReturnType<typeof setup>; const gate = deferred(), workerReady = deferred(); let workerToken = '';
  s = setup(t, async function* (r) {
    if (r.role === 'worker') {
      workerToken = r.mcpToken; assert.match(r.prompt, /^YOUR TASK:[\s\S]*ORIGINAL USER PROMPT \(background only[^\n]*\noriginal request/);
      workerReady.resolve();
      await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'bad', context: '' }), /unavailable/);
      await s.engine.tool(r.mcpToken, 'report_progress', { step: 'testing', done: 'edited', next: 'verify' });
      await gate.promise;
      yield { type: 'text', text: 'verified' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 10, output: 2 } }; yield { type: 'done' }; return;
    }
    const worker = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'implement and test', context: 'file x; return tests' }) as { id: string };
    await workerReady.promise;
    await s.engine.tool(r.mcpToken, 'exec', { command: 'ls' });
    const read = { id: 'read', name: 'Read', path: 'x' };
    await s.engine.nativeTool(r.mcpToken, { ...read, phase: 'before' });
    await s.engine.nativeTool(r.mcpToken, { ...read, phase: 'after' });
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
  assert.deepEqual(s.calls, ['create', 'ls', 'pwd']);
  await s.engine.close(); assert.deepEqual(s.calls, ['create', 'ls', 'pwd', 'stop']);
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
    await s.engine.tool(r.mcpToken, 'exec', { command: 'parent-check' });
    await assert.rejects(s.engine.tool(r.mcpToken, 'pause_for_quota', { model: 'claude-haiku', reason: 'Too early' }), /Wait for the running workers/);
    gate.resolve();
    for (const w of [first, second]) await s.engine.tool(r.mcpToken, 'wait_worker', { id: w.id });
    await s.engine.tool(r.mcpToken, 'exec', { command: 'parent-check' });
    yield { type: 'done' };
  }, {}, { parallelism: { enabled: true, max_workers: 2, native_subagents: false } }, {
    create: async (id, _path, owner) => {
      assert.equal(owner.chatId, s.chat.id); creations.push(id);
      assert.deepEqual(owner.resources, owner.role === 'worker' ? { cpus: 4, memory_gb: 8 } : { cpus: 2, memory_gb: 3 });
    },
    exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
    stop: async id => { stops.push(id); },
  });
  s.engine.config.workers.cpus = 4; s.engine.config.workers.memory_gb = 8;
  s.engine.config.runtime.cpus = 2; s.engine.config.runtime.memory_gb = 3;
  s.engine.setOrchestratorMode(s.chat.id, 'fast');
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'ok');
  assert.equal(creations.length, 3); assert.equal(new Set(creations).size, 3);
  assert.ok(creations.includes(s.chat.id)); assert.equal(stops.length, 2);
  await s.engine.close(); assert.deepEqual(new Set(stops), new Set(creations));
});

test('quota gate rejects workers on the same exhausted subscription and budget caps delegation', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'do work', context: '' }), /quota switch/);
    await s.engine.tool(r.mcpToken, 'record_quota_decision', { reason: 'Finish with the evidence already collected.' });
    yield { type: 'text', text: 'finished using available evidence' }; yield { type: 'done' };
  });
  s.store.quota({ subscription: 'claude', window: 'seven_day', percent: 96, resetsAt: Date.now() + 100000, limited: false, source: 'cli' });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'work', event => events.push(event)), 'ok');
  assert.equal(s.store.orchestratorRuns(s.chat.id)[0].decision, 'Finish with the evidence already collected.');
  assert.match(JSON.stringify(events.find(event => event.type === 'orchestrator_summary')), /Finish with the evidence already collected/);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE role='worker'").get()!.n, 0);
  let limited: ReturnType<typeof setup>;
  limited = setup(t, async function* (r) {
    await assert.rejects(limited.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'do work', context: '' }), /Delegation budget/);
    yield { type: 'done' };
  }, { max_delegations: 0 });
  assert.equal(await limited.engine.turn(limited.chat.id, 'work', e => { if (e.type === 'approval_required') limited.engine.approve(limited.chat.id, String(e.id), false); }), 'budget_exhausted');
});

const deny = (s: ReturnType<typeof setup>) => (e: Event) => { if (e.type === 'approval_required') s.engine.approve(s.chat.id, String(e.id), false); };

test('observed token limit aborts further model work and records tokens', async t => {
  const s = setup(t, async function* (r) {
    yield { type: 'usage', usage: { ...emptyUsage(), input: 11000 } };
    r.signal.throwIfAborted(); yield { type: 'text', text: 'must not appear' };
  }, { max_tokens: 10000 });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => { events.push(e); deny(s)(e); }), 'budget_exhausted');
  assert.ok(!events.some(e => e.text === 'must not appear')); assert.equal(events.at(-1)?.tokens, 11000);
});

test('tool-call cap cancels runaway work and failed provider results are not success', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) { await s.engine.tool(r.mcpToken, 'get_usage', {}); await s.engine.tool(r.mcpToken, 'get_usage', {}); yield { type: 'done' }; }, { max_tool_calls: 1 });
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => deny(s)(e)), 'budget_exhausted');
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
    let raced = false;
    const race = s.engine.nativeTool(cap, { phase: 'before', id: 'race', name: 'Read', path: '.' }).then(() => { raced = true; });
    await before; await delay(50); assert.equal(raced, false);
    await assert.rejects(s.engine.nativeTool(cap, { phase: 'after', id: 'wrong', name: 'Write' }), /does not match/);
    await s.engine.nativeTool(cap, { phase: 'after', id: 'file', name: 'Write', path: 'new.txt' });
    await race; await s.engine.nativeTool(cap, { phase: 'after', id: 'race', name: 'Read', path: '.' });
    await assert.rejects(s.engine.tool(cap, 'get_usage', {}), /Tool-call budget/);
    yield { type: 'done' };
  }, { max_tool_calls: 2 });
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => deny(s)(e)), 'budget_exhausted');
  await assert.rejects(s.engine.nativeTool(cap, { phase: 'before', id: 'old', name: 'Read', path: '.' }), /Expired/);
});

test('fallback estimates cannot exceed the prompt cap and remain successful', async t => {
  const s = setup(t, async function* () { yield { type: 'text', text: 'x'.repeat(80000) }; yield { type: 'done' }; }, { max_tokens: 10000 });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'short', e => { events.push(e); if (e.type === 'approval_required') s.engine.approve(s.chat.id, String(e.id), false); }), 'budget_exhausted');
  assert.ok(Number(events.at(-1)?.tokens) > 20000);
  const call = s.store.db.prepare('SELECT outcome,estimated FROM calls').get()!;
  assert.equal(call.outcome, 'budget_exhausted'); assert.equal(call.estimated, 1);
});

test('only a scoped human approval can increase the active prompt budget', async t => {
  const s = setup(t, async function* (r) {
    yield { type: 'usage', usage: { ...emptyUsage(), input: 11000 } };
    r.signal.throwIfAborted(); yield { type: 'done' };
  }, { max_tokens: 10000 });
  const other = s.store.createChat(s.chat.workspace, 'claude-opus');
  let id = '';
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => {
    if (e.type === 'approval_required') {
      id = String(e.id);
      assert.throws(() => s.engine.approve(other.id, id, true), /not found/);
      s.engine.approve(s.chat.id, id, true);
    }
  }), 'ok');
  assert.equal(s.store.approval(id)?.status, 'approved');
  assert.equal(s.engine.config.budget.max_tokens, 10000);
  assert.throws(() => s.engine.approve(s.chat.id, id, true), /not found/);
});

test('a turn at its tool-call limit waits for the answer past the approval and silence timeouts', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    for (let i = 0; i < 2; i++) await s.engine.tool(r.mcpToken, 'get_usage', {});
    yield { type: 'done' };
  }, { max_tool_calls: 1, timeout_ms: 1000 });
  const run = async (allowed: boolean) => {
    const events: Event[] = [];
    const status = await s.engine.turn(s.chat.id, 'work', e => {
      events.push(e);
      if (e.type === 'approval_required') setTimeout(() => s.engine.approve(s.chat.id, String(e.id), allowed), 2500);
    });
    return { status, events };
  };
  const approved = await run(true);
  assert.equal(approved.status, 'ok');
  assert.match(JSON.stringify(approved.events.find(e => e.type === 'approval_required')!.detail), /used its 1 tool calls. Approve to allow 3/);
  const denied = await run(false);
  assert.equal(denied.status, 'budget_exhausted');
  assert.match(String(denied.events.filter(e => e.type === 'error').at(-1)!.message), /limit of 1 tool calls, and the request for more was not approved.*Tool calls per turn/);
});

test('a budget request never goes past the most a turn can have', async t => {
  const s = setup(t, async function* (r) {
    yield { type: 'usage', usage: { ...emptyUsage(), input: 6_100_000 } }; r.signal.throwIfAborted();
    yield { type: 'usage', usage: { ...emptyUsage(), input: 11_000_000 } }; r.signal.throwIfAborted();
    yield { type: 'done' };
  }, { max_tokens: 6_000_000 });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => { events.push(e); if (e.type === 'approval_required') s.engine.approve(s.chat.id, String(e.id), true); }), 'budget_exhausted');
  const asked = events.filter(e => e.type === 'approval_required');
  assert.equal(asked.length, 1); assert.equal((asked[0]!.detail as any).proposed.max_tokens, 10_000_000);
  assert.match(String(events.filter(e => e.type === 'error').at(-1)!.message), /the most one turn can have/);
});

test('supervised writes and commands require approval, and cancellation settles requests', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    await s.engine.nativeTool(r.mcpToken, { phase: 'before', id: 'write', name: 'Write', path: 'new.txt' });
    await s.engine.nativeTool(r.mcpToken, { phase: 'after', id: 'write', name: 'Write', path: 'new.txt' });
    await s.engine.tool(r.mcpToken, 'exec', { command: 'approved' });
    yield { type: 'done' };
  });
  s.engine.setMode(s.chat.id, 'supervised');
  const ids: string[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => {
    if (e.type === 'approval_required') {
      assert.ok(!s.calls.length); ids.push(String(e.id)); s.engine.approve(s.chat.id, String(e.id), true);
    }
  }), 'ok');
  assert.equal(ids.length, 2); assert.deepEqual(s.calls, ['create', 'approved']);
  assert.equal(await s.engine.turn(s.chat.id, 'cancel', e => { if (e.type === 'approval_required') s.engine.stop(s.chat.id); }), 'cancelled');
  assert.equal(s.store.approvals(s.chat.id).length, 0);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM approvals WHERE status='cancelled'").get()!.n, 1);
});

test('chat runtimes persist across turns and close without removing workspace files', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) { await s.engine.tool(r.mcpToken, 'exec', { command: 'persistent' }); yield { type: 'done' }; });
  assert.equal(await s.engine.turn(s.chat.id, 'one', () => {}), 'ok');
  assert.equal(await s.engine.turn(s.chat.id, 'two', () => {}), 'ok');
  assert.deepEqual(s.calls, ['create', 'persistent', 'persistent']);
  await s.engine.closeChatRuntime(s.chat.id); assert.deepEqual(s.calls, ['create', 'persistent', 'persistent', 'stop']);
  assert.equal(await s.engine.turn(s.chat.id, 'three', () => {}), 'ok'); assert.deepEqual(s.calls.slice(-2), ['create', 'persistent']);
});

test('runtime idle expiry closes owned resources before the next turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let s: ReturnType<typeof setup>; s = setup(t, async function* (r) { await s.engine.tool(r.mcpToken, 'exec', { command: 'work' }); yield { type: 'done' }; });
  s.engine.config.runtime.idle_timeout_ms = 1000;
  assert.equal(await s.engine.turn(s.chat.id, 'one', () => {}), 'ok');
  t.mock.timers.tick(1001);
  assert.equal(await s.engine.turn(s.chat.id, 'two', () => {}), 'ok');
  assert.deepEqual(s.calls, ['create', 'work', 'stop', 'create', 'work']);
});

test('repeated execution failures warn the orchestrator before they stop the turn', async t => {
  const failing = { create: async () => {}, exec: async () => ({ stdout: '', stderr: 'Cannot find module /workspace/test.ts at line 12', exitCode: 1, timedOut: false, truncated: false }), stop: async () => {} };
  const run = async (attempts: number) => {
    const results: any[] = [], events: Event[] = [];
    let s: ReturnType<typeof setup>; s = setup(t, async function* (r) {
      for (let i = 0; i < attempts; i++) results.push(await s.engine.tool(r.mcpToken, 'exec', { command: `npm test -- ${i}` }));
      r.signal.throwIfAborted(); yield { type: 'done' };
    }, {}, {}, failing);
    return { status: await s.engine.turn(s.chat.id, 'work', event => events.push(event)), results, alerted: events.some(event => event.type === 'execution_alert' && event.kind === 'repeated_failure') };
  };
  const warned = await run(3);
  assert.equal(warned.status, 'ok'); assert.equal(warned.alerted, false);
  assert.equal(warned.results[1].notice, undefined); assert.match(warned.results[2].notice, /Change approach/);
  const stopped = await run(8);
  assert.equal(stopped.status, 'error'); assert.equal(stopped.alerted, true);
});

test('a search without matches is not a repeated failure', async t => {
  let s: ReturnType<typeof setup>; s = setup(t, async function* (r) {
    for (let i = 0; i < 9; i++) await s.engine.tool(r.mcpToken, 'exec', { command: `grep word${i} file` });
    r.signal.throwIfAborted(); yield { type: 'done' };
  }, {}, {}, { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 1, timedOut: false, truncated: false }), stop: async () => {} });
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'ok');
});

test('scratch chats are isolated, persistent and need no git repository', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  s.engine.config.scratch_root = join(s.chat.workspace, 'scratch');
  const first = await s.engine.createChat(), second = await s.engine.createChat();
  assert.notEqual(first.workspace, second.workspace); assert.equal(first.workspace_kind, 'scratch');
  assert.equal(s.store.chat(first.id)?.workspace, first.workspace);
  assert.equal(await s.engine.turn(first.id, 'hello', () => {}), 'ok');
  await assert.rejects(s.engine.createChat('/'), /outside/);
});

test('a "No project" folder made by the client opens as a scratch chat', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-scratch-'))); t.after(() => rmSync(base, { recursive: true, force: true }));
  // Beside the workspace roots, as /scratch is beside /projects in the containers.
  const scratch = join(base, 'scratch'), folder = join(scratch, '2026-12-25-test'), link = join(base, 'link');
  mkdirSync(folder, { recursive: true }); mkdirSync(join(base, 'scratch-other')); symlinkSync(scratch, link);
  s.engine.config.scratch_root = scratch;
  const chat = await s.engine.createChat(folder);
  assert.equal(chat.workspace, folder); assert.equal(chat.workspace_kind, 'scratch');
  assert.equal(await s.engine.turn(chat.id, 'hello', () => {}), 'ok');
  assert.equal((await s.engine.createChat(join(link, '2026-12-25-test'))).workspace, folder);
  assert.equal((await s.engine.createChat(s.chat.workspace)).workspace_kind, 'project');
  for (const path of [scratch, base, join(base, 'scratch-other')]) await assert.rejects(s.engine.createChat(path), /outside/);
  await assert.rejects(s.engine.runRemote({ project: folder, model: 'claude-opus', title: 'x', brief: 'x' }, () => {}), /outside/);
});

test('worker messages run at turn boundaries with stable identity, session and accounting', async t => {
  let s: ReturnType<typeof setup>; const ready = deferred(), release = deferred(); let workerCalls = 0; let identity = '';
  s = setup(t, async function* (r) {
    if (r.role === 'worker') {
      workerCalls++; assert.equal(r.identity, identity || r.identity); identity = r.identity!;
      if (workerCalls === 1) {
        assert.equal(r.sessionId, undefined); yield { type: 'session', id: 'worker-session' };
        await s.engine.tool(r.mcpToken, 'report_progress', { step: 'editing', done: 'inspected', next: 'verify' });
        await s.engine.nativeTool(r.mcpToken, { phase: 'before', id: 'file', name: 'Write', path: 'result.txt' });
        await s.engine.nativeTool(r.mcpToken, { phase: 'after', id: 'file', name: 'Write', path: 'result.txt' });
        ready.resolve(); await release.promise;
      } else {
        assert.equal(r.sessionId, 'worker-session'); assert.doesNotMatch(r.prompt, /ORIGINAL USER PROMPT/);
        assert.match(r.prompt, workerCalls === 2 ? /What did you verify/ : /Also check edge cases/);
      }
      yield { type: 'usage', usage: { ...emptyUsage(), input: 10 } }; yield { type: 'text', text: `reply ${workerCalls}` }; yield { type: 'done' }; return;
    }
    const w = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'work', context: '' }) as { id: string };
    await ready.promise;
    await s.engine.tool(r.mcpToken, 'ask_worker', { id: w.id, question: 'What did you verify?' }); assert.equal(workerCalls, 1);
    release.resolve();
    const first = await s.engine.tool(r.mcpToken, 'wait_worker', { id: w.id }) as { tokens: number; done: string; next: string; changedFiles: string[] };
    assert.equal(first.tokens, 20); assert.equal(first.done, 'inspected'); assert.equal(first.next, 'verify'); assert.deepEqual(first.changedFiles, ['result.txt']);
    await s.engine.tool(r.mcpToken, 'redirect_worker', { id: w.id, instruction: 'Also check edge cases' });
    const last = await s.engine.tool(r.mcpToken, 'wait_worker', { id: w.id }) as { tokens: number; summary: string };
    assert.equal(last.tokens, 30); assert.equal(last.summary, 'reply 3'); yield { type: 'done' };
  });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'original request', e => events.push(e)), 'ok');
  assert.equal(workerCalls, 3); assert.equal(events.filter(e => e.type === 'worker_message_delivered').length, 2);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE role='worker'").get()!.n, 3);
});

test('provider accounts isolate quota gates, usage and incompatible native resumes', async t => {
  let s: ReturnType<typeof setup>; let runs = 0;
  s = setup(t, async function* (r) {
    runs++;
    if (r.role === 'worker') { assert.equal(r.account, 'second'); yield { type: 'done' }; return; }
    if (runs === 1) { assert.equal(r.sessionId, undefined); yield { type: 'session', id: 'first-session' }; }
    else { assert.equal(r.account, 'second'); assert.equal(r.sessionId, undefined); }
    const w = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'second-model', task: 'inspect', context: '' }) as { id: string };
    await s.engine.tool(r.mcpToken, 'wait_worker', { id: w.id }); yield { type: 'done' };
  });
  s.engine.config.accounts.push({ id: 'second', provider: 'claude', credential_home: '/second' });
  s.engine.config.models.push({ ...s.engine.config.models[0], id: 'second-model', account: 'second' });
  s.engine.setBackupOrchestratorModel(null);
  s.store.quota({ subscription: 'claude', window: 'five_hour', percent: 100, resetsAt: Date.now() + 100000, limited: true, source: 'cli' });
  assert.equal(await s.engine.turn(s.chat.id, 'one', () => {}), 'ok');
  s.engine.config.orchestrator.model = 'second-model';
  assert.equal(await s.engine.turn(s.chat.id, 'two', () => {}), 'ok');
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE account='second'").get()!.n, 3);
});

test('signing in with another account forgets the limits of the last one', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const limit = (subscription: string, window: string) =>
    s.store.quota({ subscription, window, percent: 100, resetsAt: Date.now() + 100000, limited: true, source: 'cli' });
  limit('claude', 'five_hour'); limit('claude', 'unknown'); limit('claude/work', 'five_hour'); limit('codex', 'five_hour');
  s.engine.signedIn('claude');
  assert.deepEqual(s.store.quotas().filter(q => q.limited).map(q => q.subscription).sort(), ['claude/work', 'codex']);
  assert.ok(s.engine.catalog().signedInAt.claude);
  assert.equal(await s.engine.turn(s.chat.id, 'one', () => {}), 'ok');
});

test('Efficient runs up to three independent workers, one without parallelism, and selecting a model disables delegation', async t => {
  for (const [parallelism, cap] of [[{ enabled: true, max_workers: 5 }, 3], [{ enabled: true, max_workers: 2 }, 2], [{ enabled: false, max_workers: 5 }, 1]] as const) {
    const gate = deferred();
    let s: ReturnType<typeof setup>;
    s = setup(t, async function* (r) {
      if (r.role === 'worker') { await gate.promise; yield { type: 'done' }; return; }
      if (r.model === 'haiku') {
        assert.match(r.instructions, /direct execution/);
        assert.ok(!r.toolNames?.includes('start_worker'));
        await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-opus', task: 'inspect', context: '' }), /unavailable/);
      } else {
        assert.match(r.instructions, /Efficient mode/);
        assert.match(r.instructions, /stronger model upfront/);
        assert.match(r.instructions, /keep small requests simple/);
        assert.match(r.instructions, new RegExp(`At most ${cap} workers`));
        const request = { model: 'claude-haiku', task: 'inspect', context: '' };
        const ids: string[] = [];
        try {
          for (let i = 0; i < cap; i++) ids.push((await s.engine.tool(r.mcpToken, 'start_worker', request) as { id: string }).id);
          await assert.rejects(s.engine.tool(r.mcpToken, 'start_worker', request), /worker limit reached/);
        } finally { gate.resolve(); }
        for (const id of ids) await s.engine.tool(r.mcpToken, 'wait_worker', { id });
      }
      yield { type: 'done' };
    }, { max_delegations: 10 }, { parallelism: { ...parallelism, native_subagents: false } });
    assert.equal(await s.engine.turn(s.chat.id, 'inspect', () => {}), 'ok');
    s.engine.setModel(s.chat.id, 'claude-haiku');
    assert.equal(await s.engine.turn(s.chat.id, 'inspect', () => {}), 'ok');
    assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE role='worker'").get()!.n, cap);
  }
});

test('account configuration changes cannot resume an incompatible stored session', async t => {
  let calls = 0;
  const s = setup(t, async function* (r) {
    calls++;
    assert.equal(r.sessionId, calls === 2 ? 'native-session' : undefined);
    yield { type: 'session', id: 'native-session' }; yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'one', () => {}), 'ok');
  assert.equal(await s.engine.turn(s.chat.id, 'two', () => {}), 'ok');
  s.engine.config.accounts.push({ id: 'changed', provider: 'claude', credential_home: '/changed' });
  s.engine.config.models[0].account = 'changed';
  assert.equal(await s.engine.turn(s.chat.id, 'three', () => {}), 'ok');
  assert.equal(s.store.chat(s.chat.id)?.session_key, 'claude/changed');
});

test('unsafe native subagent opt-in fails before a provider call', async t => {
  let runs = 0;
  const s = setup(t, async function* () { runs++; yield { type: 'done' }; }, {}, { parallelism: { enabled: true, max_workers: 2, native_subagents: true } });
  await assert.rejects(s.engine.turn(s.chat.id, 'work', () => {}), /cannot enforce native subagent/); assert.equal(runs, 0);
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

test('orchestrator summary persists before terminal done and separates measured and estimated route usage', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.role === 'worker') { yield { type: 'text', text: 'worker output' }; return; }
    const worker = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'inspect', context: '', reason: 'Small inspection fits this model' }) as { id: string };
    await s.engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
    yield { type: 'usage', usage: { ...emptyUsage(), input: 10, output: 5 } };
  });
  const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'inspect', event => events.push(event)), 'ok');
  const summaries = events.filter(event => event.type === 'orchestrator_summary');
  assert.equal(summaries.length, 1);
  const summary = summaries[0]!.summary as import('../src/types.js').OrchestratorSummary;
  assert.equal(summary.coordinator.tokens, 15);
  assert.equal(summary.coordinator.estimatedTokens, 0);
  assert.equal(summary.usage.measured.input, 10);
  assert.ok(summary.usage.estimated.input > 0);
  assert.equal(summary.workers[0]!.reason, 'Small inspection fits this model');
  assert.equal(summary.workers[0]!.estimatedTokens, summary.workers[0]!.tokens);
  assert.equal(summary.parallel.peakWorkers, 1);
  assert.equal(summary.workerFailures, 0);
  assert.equal(events.at(-1)!.type, 'done');
  assert.equal(events.at(-2)!.type, 'orchestrator_summary');
  const persisted = s.store.db.prepare("SELECT payload FROM events WHERE prompt_id=? AND json_extract(payload,'$.type')='orchestrator_summary'").get(summaries[0]!.promptId as string);
  assert.deepEqual(JSON.parse(persisted!.payload as string), summaries[0]);
});

test('explicit direct turns omit orchestrator summaries', async t => {
  const s = setup(t, async function* () { yield { type: 'text', text: 'direct' }; });
  const chat = s.store.createChat(s.chat.workspace, 'claude-opus');
  const events: Event[] = [];
  await s.engine.turn(chat.id, 'hello', event => events.push(event));
  assert.equal(events.some(event => event.type === 'orchestrator_summary'), false);
});

test('a sandbox whose removal failed is replaced instead of failing every later command', async t => {
  let state: 'none' | 'ready' | 'dirty' = 'none', stops = 0; const events: string[] = [];
  const sandbox: Sandbox = {
    create: async () => { events.push('create'); state = 'ready'; },
    exec: async (_id, command) => {
      if (state !== 'ready') throw new HttpError(409, 'Service 409: {"error":"Sandbox requires cleanup"}');
      events.push(command); const timedOut = command === 'slow'; if (timedOut) state = 'dirty';
      return { stdout: 'partial', stderr: '', exitCode: timedOut ? 137 : 0, timedOut, truncated: false, ...(timedOut ? { sandbox_replaced: true } : {}) };
    },
    stop: async () => { if (++stops === 1) throw new HttpError(500, 'Sandbox cleanup failed'); },
  };
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    const exec = (command: string) => s.engine.tool(r.mcpToken, 'exec', { command }) as Promise<any>;
    assert.equal((await exec('slow')).stdout, 'partial');
    assert.equal((await exec('next')).exitCode, 0); await exec('last');
    assert.deepEqual(events, ['create', 'slow', 'create', 'next', 'last']);
    yield { type: 'done' };
  }, {}, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('a turn runs past the timeout while it is active, and silence stops it with the reason last', async t => {
  let silent = false;
  const sandbox: Sandbox = {
    create: async () => {}, exec: async () => ({ stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
    stop: async () => { if (silent) throw new Error('Sandbox operation already running'); },
  };
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    await s.engine.tool(r.mcpToken, 'exec', { command: 'pwd' });
    for (let i = 0; i < 12; i++) { await new Promise(resolve => setTimeout(resolve, 200)); yield { type: 'text', text: '.' }; }
    if (silent) await new Promise<void>(resolve => r.signal.addEventListener('abort', () => resolve(), { once: true }));
    r.signal.throwIfAborted(); yield { type: 'done' };
  }, { timeout_ms: 1000 }, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'busy', () => {}), 'ok');
  silent = true; const events: Event[] = [];
  assert.equal(await s.engine.turn(s.chat.id, 'stuck', event => events.push(event)), 'timed_out');
  assert.match(String(events.filter(event => event.type === 'error').at(-1)!.message), /1 seconds without any activity.*Settings → Providers → Quotient\./);
  assert.ok(events.some(event => event.type === 'runtime_cleanup_failed'));
  silent = false;
});

test('GitHub reads run freely, GitHub changes ask first unless the chat has full access', async t => {
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    await s.engine.tool(r.mcpToken, 'github', { args: ['pr', 'list'], repo: 'a/b' });
    await s.engine.tool(r.mcpToken, 'github', { args: ['pr', 'comment', '1', '--body=hi'], repo: 'a/b' });
    await assert.rejects(s.engine.tool(r.mcpToken, 'github', { args: ['auth', 'token'] }), /not available/);
    yield { type: 'done' };
  });
  const ran: string[] = [];
  s.engine.github.run = async args => { ran.push(args.args.join(' ')); return { stdout: '', stderr: '', exitCode: 0, timedOut: false }; };
  const asked: any[] = [];
  const turn = () => s.engine.turn(s.chat.id, 'go', event => {
    if (event.type !== 'approval_required') return;
    asked.push(event.detail); setImmediate(() => s.engine.approve(s.chat.id, event.id as string, true));
  });
  for (const [mode, approvals] of [['supervised', 1], ['auto-edits', 1], ['full-access', 0]] as const) {
    s.store.db.prepare('UPDATE chats SET runtime_mode=? WHERE id=?').run(mode, s.chat.id);
    asked.length = ran.length = 0;
    assert.equal(await turn(), 'ok');
    assert.equal(asked.length, approvals, mode);
    assert.deepEqual(ran, ['pr list', 'pr comment 1 --body=hi']);
  }
});

test('a sandbox lost to a spawner restart is recreated and the refused command retried once', async t => {
  const known = new Set<string>(), ran: string[] = []; let creates = 0, keep = true, attempts = 0;
  const sandbox: Sandbox = {
    create: async id => { creates++; if (keep) known.add(id); },
    exec: async (id, command) => {
      attempts++;
      if (!known.has(id)) throw new HttpError(404, 'Service 404: {"error":"Unknown sandbox"}');
      ran.push(command); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false };
    },
    stop: async id => { known.delete(id); },
  };
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    const exec = (command: string) => s.engine.tool(r.mcpToken, 'exec', { command });
    await exec('first');
    known.clear();
    const second = await exec('second') as any, third = await exec('third') as any;
    assert.deepEqual(ran, ['first', 'second', 'third']); assert.equal(creates, 2);
    // Only the first command in the new sandbox says that the old one is gone.
    assert.match(second.sandbox_replaced, /sandbox was replaced/); assert.equal(third.sandbox_replaced, undefined);
    known.clear(); keep = false; attempts = 0;
    await assert.rejects(exec('fourth'), /Unknown sandbox/);
    assert.equal(attempts, 2); assert.equal(creates, 3);
    yield { type: 'done' };
  }, {}, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('the homes of a chat and its workers are kept for as long as they work, without a sandbox too', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const kept: string[][] = [], sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => { throw new Error('unused'); }, keep: async ids => { kept.push(ids); } };
  let s: ReturnType<typeof setup>, worker = '';
  s = setup(t, async function* (r) {
    if (r.role === 'worker') { t.mock.timers.tick(60_000); yield { type: 'session', id: 'w' }; yield { type: 'done' }; return; }
    const started = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'work', context: '' }) as any;
    worker = started.id;
    await s.engine.tool(r.mcpToken, 'wait_worker', { id: worker });
    t.mock.timers.tick(60_000);
    yield { type: 'done' };
  }, {}, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(kept, [[s.chat.id, worker], [s.chat.id]]);
  t.mock.timers.tick(600_000); assert.equal(kept.length, 2);
});

test('a timeout that the sandbox survived keeps it', async t => {
  const events: string[] = [];
  const sandbox: Sandbox = {
    create: async () => { events.push('create'); }, stop: async () => { events.push('stop'); },
    exec: async (_id, command) => { events.push(command); return { stdout: '', stderr: '', exitCode: command === 'slow' ? 137 : 0, timedOut: command === 'slow', truncated: false }; },
  };
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    const exec = (command: string) => s.engine.tool(r.mcpToken, 'exec', { command }) as Promise<any>;
    const slow = await exec('slow');
    assert.equal(slow.timedOut, true); assert.equal(slow.sandbox_replaced, undefined);
    await exec('next');
    s.engine.github.git = async (_args, _workspace, run) => { await run('slow', 1000); return { fetched: true }; };
    assert.deepEqual(await s.engine.tool(r.mcpToken, 'github_git', { action: 'fetch', repo: 'a/b' }), { fetched: true });
    await exec('last');
    assert.deepEqual(events, ['create', 'slow', 'next', 'slow', 'last']);
    yield { type: 'done' };
  }, {}, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('a replaced sandbox is dropped, and the result says what was lost, beside the failure notice', async t => {
  const events: string[] = [];
  const sandbox: Sandbox = {
    create: async () => { events.push('create'); }, stop: async () => { events.push('stop'); },
    exec: async (_id, command) => { events.push(command); return { stdout: 'partial', stderr: '', exitCode: 137, timedOut: true, truncated: false, sandbox_replaced: true }; },
  };
  const lost = 'The sandbox was replaced: /tmp and background processes are gone. The workspace and $HOME are kept, with everything installed there, so do not install it again ($HOME is empty only if it is below /tmp).';
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    const exec = () => s.engine.tool(r.mcpToken, 'exec', { command: 'slow' }) as Promise<any>;
    await exec(); await exec();
    const third = await exec();
    assert.equal(third.sandbox_replaced, lost); assert.match(third.notice, /failure 3 in a row/); assert.equal(third.stdout, 'partial');
    assert.ok(JSON.stringify(third).includes(lost));
    assert.ok(plainResult(third).split('\n')[0]!.includes(lost));
    const shown = claudeEvents({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: plainResult(third) }] } }, new Set(['a']))[0] as any;
    assert.equal(shown.exec.exitCode, 137); assert.match(shown.exec.output, /^partial\n\[Timed out\]$/);
    assert.deepEqual(events, ['create', 'slow', 'stop', 'create', 'slow', 'stop', 'create', 'slow', 'stop']);
    s.engine.github.git = async (_args, _workspace, run) => { await run('slow', 1000); throw new HttpError(400, 'git in the workspace timed out'); };
    await assert.rejects(s.engine.tool(r.mcpToken, 'github_git', { action: 'fetch', repo: 'a/b' }), (error: Error) => error.message === `git in the workspace timed out\n${lost}`);
    yield { type: 'done' };
  }, {}, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'go', () => {}), 'ok');
});

test('package installs ask every time, even with full access, and the next command gets a new sandbox with the same home', async t => {
  const installed: string[] = [], installs: string[][] = [], events: string[] = []; let result: any, pending: string[] | undefined;
  const sandbox: Sandbox = {
    create: async (_id, _path, owner) => { events.push(owner.renew ? 'renew' : 'create'); }, stop: async () => { events.push('stop'); },
    exec: async (_id, command) => { events.push(command); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }; },
    packages: async () => ({ installed, ...(pending ? { pending } : {}) }),
    install: async (_path, packages) => { installs.push(packages); if (result) return result; installed.push(...packages); return { status: 'installed', packages }; },
  };
  let allow = true; const asked: any[] = [];
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    const tool = (name: string, args: object) => s.engine.tool(r.mcpToken, name, args) as Promise<any>;
    const install = (...packages: string[]) => tool('install_packages', { packages, reason: 'build the ROM' });
    await tool('exec', { command: 'one' });
    assert.equal((await install('cmake', 'cmake')).status, 'installed');
    assert.deepEqual(events, ['create', 'one']);
    await tool('exec', { command: 'two' }); await tool('exec', { command: 'three' });
    assert.deepEqual(events, ['create', 'one', 'renew', 'two', 'three']);
    assert.deepEqual(asked.map(detail => [detail.operation, detail.detail.packages, detail.detail.reason]), [['install_packages', ['cmake'], 'build the ROM']]);
    assert.equal((await install('cmake')).status, 'installed'); assert.equal(asked.length, 1);
    result = { status: 'installing' };
    assert.equal((await install('sdcc')).status, 'installing'); assert.equal(asked.length, 2);
    pending = ['sdcc']; result = { status: 'failed', error: 'E: broken' };
    assert.deepEqual(await install('sdcc'), result); assert.equal(asked.length, 2);
    pending = undefined; allow = false; const before = installs.length;
    await assert.rejects(install('jq'), /denied/); assert.equal(installs.length, before);
    await assert.rejects(install('sudo-'));
    yield { type: 'done' };
  }, {}, {}, sandbox);
  assert.equal(await s.engine.turn(s.chat.id, 'go', event => {
    if (event.type !== 'approval_required') return;
    asked.push(event.detail); setImmediate(() => s.engine.approve(s.chat.id, event.id as string, allow));
  }), 'ok');
});

test('network access asks every time, even with full access, is kept per project and applies without a restart', async t => {
  const pushed: any[] = []; let available = false;
  const sandbox: Sandbox = {
    create: async () => {}, stop: async () => {},
    exec: async () => ({ stdout: '', stderr: '403', exitCode: 1, timedOut: false, truncated: false, blocked_domains: ['docs.example.com'] }),
    network: async policy => { if (policy) pushed.push(policy); return { available }; },
  };
  let allow = true; const asked: any[] = [];
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    const tool = (name: string, args: object) => s.engine.tool(r.mcpToken, name, args) as Promise<any>;
    const ask = (args: object) => tool('request_network', { reason: 'fetch dependencies', ...args });
    await assert.rejects(ask({ sources: ['python'] }), /unavailable/);
    available = true;
    await assert.rejects(ask({}), /at least one/);
    for (const bad of [{ sources: ['cobol'] }, { domains: ['*.com'] }, { domains: ['10.0.0.1'] }]) await assert.rejects(ask(bad));
    assert.equal(asked.length, 0);
    assert.equal((await ask({ sources: ['python'], domains: ['*.example.com'] })).status, 'allowed');
    assert.equal((await ask({ domains: ['pypi.org', 'docs.example.com'] })).status, 'allowed');
    assert.equal(asked.length, 1);
    const refused = await tool('exec', { command: 'curl' });
    assert.deepEqual(refused.blocked_domains, ['docs.example.com']);
    assert.match(refused.blocked_hint, /request_network/);
    allow = false;
    await assert.rejects(ask({ domains: ['example.com'] }), /denied/);
    yield { type: 'done' };
  }, {}, {}, sandbox);
  // A configured gateway that does not answer yet: the tool stays offered.
  s.engine.config.gateway = { directory: '/gateway' };
  assert.equal(await s.engine.turn(s.chat.id, 'go', event => {
    if (event.type !== 'approval_required') return;
    asked.push(event.detail); setImmediate(() => s.engine.approve(s.chat.id, event.id as string, allow));
  }), 'ok');
  const view = approvalView('tool', asked[0]);
  assert.equal(view.title, 'Allow network access?');
  for (const text of ['pypi.org', 'files.pythonhosted.org', '*.example.com', 'fetch dependencies', 'Download only', 'until removed in Settings']) assert.ok(view.text.includes(text), text);
  assert.equal(toolTitle('request_network', { sources: ['python'], domains: ['a.example.com'] }), 'Request network access to python, a.example.com');
  const granted = ['pypi.org', 'files.pythonhosted.org', '*.example.com'];
  assert.deepEqual(pushed.at(-1), { global: [], projects: { [s.chat.workspace]: granted } });
  const stored = await s.engine.networkView();
  assert.deepEqual(stored.projects, [{ project: s.chat.workspace, sources: ['python'], domains: ['*.example.com'] }]);
  assert.deepEqual(stored.global, { sources: [], domains: [] }); assert.equal(stored.available, true);
});

test('network access is off by default, edited over HTTP, validated and survives a restart', async t => {
  const pushed: any[] = [];
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => { throw new Error('unused'); }, network: async policy => { if (policy) pushed.push(policy); return { available: true }; } };
  const s = setup(t, async function* () { yield { type: 'done' }; }, {}, {}, sandbox);
  const token = 'x'.repeat(40), server = apiServer(s.engine, token);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = async (body?: unknown, auth = token) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/settings/network`, { method: body ? 'PUT' : 'GET', headers: { Authorization: `Bearer ${auth}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  assert.equal((await call(undefined, 'wrong')).status, 401);
  const empty = (await call()).body;
  assert.deepEqual([empty.available, empty.global, empty.projects], [true, { sources: [], domains: [] }, []]);
  assert.deepEqual(empty.sources.map((source: any) => source.id), ['npm', 'python', 'java', 'rust', 'go', 'ruby', 'php', 'dotnet']);
  const bad = await call({ project: null, sources: [], domains: ['https://example.com/x'] });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /lowercase hostname/);
  assert.equal((await call({ project: '/etc', sources: ['npm'], domains: [] })).status, 400);
  await call({ project: null, sources: ['go'], domains: [] });
  await call({ project: 'scratch', sources: [], domains: ['example.com'] });
  const saved = (await call({ project: s.chat.workspace, sources: ['npm'], domains: [] })).body;
  assert.deepEqual(saved.projects.map((entry: any) => entry.project).sort(), [s.chat.workspace, 'scratch'].sort());
  assert.deepEqual(pushed.at(-1).global, ['proxy.golang.org', 'sum.golang.org']);
  const removed = (await call({ project: 'scratch', sources: [], domains: [] })).body;
  assert.deepEqual(removed.projects.map((entry: any) => entry.project), [s.chat.workspace]);
  const again = new Orchestrator(s.engine.config, s.store, {}, sandbox); again.taskListRequired = false;
  assert.deepEqual((await again.networkView()).global, { sources: ['go'], domains: [] });
});

test('project notes are kept, reread in later chats and corrected over HTTP', async t => {
  const requests: RunRequest[] = [];
  const s = setup(t, async function* (r) {
    requests.push(r);
    if (requests.length === 1) {
      await s.engine.tool(r.mcpToken, 'remember', { text: 'Commit  without asking' });
      await s.engine.tool(r.mcpToken, 'remember', { text: 'Commit without asking' });
      await assert.rejects(s.engine.tool(r.mcpToken, 'remember', { text: null }), /id of the note/);
      await assert.rejects(s.engine.tool(r.mcpToken, 'remember', { text: 'x', id: 'gone' }), /no longer exists/);
    }
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'first', () => {});
  const later = s.store.createChat(s.chat.workspace, s.chat.model);
  await s.engine.turn(later.id, 'second', () => {});
  const [note] = s.engine.memory.notes(s.chat.workspace);
  assert.equal(s.engine.memory.notes(s.chat.workspace).length, 1);
  assert.match(JSON.stringify(requests[0]), /No notes yet/);
  assert.ok(JSON.stringify(requests[1]).includes(`[${note!.id}] Commit without asking`));

  const token = 'x'.repeat(40), server = apiServer(s.engine, token);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = async (body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/settings/memory`, { method: body ? 'PUT' : 'GET', headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const project = s.chat.workspace;
  assert.deepEqual((await call()).body, { projects: [{ project, notes: [note] }] });
  assert.deepEqual((await call({ project, id: note!.id, text: 'Ask before committing' })).body.projects[0].notes, [{ id: note!.id, text: 'Ask before committing' }]);
  assert.equal((await call({ project: '/etc', id: null, text: 'x' })).status, 400);
  assert.equal((await call({ project, id: null, text: 'x'.repeat(401) })).status, 400);
  assert.deepEqual((await call({ project, id: note!.id, text: null })).body, { projects: [] });
});

test('a worktree shares its repository’s notes only when the repository confirms it', async t => {
  const s = setup(t, async function* () { yield { type: 'done' }; });
  const root = s.chat.workspace, main = join(root, 'main'), tree = join(root, 'tree');
  mkdirSync(join(main, '.git/worktrees/tree'), { recursive: true }); mkdirSync(tree);
  writeFileSync(join(tree, '.git'), `gitdir: ${main}/.git/worktrees/tree\n`);
  assert.equal(await memoryKey(tree, s.engine.config), tree);
  writeFileSync(join(main, '.git/worktrees/tree/gitdir'), `${tree}/.git\n`);
  assert.equal(await memoryKey(tree, s.engine.config), main);
});

test('attached images reach models that read them, and others are told they did not', async t => {
  const requests: RunRequest[] = [];
  const s = setup(t, async function* (r) { requests.push(r); yield { type: 'done' }; });
  const image = { mimeType: 'image/png' as const, data: 'aGk=' };
  const turn = (omitted = 0) => s.engine.turn(s.chat.id, 'look', () => {}, undefined, 'general', undefined, undefined, false, undefined, { images: [image], omitted });
  assert.equal(await turn(), 'ok');
  assert.equal(requests[0]!.images, undefined); assert.match(requests[0]!.prompt, /cannot read images/);
  (s.engine as any).providers.claude.capabilities.image = true;
  assert.equal(await turn(1), 'ok');
  assert.deepEqual(requests[1]!.images, [image]); assert.match(requests[1]!.prompt, /included in this message.*1 attached image\(s\) were not delivered/);
  assert.equal(await s.engine.turn(s.chat.id, 'plain', () => {}), 'ok');
  assert.equal(requests[2]!.images, undefined); assert.doesNotMatch(requests[2]!.prompt, /attached image/);
});

test('a message sent during a turn reaches the model before its next tool call, without losing work', async t => {
  const requests: RunRequest[] = [], ran: string[] = [], outcomes: string[] = [];
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    requests.push(r); yield { type: 'session', id: 'native' };
    if (requests.length === 1) {
      await s.engine.tool(r.mcpToken, 'exec', { command: 'first' });
      s.engine.steer(s.chat.id, 'use blue instead', { images: [], omitted: 1 });
      await assert.rejects(s.engine.tool(r.mcpToken, 'exec', { command: 'second' }), /new message/);
      s.engine.cancelContext(r.mcpToken);
      r.signal.throwIfAborted();
    }
    if (requests.length === 2) { await s.engine.tool(r.mcpToken, 'exec', { command: 'third' }); s.engine.steer(s.chat.id, 'and thanks'); }
    yield { type: 'text', text: `answer ${requests.length}` }; yield { type: 'done' };
  });
  const status = await s.engine.turn(s.chat.id, 'make it red', event => { if (event.type === 'text') outcomes.push(String(event.text)); });
  assert.equal(status, 'ok');
  ran.push(...s.calls.filter(call => ['first', 'second', 'third'].includes(call)));
  assert.deepEqual(ran, ['first', 'third']); assert.deepEqual(outcomes, ['answer 2', 'answer 3']);
  assert.deepEqual(requests.map(r => r.sessionId), [undefined, 'native', 'native']);
  assert.match(requests[1]!.prompt, /use blue instead[^]*1 attached image/); assert.doesNotMatch(requests[1]!.prompt, /make it red/);
  assert.match(requests[2]!.prompt, /and thanks/); assert.doesNotMatch(requests[2]!.prompt, /use blue/);
  assert.equal(s.store.transcript(s.chat.id)[0]!.original_text, 'make it red\n\nuse blue instead\n\nand thanks');
  assert.throws(() => s.engine.steer(s.chat.id, 'too late'), /No running turn/);
});

test('a message sent while waiting for a worker is delivered at once and the worker keeps running', async t => {
  const finish = deferred(), waiting = deferred(); let coordinator = 0, id = '', workerStatus = '';
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.role === 'worker') { await finish.promise; r.signal.throwIfAborted(); yield { type: 'text', text: 'worker result' }; yield { type: 'done' }; return; }
    yield { type: 'session', id: 'native' };
    if (++coordinator === 1) {
      id = (await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'inspect', context: '' }) as { id: string }).id;
      const wait = s.engine.tool(r.mcpToken, 'wait_worker', { id, timeout_ms: 30000 }); waiting.resolve();
      await assert.rejects(wait, /new message/); r.signal.throwIfAborted();
    }
    assert.match(r.prompt, /still running[^]*hurry/); finish.resolve();
    workerStatus = (await s.engine.tool(r.mcpToken, 'wait_worker', { id, timeout_ms: 5000 }) as { status: string }).status;
    yield { type: 'done' };
  });
  const turn = s.engine.turn(s.chat.id, 'delegate', () => {});
  await waiting.promise; s.engine.steer(s.chat.id, 'hurry');
  assert.equal(await turn, 'ok'); assert.equal(workerStatus, 'ok');
});

test('short waits and repeated status checks cannot poll a running worker', async t => {
  const release = [deferred(), deferred()]; let started = 0;
  let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.role === 'worker') { await release[started++]!.promise; yield { type: 'text', text: 'ok' }; yield { type: 'done' }; return; }
    const tool = (name: string, args: unknown) => s.engine.tool(r.mcpToken, name, args) as Promise<{ id: string; status: string }>;
    const timed = async (name: string, args: unknown) => { const from = performance.now(); const { status } = await tool(name, args); return { status, ms: performance.now() - from }; };
    const { id } = await tool('start_worker', { model: 'claude-haiku', task: 'work', context: '' });
    s.engine.workerWaitMs = 400;
    assert.ok((await timed('get_worker_status', { id })).ms < 300, 'the first look is immediate');
    s.engine.claudeWaitMs = 0;
    for (const [name, args] of [['get_worker_status', { id }], ['wait_worker', { id, timeout_ms: 100 }]] as const) {
      const wait = await timed(name, args); assert.equal(wait.status, 'running'); assert.ok(wait.ms >= 390, `${name} returned after ${wait.ms} ms`);
    }
    s.engine.workerWaitMs = 30_000; setTimeout(release[0]!.resolve, 50);
    const last = await timed('wait_worker', { id }); assert.equal(last.status, 'ok'); assert.ok(last.ms < 5000);
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'delegate', () => {}), 'ok');
});

test('a Claude orchestrator is woken for a quiet worker, not for a busy one, and sees its full text only at the end', async t => {
  const started = deferred(); let s: ReturnType<typeof setup>;
  s = setup(t, async function* (r) {
    if (r.role === 'worker') {
      for (let i = 0; i < 12; i++) { yield { type: 'text', text: 'x'.repeat(200) }; await new Promise(resolve => setTimeout(resolve, 100)); }
      started.resolve(); await new Promise(resolve => setTimeout(resolve, 1500)); yield { type: 'text', text: 'report' }; yield { type: 'done' }; return;
    }
    s.engine.workerWaitMs = 400;
    const { id } = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'work', context: '' }) as { id: string };
    let busy = true; void started.promise.then(() => { busy = false; });
    const quiet = await s.engine.tool(r.mcpToken, 'wait_worker', { id }) as { status: string; summary: string };
    assert.equal(busy, false, 'woken while the worker was busy'); assert.equal(quiet.status, 'running'); assert.equal(quiet.summary.length, 500);
    s.engine.workerWaitMs = 30_000;
    const last = await s.engine.tool(r.mcpToken, 'wait_worker', { id }) as { status: string; summary: string };
    assert.equal(last.status, 'ok'); assert.equal(last.summary.length, 2406);
    yield { type: 'done' };
  });
  assert.equal(await s.engine.turn(s.chat.id, 'delegate', () => {}), 'ok');
});

test('stale Qoder rates leave the orchestrator instructions unchanged', async t => {
  const seen: string[] = [];
  const s = setup(t, async function* (r) { seen.push(r.instructions); yield { type: 'done' }; });
  const engine = s.engine as any;
  engine.providers.qoder = engine.providers.claude;
  engine.config.models.push({ id: 'qoder-x', provider: 'qoder', model: 'x', relative_cost: 1 });
  engine.qoderRates = new Map([['x', 0.5]]);
  for (const observedAt of [Date.now(), 0]) { engine.qoderRatesObservedAt = observedAt; assert.equal(await s.engine.turn(s.chat.id, 'hi', () => {}), 'ok'); }
  assert.match(seen[0]!, /"credit_multiplier":0.5/); assert.equal(seen[1], seen[0]);
});

test('routing snapshots evaluation costs per chat without changing the evaluation fingerprint', t => {
  const { engine, store, chat } = setup(t, async function* () { yield { type: 'done' }; });
  const fingerprint = () => engine.evaluationRoutingFingerprint('claude-opus', 'claude-haiku', 'orchestrated');
  const originalFingerprint = fingerprint();
  const catalog = (current = chat) => engine['catalogForPrompt']({ chat: current, orchestratorMode: 'efficient' }, 'orchestrator');
  const initialCatalog = catalog();
  assert.equal(initialCatalog.find(model => model.id === 'claude-opus')?.relative_cost_basis, 'configured');
  const explicit = configSchema.parse({
    workspace_roots: [chat.workspace],
    orchestrator: { model: 'explicit' },
    models: [{ id: 'explicit', provider: 'claude', model: 'opus', relative_cost: 5 }],
  }).models[0];
  engine.config.models.push(explicit);
  const comparableFingerprint = fingerprint();
  assert.notEqual(comparableFingerprint, originalFingerprint);
  const sample: EvaluationSample = {
    runId: 'pilot', ts: 1, caseId: 'a', size: 'small', mode: 'standalone',
    model: 'claude-opus', worker: 'claude-haiku', routingFingerprint: comparableFingerprint, status: 'ok', quality: 'passed',
    tokens: 150, measuredTokens: 300, estimatedTokens: 0, fullyMeasured: true, parentTokens: 300, workerTokens: 0,
    delegations: 0, escalations: 0, duration_ms: 20, quotaBefore: [], quotaAfter: [],
  };
  for (const caseId of ['a', 'b', 'c']) {
    store.saveEvaluationSample({ ...sample, caseId }, { parent: 150, worker: 0 });
    store.saveEvaluationSample({ ...sample, model: 'claude-haiku', caseId }, { parent: 50, worker: 0 });
  }
  assert.equal(fingerprint(), comparableFingerprint);
  assert.equal(catalog().find(model => model.id === 'claude-opus')?.relative_cost, 2);
  const later = catalog(store.createChat(chat.workspace, orchestratorSelection));
  const opus = later.find(model => model.id === 'claude-opus');
  assert.equal(opus?.relative_cost, 3);
  assert.equal(opus?.relative_cost_basis, 'measured');
  assert.equal(opus?.relative_cost_cases, 3);
  const overridden = later.find(model => model.id === 'explicit');
  assert.equal(overridden?.relative_cost, 5);
  assert.equal(overridden?.relative_cost_basis, 'configured');

  // Models with a credit rate are copied into the catalog, which must not lose the override.
  const internals = engine as any;
  internals.providers.qoder = internals.providers.claude;
  internals.qoderRates = new Map([['x', 0.5]]);
  internals.qoderRatesObservedAt = Date.now();
  engine.config.models.push(configSchema.parse({
    workspace_roots: [chat.workspace],
    sessions: { qoder_entry: '/opt/qodercli.js' },
    orchestrator: { model: 'qoder-x' },
    models: [{ id: 'qoder-x', provider: 'qoder', model: 'x', relative_cost: 7 }],
  }).models[0]);
  for (const caseId of ['a', 'b', 'c']) store.saveEvaluationSample({ ...sample, model: 'qoder-x', caseId }, { parent: 400, worker: 0 });
  const copied = catalog(store.createChat(chat.workspace, orchestratorSelection)).find(model => model.id === 'qoder-x');
  assert.equal(copied?.credit_multiplier, 0.5);
  assert.equal(copied?.relative_cost, 7);
  assert.equal(copied?.relative_cost_basis, 'configured');
});

test('show_ui persists only validated orchestrator surfaces as replayable text', async t => {
  const events: Event[] = [];
  const json = JSON.stringify({ version: '1.0', createSurface: { surfaceId: 'demo',
    catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
    components: [{ id: 'root', component: 'Text', text: 'Ready' }] } });
  const s = setup(t, async function* (r) {
    const show = (json: string) => s.engine.tool(r.mcpToken, 'show_ui', { json });
    await assert.rejects(show(json.replace('Ready', '<script>')), /plain text/);
    await assert.rejects(show('x'.repeat(16385)));
    await show(json);
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'show', e => events.push(e));
  const rendered = events.filter(e => e.type === 'text' && e.role === 'orchestrator');
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].text, '\n\n```a2ui\n' + json + '\n```\n\n');
  assert.ok(s.store.db.prepare('SELECT 1 FROM events WHERE payload=?').get(JSON.stringify(rendered[0])));
});

const surface = (components: object[], dataModel?: object) => JSON.stringify({ version: '1.0', createSurface: { surfaceId: 'demo',
  catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json', components, ...(dataModel ? { dataModel } : {}) } });
test('show_ui updates a surface from an earlier turn and persists it whole', async t => {
  const events: Event[] = [];
  let turn = 0;
  const s = setup(t, async function* (r) {
    const show = (json: unknown) => s.engine.tool(r.mcpToken, 'show_ui', { json: typeof json === 'string' ? json : JSON.stringify(json) });
    const change = { version: '1.0', updateComponents: { surfaceId: 'demo', components: [{ id: 'state', component: 'Text', text: 'Done' }] } };
    if (!turn++) {
      await assert.rejects(show(change), /No surface demo/);
      await show(surface([{ id: 'root', component: 'Card', child: 'state' }, { id: 'state', component: 'Text', text: 'Working' }]));
    } else {
      await assert.rejects(show({ ...change, updateComponents: { surfaceId: 'demo', components: [{ id: 'state', component: 'Text', text: '<b>' }] } }), /plain text/);
      assert.deepEqual(await show(change), { updated: true });
    }
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'show', () => {});
  await s.engine.turn(s.chat.id, 'update', e => events.push(e));
  const [text] = events.filter(e => e.type === 'text');
  assert.equal(text!.text, '\n\n```a2ui-update\n' + surface([{ id: 'root', component: 'Card', child: 'state' }, { id: 'state', component: 'Text', text: 'Done' }]) + '\n```\n\n');
});

test('the orchestrator must list its tasks before working, and is sent back to open ones', async t => {
  const events: Event[] = [], prompts: string[] = [];
  const s = setup(t, async function* (r) {
    prompts.push(r.prompt);
    const tasks = (...tasks: object[]) => s.engine.tool(r.mcpToken, 'update_tasks', { tasks });
    const exec = () => s.engine.tool(r.mcpToken, 'exec', { command: 'true' });
    yield { type: 'session', id: 'one' };
    if (prompts.length === 1) {
      await assert.rejects(exec(), /update_tasks first/);
      await assert.rejects(s.engine.nativeTool(r.mcpToken, { phase: 'before', id: 'w', name: 'Write', path: 'a' } as never), /update_tasks first/);
      await assert.rejects(tasks({ text: 'Ship', status: 'waiting' }), /Say why/);
      await tasks({ text: 'Build', status: 'in_progress' }, { text: 'Ship', status: 'pending' });
      await exec();
    } else if (prompts.length === 2) await tasks({ text: 'Build', status: 'completed' }, { text: 'Ship', status: 'in_progress' });
    else if (prompts.length === 3) await tasks({ text: 'Build', status: 'completed' }, { text: 'Ship', status: 'waiting', note: 'needs your approval' });
    yield { type: 'done' };
  });
  s.engine.taskListRequired = true;
  assert.equal(await s.engine.turn(s.chat.id, 'work', e => events.push(e)), 'ok');
  assert.equal(prompts.length, 3);
  assert.match(prompts[1]!, /^\[Quotient: automatic check.*Build.*Ship/s);
  assert.doesNotMatch(prompts[2]!, /"Build"/);
  assert.equal(events.filter(e => e.type === 'tasks').length, 3);
  await s.engine.turn(s.chat.id, 'hello', () => {});
  assert.equal(prompts.length, 4);
  assert.match(prompts[3]!, /unfinished.*needs your approval/s);
});

test('work is refused while the task list is out of date', async t => {
  let calls = 0;
  const s = setup(t, async function* (r) {
    const tasks = (status: string) => s.engine.tool(r.mcpToken, 'update_tasks', { tasks: [{ text: 'Build', status }] });
    const exec = () => s.engine.tool(r.mcpToken, 'exec', { command: 'true' });
    yield { type: 'session', id: 'one' };
    if (++calls === 1) {
      await tasks('pending');
      await assert.rejects(exec(), /No task is in_progress/);
      await tasks('in_progress');
      for (let i = 0; i < 10; i++) await exec();
      await assert.rejects(exec(), /out of date/);
      await tasks('in_progress'); await exec();
      s.engine.steer(s.chat.id, 'also this');
    } else {
      await assert.rejects(exec(), /out of date/);
      await tasks('in_progress'); await exec(); await tasks('completed');
    }
    yield { type: 'done' };
  });
  s.engine.taskListRequired = true;
  assert.equal(await s.engine.turn(s.chat.id, 'work', () => {}), 'ok');
  assert.equal(calls, 2);
});

test('an ignored task reminder is not repeated', async t => {
  let calls = 0;
  const s = setup(t, async function* (r) {
    if (!calls++) await s.engine.tool(r.mcpToken, 'update_tasks', { tasks: [{ text: 'Build', status: 'pending' }] });
    yield { type: 'done' };
  });
  s.engine.taskListRequired = true;
  await s.engine.turn(s.chat.id, 'work', () => {});
  assert.equal(calls, 2);
});
