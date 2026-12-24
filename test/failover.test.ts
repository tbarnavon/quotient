import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { unavailableCause } from '../src/failover.js';
import { lines, ProcessFailure } from '../src/process.js';
import { processFailure } from '../src/providers.js';
import { HttpError } from '../src/http.js';
import { apiServer, listen } from '../src/server.js';
import { emptyUsage, orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import type { Sandbox } from '../src/spawner.js';

type Run = (r: RunRequest) => AsyncIterable<ProviderEvent>;
const expired = 'Failed to authenticate: OAuth session expired and could not be refreshed';
const failing = (message: string, extra: object = {}): Run => async function* () { yield { type: 'error', message, ...extra }; };
const answering = (text: string): Run => async function* () { yield { type: 'text', text }; yield { type: 'usage', usage: { ...emptyUsage(), input: 7, output: 3 } }; yield { type: 'done' }; };

/** `main` runs as claude-opus, `backup` as codex; workers are claude-haiku. */
function setup(t: any, scripts: { main: Run; backup?: Run; worker?: Run }, options: { backup?: string | null; budget?: object } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-failover-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], budget: options.budget ?? {}, permissions: { default_mode: 'full-access', approval_timeout_ms: 1000 },
    sessions: { codex_binary: '/usr/bin/codex' },
    models: [
      { id: 'claude-opus', name: 'Opus', provider: 'claude', model: 'opus', relative_cost: 5 },
      { id: 'claude-haiku', name: 'Haiku', provider: 'claude', model: 'haiku', relative_cost: 1 },
      { id: 'gpt', name: 'GPT', provider: 'codex', model: 'gpt', relative_cost: 3 },
    ] });
  const ran: { model: string; role: string; sessionId?: string; prompt: string }[] = [];
  const provider = (main: boolean): Provider => ({
    capabilities: { canOrchestrate: true, nativeFiles: main, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: r => {
      ran.push({ model: r.model, role: r.role, sessionId: r.sessionId, prompt: r.prompt });
      return (r.role === 'worker' ? scripts.worker! : main ? scripts.main : scripts.backup!)(r);
    },
  });
  const commands: string[] = [];
  const sandbox: Sandbox = { create: async () => {}, exec: async (_id, command) => { commands.push(command); return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false }; }, stop: async () => {} };
  const engine = new Orchestrator(config, store, { claude: provider(true), codex: provider(false) }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  if (options.backup !== null) engine.setBackupOrchestratorModel(options.backup ?? 'gpt');
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const chat = store.createChat(dir, orchestratorSelection);
  const events: Event[] = [];
  const turn = (prompt = 'build the thing', signal?: AbortSignal) => engine.turn(chat.id, prompt, e => events.push(e), signal);
  const text = () => events.filter(e => e.type === 'text' && e.role === 'orchestrator').map(e => e.text).join('');
  const errors = () => events.filter(e => e.type === 'error' && e.role !== 'worker').map(e => String(e.message));
  const models = () => ran.filter(r => r.role === 'orchestrator').map(r => r.model);
  return { engine, store, chat, ran, events, commands, turn, text, errors, models, config };
}

const eligible: [string, Run, string][] = [
  ['expired login', failing(expired), 'login expired or rejected'],
  ['rejected login', failing('401 Unauthorized'), 'login expired or rejected'],
  ['quota block', failing('You hit your usage limit', { rateLimited: true }), 'usage limit reached'],
  ['rate limit text', failing('API Error: 429 too many requests', { rateLimited: true }), 'usage limit reached'],
  ['missing CLI', failing('spawn claude ENOENT', { unavailable: 'launch' }), 'its CLI could not start'],
  ['process crash', failing('claude exited 139: segfault', { unavailable: 'crash' }), 'its CLI stopped unexpectedly'],
  ['provider outage', failing('API Error: 529 {"type":"overloaded_error"}'), 'provider outage'],
];
for (const [name, main, reason] of eligible) {
  test(`switches before any output on ${name}`, async t => {
    const s = setup(t, { main, backup: answering('done by backup') });
    assert.equal(await s.turn(), 'ok');
    assert.deepEqual(s.models(), ['opus', 'gpt']);
    assert.match(s.text(), new RegExp(`^\\n\\nOpus is unavailable \\(${reason}\\)\\. GPT took over\\.\\n\\ndone by backup$`));
    assert.deepEqual(s.errors(), []);
    // Nothing had happened yet, so the request goes to the backup as it was.
    assert.match(s.ran[1].prompt, /build the thing$/);
    assert.equal(s.ran[1].sessionId, undefined);
    const run = s.store.orchestratorRuns(s.chat.id)[0];
    assert.equal(run.status, 'ok'); assert.equal(run.coordinator, 'gpt'); assert.equal(run.resetAt, undefined);
  });
}

const ineligible: [string, Run][] = [
  ['an invalid request', failing('API Error: 400 {"type":"invalid_request_error"}')],
  ['an oversized prompt', failing('prompt is too long: 300000 tokens')],
  ['an ordinary task failure', failing('error_max_turns')],
  ['a refused answer', failing('Kimi stopped with refusal')],
  ['a codex retry notice', failing('Reconnecting... 1/5 (stream disconnected)')],
];
for (const [name, main] of ineligible) {
  test(`does not switch on ${name}`, async t => {
    const s = setup(t, { main, backup: answering('no') });
    assert.equal(await s.turn(), 'error');
    assert.deepEqual(s.models(), ['opus']);
  });
}

test('does not switch on cancellation, a denied permission, an exhausted budget or the time limit', async t => {
  const stop = new AbortController();
  const cancelled = setup(t, { main: async function* (r) { stop.abort(new Error('stop')); yield { type: 'error', message: expired }; r.signal.throwIfAborted(); }, backup: answering('no') });
  assert.equal(await cancelled.turn('x', stop.signal), 'cancelled');
  assert.deepEqual(cancelled.models(), ['opus']);
  let denied: ReturnType<typeof setup>;
  denied = setup(t, { main: async function* (r) {
    await assert.rejects(denied.engine.tool(r.mcpToken, 'exec', { command: 'rm x' }), /denied/);
    yield { type: 'error', message: 'error_during_execution' };
  }, backup: answering('no') });
  denied.engine.setMode(denied.chat.id, 'supervised');
  assert.equal(await denied.engine.turn(denied.chat.id, 'x', e => { if (e.type === 'approval_required') denied.engine.approve(denied.chat.id, String(e.id), false); }), 'error');
  assert.deepEqual(denied.models(), ['opus']);
  const budget = setup(t, { main: async function* (r) { yield { type: 'usage', usage: { ...emptyUsage(), input: 20000 } }; r.signal.throwIfAborted(); }, backup: answering('no') }, { budget: { max_tokens: 10000 } });
  assert.equal(await budget.engine.turn(budget.chat.id, 'x', e => { if (e.type === 'approval_required') budget.engine.approve(budget.chat.id, String(e.id), false); }), 'budget_exhausted');
  assert.deepEqual(budget.models(), ['opus']);
  const slow = setup(t, { main: async function* (r) { await new Promise(resolve => r.signal.addEventListener('abort', resolve, { once: true })); yield { type: 'error', message: expired }; }, backup: answering('no') }, { budget: { timeout_ms: 1000 } });
  assert.equal(await slow.turn(), 'timed_out');
  assert.deepEqual(slow.models(), ['opus']);
});

test('a midway failure hands off completed work and keeps the running worker, budget and usage', async t => {
  let s: ReturnType<typeof setup>, id = '', finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  s = setup(t, {
    worker: async function* () { await gate; yield { type: 'text', text: 'worker report' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 11, output: 2 } }; yield { type: 'done' }; },
    main: async function* (r) {
      yield { type: 'session', id: 'main-session' };
      yield { type: 'text', text: 'looked around' };
      yield { type: 'tool', name: 'mcp__quotient__exec', input: { command: 'touch a' }, call: '1' };
      await s.engine.tool(r.mcpToken, 'exec', { command: 'touch a' });
      yield { type: 'tool_result', error: false, call: '1' };
      yield { type: 'tool', name: 'Write', input: { file_path: 'b' }, call: '2' };
      id = (await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'the long part', context: '' }) as { id: string }).id;
      yield { type: 'usage', usage: { ...emptyUsage(), input: 100, output: 20 } };
      yield { type: 'error', message: expired };
    },
    backup: async function* (r) {
      assert.equal(r.sessionId, undefined);
      assert.match(r.prompt, /build the thing/);
      assert.match(r.prompt, /Never replay a command or edit/);
      assert.match(r.prompt, /Inspect the workspace before any write/);
      assert.match(r.prompt, /looked around/);
      assert.match(r.prompt, /touch a.*succeeded/);
      assert.match(r.prompt, /no result recorded; effect uncertain/);
      assert.ok(r.prompt.includes(`Still running; wait for them and do not start them again: [{"id":"${id}"`));
      await assert.rejects(s.engine.tool(r.mcpToken, 'exec', { command: 'pwd' }), /Wait for the current worker/);
      finish();
      const done = await s.engine.tool(r.mcpToken, 'wait_worker', { id }) as { status: string; summary: string };
      assert.equal(done.status, 'ok'); assert.equal(done.summary, 'worker report');
      yield { type: 'text', text: 'finished' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 50, output: 5 } }; yield { type: 'done' };
    },
  });
  assert.equal(await s.turn(), 'ok');
  assert.equal(s.ran.filter(r => r.role === 'worker').length, 1);
  assert.deepEqual(s.commands, ['touch a']);
  const done = s.events.at(-1)!;
  assert.equal(done.tokens, 120 + 13 + 55); assert.equal(done.delegations, 1);
  const usage = s.store.db.prepare("SELECT v.model,v.role,v.status,SUM(c.input_tokens+c.output_tokens) tokens FROM calls c JOIN conversations v ON v.id=c.conversation_id GROUP BY v.model,v.role,v.status ORDER BY v.model").all().map(row => ({ ...row }));
  assert.deepEqual(usage, [
    { model: 'gpt', role: 'orchestrator', status: 'ok', tokens: 55 },
    { model: 'haiku', role: 'worker', status: 'ok', tokens: 13 },
    { model: 'opus', role: 'orchestrator', status: 'error', tokens: 120 },
  ]);
  const summary = s.events.find(e => e.type === 'orchestrator_summary')!.summary as any;
  assert.equal(summary.coordinator.model, 'gpt'); assert.equal(summary.coordinator.tokens, 55);
  assert.equal(summary.replaced.model, 'claude-opus'); assert.equal(summary.replaced.tokens, 120);
});

test('a CLI that drops its tool connection while crashing does not cancel the turn or its worker', async t => {
  let s: ReturnType<typeof setup>, id = '', finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  s = setup(t, {
    worker: async function* () { await gate; yield { type: 'done' }; },
    main: async function* (r) {
      id = (await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'part', context: '' }) as { id: string }).id;
      const waiting = s.engine.tool(r.mcpToken, 'wait_worker', { id }).catch(() => undefined);
      s.engine.cancelContext(r.mcpToken);
      yield { type: 'error', message: 'claude exited 137', unavailable: 'crash' };
      void waiting;
    },
    backup: async function* (r) { finish(); await s.engine.tool(r.mcpToken, 'wait_worker', { id }); yield { type: 'done' }; },
  });
  assert.equal(await s.turn(), 'ok');
  assert.equal(s.ran.filter(r => r.role === 'worker').length, 1);
  assert.equal(s.store.orchestratorRuns(s.chat.id)[0].workers[0].status, 'ok');
});

test('a dropped tool connection still cancels when the CLI stays alive, and at once without a backup', async t => {
  for (const backup of ['gpt', null]) {
    let s: ReturnType<typeof setup>;
    s = setup(t, { main: async function* (r) {
      s.engine.cancelContext(r.mcpToken);
      if (!backup) assert.equal(r.signal.aborted, true);
      if (!r.signal.aborted) await new Promise(resolve => r.signal.addEventListener('abort', resolve, { once: true }));
      r.signal.throwIfAborted(); yield { type: 'done' };
    }, backup: answering('no') }, { backup });
    s.engine.crashGraceMs = 20;
    const alive = setInterval(() => {}, 10);
    try { assert.equal(await s.turn(), 'cancelled'); } finally { clearInterval(alive); }
    assert.deepEqual(s.models(), ['opus']);
  }
});

test('when the backup fails too, both causes are reported once and no raw provider text', async t => {
  const s = setup(t, { main: failing(`${expired} token=sk-main-secret`), backup: failing('401 Unauthorized token=sk-backup-secret') });
  assert.equal(await s.turn(), 'error');
  assert.deepEqual(s.models(), ['opus', 'gpt']);
  assert.equal(s.errors().at(-1), 'Opus is unavailable (login expired or rejected), and the backup GPT failed too (login expired or rejected).');
  assert.doesNotMatch(JSON.stringify([s.events, s.store.history(s.chat.id), s.store.orchestratorRuns(s.chat.id)]), /secret/);
});

test('an ordinary backup failure keeps its own message and names both', async t => {
  const s = setup(t, { main: failing(expired), backup: failing('error_max_turns') });
  assert.equal(await s.turn(), 'error');
  assert.deepEqual(s.errors(), ['error_max_turns', 'Opus is unavailable (login expired or rejected), and the backup GPT failed too (it did not finish the request).']);
});

test('both quota blocked ends as one quota hit with the earliest reset; a taken-over quota block schedules nothing', async t => {
  const soon = Date.now() + 60_000, later = soon + 60_000;
  const s = setup(t, { main: failing('usage limit', { rateLimited: true, resetAt: later }), backup: failing('usage limit', { rateLimited: true, resetAt: soon }) });
  assert.equal(await s.turn(), 'quota_hit');
  assert.equal(s.events.filter(e => e.type === 'error').at(-1)?.resetAt, soon);
  const one = setup(t, { main: failing('usage limit', { rateLimited: true, resetAt: later }), backup: answering('ok') });
  assert.equal(await one.turn(), 'ok');
  assert.equal(one.events.some(e => e.type === 'error'), false);
  assert.equal(one.store.orchestratorRuns(one.chat.id)[0].resetAt, undefined);
  assert.equal(one.store.orchestratorCheckpoint(one.chat.id), undefined);
});

test('the next prompt tries the main model again', async t => {
  let fail = true;
  const s = setup(t, { main: async function* () { if (fail) yield { type: 'error', message: 'API Error: 503' }; else { yield { type: 'session', id: 'main' }; yield { type: 'done' }; } },
    backup: async function* () { yield { type: 'session', id: 'backup' }; yield { type: 'text', text: 'backup answer' }; yield { type: 'done' }; } });
  await s.turn('first');
  fail = false;
  assert.equal(await s.turn('second'), 'ok');
  assert.deepEqual(s.models(), ['opus', 'gpt', 'opus']);
  // The backup's session is not the main model's; the conversation comes from history instead.
  assert.equal(s.ran[2].sessionId, undefined);
  assert.match(s.ran[2].prompt, /backup answer/);
});

test('a known quota reset or a freshly refused login starts directly on the backup', async t => {
  const quota = setup(t, { main: failing('usage limit', { rateLimited: true, resetAt: Date.now() + 60_000 }), backup: answering('ok') });
  await quota.turn('first'); await quota.turn('second');
  assert.deepEqual(quota.models(), ['opus', 'gpt', 'gpt']);
  assert.match(quota.text(), /ok.*Opus is unavailable \(usage limit reached\)\. GPT took over\.\n\nok$/s);
  assert.equal(quota.store.orchestratorRuns(quota.chat.id)[1].coordinator, 'gpt');
  const login = setup(t, { main: failing(expired), backup: answering('ok') });
  await login.turn('first'); await login.turn('second');
  assert.deepEqual(login.models(), ['opus', 'gpt', 'gpt']);
  login.engine.invalidateNativeModelDiscovery('claude');
  await login.turn('third');
  assert.deepEqual(login.models().slice(3), ['opus', 'gpt']);
  login.engine.loginRetryMs = 0;
  await login.turn('fourth');
  assert.deepEqual(login.models().slice(5), ['opus', 'gpt']);
});

test('None and a picked model never switch', async t => {
  const none = setup(t, { main: failing(expired), backup: answering('no') }, { backup: null });
  assert.equal(await none.turn(), 'error');
  assert.deepEqual(none.models(), ['opus']);
  assert.deepEqual(none.errors(), [expired]);
  const picked = setup(t, { main: failing(expired), backup: answering('no') });
  picked.engine.setModel(picked.chat.id, 'claude-opus');
  assert.equal(await picked.turn(), 'error');
  assert.deepEqual(picked.models(), ['opus']);
});

test('the setting defaults to None, rejects the main model, warns of a shared account and is served over the API', async t => {
  const s = setup(t, { main: answering('x') }, { backup: null });
  assert.equal(s.engine.backupOrchestratorModel, null);
  assert.equal(s.engine.catalog().backupOrchestratorModel, null);
  assert.throws(() => s.engine.setBackupOrchestratorModel('claude-opus'), /must differ/);
  assert.throws(() => s.engine.setBackupOrchestratorModel('nope'), /Unknown model/);
  s.engine.setBackupOrchestratorModel('claude-haiku');
  assert.equal(s.engine.backupSharesAccount, true);
  assert.throws(() => s.engine.setOrchestratorModel('claude-haiku'), /is the backup/);
  const server = apiServer(s.engine, 'token'); await listen(server, 0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const patch = async (body: object) => await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/settings/orchestrator`, { method: 'PATCH', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual(await (await patch({ backup: 'gpt' })).json(), { model: 'claude-opus', backup: 'gpt', backupSharesAccount: false });
  assert.deepEqual(await (await patch({ backup: null })).json(), { model: 'claude-opus', backup: null, backupSharesAccount: false });
  // An older client sends only the model.
  assert.equal((await patch({ model: 'claude-haiku' })).status, 200);
  assert.equal((await patch({})).status, 400);
});

test('configuration may name a backup, and works without the field', () => {
  const base = { workspace_roots: ['/tmp'], models: [{ id: 'a', provider: 'claude', model: 'opus', relative_cost: 1 }, { id: 'b', provider: 'claude', model: 'haiku', relative_cost: 1 }] };
  assert.equal(configSchema.parse({ ...base, orchestrator: { model: 'a' } }).orchestrator.backup_model, undefined);
  assert.equal(configSchema.parse({ ...base, orchestrator: { model: 'a', backup_model: 'b' } }).orchestrator.backup_model, 'b');
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { model: 'a', backup_model: 'a' } }), /must differ/);
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { model: 'a', backup_model: 'c' } }), /must exist/);
});

test('process failures are told apart from errors a CLI reports', async () => {
  const run = async (command: string, args: string[]) => { for await (const _ of lines(command, args, { signal: new AbortController().signal })); };
  await assert.rejects(run('quotient-no-such-cli', []), e => e instanceof ProcessFailure && e.kind === 'launch');
  await assert.rejects(run(process.execPath, ['-e', 'process.exit(3)']), e => e instanceof ProcessFailure && e.kind === 'crash');
  assert.deepEqual(processFailure(new Error('missing executable'), false), { unavailable: 'launch' });
  assert.deepEqual(processFailure(new HttpError(403, 'Workspace identity changed'), false), {});
  assert.deepEqual(processFailure(new Error('invalid JSON'), true), {});
  assert.equal(unavailableCause({ type: 'error', message: 'codex exited 1: 401 Unauthorized', unavailable: 'crash' }), 'login');
});
