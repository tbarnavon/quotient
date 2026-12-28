import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { instructionNote, planInstructions } from '../src/instruction-notes.js';
import { KimiProvider } from '../src/kimi.js';
import { Orchestrator } from '../src/orchestrator.js';
import { summaryProblem } from '../src/orchestrator/idle-compaction.js';
import { claudeArgs, claudeEvents, codexArgs, CliProvider } from '../src/providers.js';
import { qoderArgs } from '../src/qoder.js';
import { claudeRunEnv, type SessionRuntime } from '../src/sessions.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { emptyUsage, orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest, type Usage } from '../src/types.js';

function dir(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'quotient-tokens-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const request: RunRequest = { model: 'opus', prompt: 'keep it', instructions: 'be safe', cwd: '/projects', sessionId: 'c1102cda-408a-45ba-a980-dfed165c6c05', isolatedHome: '/sessions/200001', mcpUrl: 'http://localhost/tools', mcpToken: 'cap', role: 'orchestrator', signal: new AbortController().signal };
const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

test('each CLI gets the snapshot, effort and compaction settings it supports', () => {
  const args = claudeArgs(request);
  assert.equal(flag(args, '--system-prompt-snapshot'), 'on');
  assert.equal(flag(claudeArgs({ ...request, freshPrompt: true }), '--system-prompt-snapshot'), 'off');
  assert.ok(args.includes('--disable-slash-commands')); assert.ok(!args.includes('--fork-session')); assert.ok(!args.includes('--effort'));
  assert.equal(flag(claudeArgs({ ...request, effort: 'low' }), '--effort'), 'low');
  assert.equal(flag(claudeArgs({ ...request, model: 'haiku', effort: 'low' }), '--effort'), 'low');
  for (const model of ['claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-opus-4-20250514']) assert.ok(!claudeArgs({ ...request, model, effort: 'high' }).includes('--effort'), model);

  const compact = claudeArgs({ ...request, compact: true });
  assert.ok(compact.includes('--fork-session')); assert.ok(!compact.includes('--disable-slash-commands')); assert.ok(!compact.includes('--allowedTools'));
  for (const name of ['--tools', '--disallowedTools', '--mcp-config', '--append-system-prompt', '--model']) assert.equal(flag(compact, name), flag(args, name), name);
  const hooks = JSON.parse(flag(compact, '--settings')!).hooks;
  assert.deepEqual(Object.keys(hooks), ['PreToolUse']);
  assert.equal(hooks.PreToolUse[0].matcher, ''); assert.match(hooks.PreToolUse[0].hooks[0].command, /exit 2$/);

  const codex = codexArgs({ ...request, effort: 'high', autoCompactTokens: 200_000 });
  assert.ok(codex.includes('model_reasoning_effort="high"')); assert.ok(codex.includes('model_auto_compact_token_limit=200000'));
  assert.ok(!codexArgs({ ...request, autoCompactTokens: 0 }).some(arg => /auto_compact|reasoning_effort/.test(arg)));
  assert.equal(flag(qoderArgs({ ...request, effort: 'medium' }), '--reasoning-effort'), 'medium');
  assert.ok(!qoderArgs(request).includes('--reasoning-effort'));

  assert.deepEqual(claudeRunEnv(request, 200_000), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '233000' });
  assert.deepEqual(claudeRunEnv(request, 0), {});
  assert.deepEqual(claudeRunEnv({ role: 'worker', cacheTtl: '5m' }, 0), { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' });
  assert.deepEqual(claudeRunEnv({ role: 'orchestrator', cacheTtl: '5m' }, 0), {});
});

test('compaction settings default on and refuse a window the CLIs cannot use', () => {
  const base = { workspace_roots: ['/projects'] };
  assert.deepEqual(configSchema.parse(base).compaction, { auto_tokens: 200_000, idle: true, idle_minutes: 50, idle_tokens: 150_000 });
  assert.equal(configSchema.parse({ ...base, compaction: { auto_tokens: 0 } }).compaction.auto_tokens, 0);
  assert.throws(() => configSchema.parse({ ...base, compaction: { auto_tokens: 5000 } }));
});

test('a compaction run sends /compact and reports the boundary, the summary and the session totals', async t => {
  const cwd = dir(t), entry = join(cwd, 'claude.mjs');
  writeFileSync(entry, `
    import { readFileSync } from 'node:fs';
    const say = value => console.log(JSON.stringify(value));
    say({ type: 'system', subtype: 'init', session_id: 'fork' });
    say({ type: 'system', subtype: 'compact_boundary' });
    say({ type: 'user', isSynthetic: true, message: { role: 'user', content: 'SUMMARY of ' + readFileSync(0, 'utf8') } });
    say({ type: 'user', isReplay: true, message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' } });
    say({ type: 'result', is_error: false, usage: {}, modelUsage: { 'claude-opus': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 }, 'claude-haiku': { inputTokens: 10 } } });
  `);
  const runtime: SessionRuntime = { prepare: async (r, _command, args) => ({ command: process.execPath, args: [entry, ...args({ ...r, isolatedHome: cwd })], env: {}, home: cwd }) };
  const events: ProviderEvent[] = [];
  for await (const event of new CliProvider('claude', 'claude', runtime).run({ ...request, cwd, compact: true, signal: AbortSignal.timeout(5000) })) events.push(event);
  assert.deepEqual(events.map(event => event.type).filter(type => type !== 'usage'), ['session', 'compacted', 'summary', 'done']);
  assert.deepEqual(events.find(event => event.type === 'summary'), { type: 'summary', text: 'SUMMARY of /compact keep it' });
  assert.deepEqual(events.at(-1), { type: 'done', totals: { input: 11, output: 2, cacheRead: 3, cacheWrite: 4, estimated: false } });
  // A summary as plain text must not break an ordinary call that compacts on the way.
  assert.deepEqual(claudeEvents({ type: 'user', message: { content: 'plain' } }), []);
});

test('Kimi gets an effort only when the model lists it', async t => {
  const cwd = dir(t), entry = join(cwd, 'kimi.mjs');
  writeFileSync(entry, `
    import { createInterface } from 'node:readline';
    const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    const set = [];
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'session/set_config_option') set.push(params.configId + '=' + params.value);
      if (method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: set.join(',') } } } });
        send({ id, result: { stopReason: 'end_turn' } });
      } else send({ id, result: id === 1 ? { protocolVersion: 1 } : id === 2 ? { sessionId: 's' }
        : id === 3 ? { configOptions: [{ id: 'thinking', options: [{ value: 'off' }, { value: 'low' }] }] } : {} });
    }
  `);
  const runtime: SessionRuntime = { prepare: async (r, script, args) => ({ command: process.execPath, args: [script, ...args(r)], env: {}, home: cwd, cwd, model: 'kimi-code/k' }) };
  const provider = new KimiProvider(entry, runtime, () => cwd);
  for (const [effort, sent] of [['low', 'model=kimi-code/k,thinking=low'], ['high', 'model=kimi-code/k']] as const) {
    let text = '';
    for await (const event of provider.run({ ...request, sessionId: undefined, cwd, effort, signal: AbortSignal.timeout(5000) })) if (event.type === 'text') text += event.text;
    assert.equal(text, sent);
  }
});

const rules = Array.from({ length: 20 }, (_, i) => `Rule number ${i} stays exactly as it was written.`).join(' ');

test('only the changed parts of the instructions are sent, and a large change rebuilds the prompt', () => {
  const before = `${rules}\nMaximum delegations: 3.\nOld advice to drop.`;
  const note = instructionNote(before, `${rules}\nMaximum delegations: 5.`)!;
  assert.match(note, /New or changed:\n- Maximum delegations: 5\./);
  assert.match(note, /Removed[^\n]*:\n- Maximum delegations: 3\.\n- Old advice to drop\./);
  assert.ok(!note.includes('Rule number'));
  assert.equal(instructionNote(before, 'Something else entirely, with nothing kept.'), undefined);
  assert.equal(planInstructions(undefined, false, before).fresh, false);
  assert.equal(planInstructions(undefined, true, before).fresh, true);
});

type Compaction = 'ok' | 'no boundary' | 'bad summary' | 'error' | 'hang' | 'cold';
const summary = `Summary: the user asked to refactor the parser module. ${'The parser was split into a reader and a printer, and its tests pass. '.repeat(8)}`;
const totals = (cacheRead: number): Usage => ({ ...emptyUsage(), input: 100, output: 100, cacheRead });

function setup(t: TestContext, compaction: () => Compaction = () => 'ok') {
  const root = dir(t), project = join(root, 'project'); mkdirSync(project);
  const state = join(root, 'state');
  const config = configSchema.parse({ workspace_roots: [project], permissions: { default_mode: 'full-access' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  const calls: RunRequest[] = [], refused: string[] = [];
  const s = { root, project, config, calls, refused, version: '2.1.354', during: undefined as (() => Promise<void>) | undefined,
    store: new Store(state), engine: undefined as unknown as Orchestrator, chat: '' };
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }), version: async () => s.version,
    async *run(r) {
      calls.push(r);
      if (!r.compact) {
        yield { type: 'session', id: r.sessionId ?? (r.role === 'worker' ? 'worker-session' : 'main-session') };
        yield { type: 'text', text: 'done' };
        yield { type: 'usage', scope: 'request', usage: { ...emptyUsage(), cacheRead: 170_000, input: 1000 } };
        yield { type: 'done', totals: totals(500_000) };
        return;
      }
      const kind = compaction();
      for (const attempt of [() => s.engine.tool(r.mcpToken, 'exec', { command: 'ls' }), () => s.engine.nativeTool(r.mcpToken, {})]) await attempt().catch(error => { refused.push(String(error)); });
      yield { type: 'session', id: 'forked-session' };
      await s.during?.();
      if (kind === 'hang') await new Promise((_, reject) => { const wait = setTimeout(reject, 10_000, new Error('not cancelled')); r.signal.addEventListener('abort', () => { clearTimeout(wait); reject(r.signal.reason); }); });
      if (kind === 'error') { yield { type: 'error', message: 'compaction broke' }; return; }
      if (kind !== 'no boundary') yield { type: 'compacted' };
      yield { type: 'summary', text: kind === 'bad summary' ? 'Here is a recipe for pancakes with plenty of syrup. '.repeat(20) : summary };
      yield { type: 'done', totals: totals(500_000 + (kind === 'cold' ? 1000 : 168_000)) };
    },
  };
  const open = () => {
    s.engine = new Orchestrator(config, s.store, { claude: provider }, sandbox, 'http://localhost/tools');
    s.engine.taskListRequired = false;
  };
  open();
  s.chat = s.store.createChat(project, orchestratorSelection).id;
  t.after(async () => { await s.engine.close(); s.store.close(); });
  return Object.assign(s, {
    turn: (text = 'please refactor the parser module', events: Event[] = []) => s.engine.turn(s.chat, text, event => events.push(event)),
    compact: () => s.engine.idleCompaction.run(s.chat),
    session: () => s.store.chat(s.chat)!.session_id,
    record: () => s.store.idleRecord(s.chat)!,
    async restart() { await s.engine.close(); s.store.close(); s.store = new Store(state); open(); },
  });
}

test('changed instructions reach a resumed session once, also after a restart, and compaction resets the baseline', async t => {
  const s = setup(t);
  // Its question before each message has its own tests.
  s.config.token_features.task_compaction = false;
  const events: Event[] = [];
  await s.turn();
  assert.equal(s.calls[0]!.freshPrompt, undefined);
  s.config.budget.max_delegations = 7;
  await s.restart();
  await s.turn('go on', events);
  const changed = s.calls[1]!;
  assert.equal(changed.freshPrompt, undefined);
  assert.match(changed.prompt, /your instructions changed[\s\S]*Maximum delegations for this prompt: 7\./);
  await s.turn('and on');
  assert.doesNotMatch(s.calls[2]!.prompt, /instructions changed/);
  assert.ok(!events.some(event => event.type === 'cache_notice' && /instructions/.test(String(event.text))));
  assert.equal(s.store.sessionInstructions('main-session')!.told, s.calls[2]!.instructions);
  // The compacted session starts from the instructions the compacting run passed.
  await s.compact();
  assert.deepEqual(s.store.sessionInstructions('forked-session'), { held: s.calls[2]!.instructions, told: s.calls[2]!.instructions, fresh: false });
});

test('an unknown baseline or a large change rebuilds the prompt once and then keeps it', async t => {
  const s = setup(t);
  // Its question before each message has its own tests.
  s.config.token_features.task_compaction = false;
  await s.turn();
  s.store.db.exec('DELETE FROM session_instructions');
  await s.turn('go on');
  assert.equal(s.calls[1]!.freshPrompt, true); assert.doesNotMatch(s.calls[1]!.prompt, /instructions changed/);
  // The CLI may still hold an older recorded prompt, so the same text keeps being passed without the snapshot.
  s.config.budget.max_delegations = 7;
  await s.turn('and on');
  assert.equal(s.calls[2]!.freshPrompt, true); assert.equal(s.calls[2]!.instructions, s.calls[1]!.instructions);
  assert.match(s.calls[2]!.prompt, /Maximum delegations for this prompt: 7\./);
  s.store.saveSessionInstructions('main-session', { held: 'x', told: 'x', fresh: false });
  await s.turn('last');
  assert.equal(s.calls[3]!.freshPrompt, true); assert.match(s.calls[3]!.instructions, /for this prompt: 7\./);
});

test('a short worker gets the five-minute cache, also for its follow-ups, and others do not', async t => {
  const s = setup(t);
  const run = s.engine as any;
  const provider = run.providers.claude as Provider, plain = provider.run.bind(provider);
  provider.run = async function* (r) {
    if (r.role === 'orchestrator') {
      const { id } = await s.engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: 'x', context: '', short: true }) as { id: string };
      await s.engine.tool(r.mcpToken, 'wait_worker', { id });
      await s.engine.tool(r.mcpToken, 'ask_worker', { id, question: 'sure?' });
      await s.engine.tool(r.mcpToken, 'wait_worker', { id });
    }
    yield* plain(r);
  };
  await s.turn();
  const workers = s.calls.filter(call => call.role === 'worker');
  assert.equal(workers.length, 2);
  assert.ok(workers.every(call => call.cacheTtl === '5m'));
  assert.equal(workers[1]!.sessionId, 'worker-session'); assert.equal(workers[1]!.freshPrompt, undefined);
  assert.equal(s.calls.find(call => call.role === 'orchestrator')!.cacheTtl, undefined);
});

test('an idle chat moves to the compacted fork, with tools refused, usage recorded and a note next time', async t => {
  const s = setup(t);
  await s.turn();
  s.store.event(s.record().promptId, { type: 'tasks', tasks: [{ text: 'write the printer tests', status: 'pending' }] });
  await s.compact();
  assert.equal(s.session(), 'forked-session');
  const [first, compaction] = s.calls;
  assert.equal(compaction!.compact, true); assert.equal(compaction!.sessionId, 'main-session');
  for (const key of ['model', 'account', 'instructions', 'identity'] as const) assert.equal(compaction![key], first![key], key);
  assert.deepEqual(compaction!.toolNames, first!.toolNames);
  // The fork keeps the tools its session was started with, so the next message reads the same cache.
  assert.ok(s.store.withheldTools('main-session').length > 0);
  assert.deepEqual(s.store.withheldTools('forked-session'), s.store.withheldTools('main-session'));
  assert.equal(s.refused.length, 2); assert.ok(s.refused.every(message => /Expired/.test(message)));
  const row = s.store.db.prepare("SELECT v.status,v.session_id,c.cache_read_tokens,c.estimated FROM conversations v JOIN calls c ON c.conversation_id=v.id WHERE v.role='compaction'").get()!;
  assert.deepEqual({ ...row }, { status: 'ok', session_id: 'forked-session', cache_read_tokens: 168_000, estimated: 0 });
  assert.equal(s.store.lastCoordinator(s.chat, 'forked-session')?.provider, 'claude');
  // Not again before another turn.
  await s.compact();
  assert.equal(s.calls.length, 2);
  await s.turn('go on');
  assert.equal(s.calls[2]!.sessionId, 'forked-session');
  assert.match(s.calls[2]!.prompt, /compacted while idle[\s\S]*write the printer tests[\s\S]*refactor the parser module/);
  assert.doesNotMatch(s.calls[2]!.prompt, /instructions changed/);
  await s.turn('more');
  assert.doesNotMatch(s.calls[3]!.prompt, /compacted while idle/);
});

test('a compaction without a boundary, a usable summary or a clean end leaves the original session', async t => {
  for (const [kind, reason] of [['no boundary', /did not compact/], ['bad summary', /mentions nothing/], ['error', /compaction broke/], ['hang', /timed out/]] as const) {
    const s = setup(t, () => kind);
    s.engine.idleCompaction.timeoutMs = 200;
    await s.turn();
    const alive = setTimeout(() => {}, 5000);
    await s.compact();
    clearTimeout(alive);
    assert.equal(s.session(), 'main-session', kind);
    assert.equal(s.record().state, 'done'); assert.match(s.record().reason!, reason);
    // Only a CLI that did not compact would fail every time.
    assert.equal(s.store.idleCompactionDisabled(), kind === 'no boundary' ? '2.1.354' : undefined, kind);
  }
});

test('a new message cancels a compaction at once and uses the original session', async t => {
  const s = setup(t, () => 'hang');
  await s.turn();
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  s.during = async () => { started(); };
  const compaction = s.compact();
  await running;
  await s.turn('go on');
  await compaction;
  assert.ok(s.calls[1]!.signal.aborted);
  assert.equal(s.calls[2]!.sessionId, 'main-session'); assert.equal(s.session(), 'main-session');
  assert.equal(s.record().state, 'waiting');
});

test('a chat that changed while its compaction ran is not moved', async t => {
  const s = setup(t);
  await s.turn();
  // As if a turn had begun and finished without this compaction hearing of it.
  s.during = async () => { s.store.prompt(s.chat, 'another', 'general'); };
  await s.compact();
  assert.equal(s.session(), 'main-session'); assert.match(s.record().reason!, /moved on/);
  await s.turn();
  s.during = async () => { s.store.session(s.chat, 'elsewhere', 'claude/default'); };
  await s.compact();
  assert.equal(s.session(), 'elsewhere');
});

test('small, limited or switched-off chats are not compacted', async t => {
  const small = setup(t);
  small.config.compaction.idle_tokens = 200_000;
  await small.turn(); await small.compact();
  assert.match(small.record().reason!, /small/);
  const limited = setup(t);
  await limited.turn();
  limited.store.quota({ subscription: 'claude', window: 'seven_day', percent: 91, resetsAt: Date.now() + 3_600_000, limited: false, source: 'cli' });
  await limited.compact();
  assert.match(limited.record().reason!, /limit/);
  const off = setup(t);
  off.config.compaction.idle = false;
  await off.turn(); await off.compact();
  assert.equal(off.calls.length, 1);
});

test('a run that missed the cache turns idle compaction off until the CLI version changes', async t => {
  const s = setup(t, () => 'cold');
  await s.turn(); await s.compact();
  assert.equal(s.session(), 'forked-session');
  assert.equal(s.store.idleCompactionDisabled(), '2.1.354');
  await s.restart();
  await s.turn('refactor the parser again'); await s.compact();
  assert.match(s.record().reason!, /turned off for Claude Code 2\.1\.354/);
  s.version = '2.1.400';
  await s.turn('refactor the parser again'); await s.compact();
  assert.equal(s.calls.filter(call => call.compact).length, 2);
});

test('a waiting compaction is timed again after a restart, and skipped once the cache has expired', async t => {
  const s = setup(t);
  await s.turn();
  s.store.saveIdleRecord(s.chat, { ...s.record(), endedAt: Date.now() - 50 * 60_000 });
  await s.restart();
  for (let i = 0; i < 200 && s.record().state !== 'done'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(s.session(), 'forked-session');
  await s.turn('go on');
  s.store.saveIdleRecord(s.chat, { ...s.record(), endedAt: Date.now() - 2 * 3_600_000 });
  await s.compact();
  assert.match(s.record().reason!, /expired/);
});

const compactionRows = (s: ReturnType<typeof setup>) => s.store.db.prepare("SELECT v.status,v.session_id,c.cache_read_tokens,c.estimated FROM conversations v JOIN calls c ON c.conversation_id=v.id WHERE v.role='compaction' ORDER BY v.rowid").all().map(row => ({ ...row }));
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('a requested compaction ignores the idle settings, the savings and the cache, and records its usage', async t => {
  const s = setup(t, () => 'cold');
  Object.assign(s.config.compaction, { idle: false, idle_tokens: 200_000 });
  await s.turn();
  s.store.saveIdleRecord(s.chat, { ...s.record(), endedAt: Date.now() - 2 * 3_600_000 });
  s.store.disableIdleCompaction(s.version);
  s.store.quota({ subscription: 'claude', window: 'seven_day', percent: 91, resetsAt: Date.now() + 3_600_000, limited: false, source: 'cli' });
  assert.equal(await s.engine.idleCompaction.compact(s.chat), undefined);
  assert.equal(s.session(), 'forked-session');
  assert.equal(s.calls[1]!.compact, true); assert.equal(s.calls[1]!.sessionId, 'main-session');
  assert.deepEqual(compactionRows(s), [{ status: 'ok', session_id: 'forked-session', cache_read_tokens: 1000, estimated: 0 }]);
  assert.equal(s.store.transcript(s.chat).length, 1);
  assert.match(await s.engine.idleCompaction.compact(s.chat) ?? '', /nothing was added since the last compaction/);
  assert.equal(s.calls.length, 2);
  await s.turn('go on');
  assert.equal(s.calls[2]!.sessionId, 'forked-session');
  assert.match(s.calls[2]!.prompt, /compacted at the user’s request[\s\S]*refactor the parser module/);
});

test('a requested compaction that fails keeps the original session and leaves idle compaction on', async t => {
  for (const [kind, reason] of [['no boundary', /did not compact/], ['bad summary', /mentions nothing/], ['error', /compaction broke/], ['hang', /timed out/]] as const) {
    const s = setup(t, () => kind);
    s.engine.idleCompaction.timeoutMs = 200;
    await s.turn();
    const alive = setTimeout(() => {}, 5000);
    const result = await s.engine.idleCompaction.compact(s.chat);
    clearTimeout(alive);
    assert.match(result!, reason); assert.match(result!, /^Compaction failed: .*[^.]\. The conversation is unchanged\.$/);
    assert.equal(s.session(), 'main-session', kind);
    assert.equal(s.store.idleCompactionDisabled(), undefined, kind);
  }
});

test('an empty, busy, limited or unsupported chat is refused without a call', async t => {
  const s = setup(t);
  const compact = () => s.engine.idleCompaction.compact(s.chat);
  assert.match((await compact())!, /no conversation/);
  let during: string | undefined;
  const turn = s.turn();
  during = await compact();
  await turn;
  assert.match(during!, /Wait for the current turn/);
  s.store.quota({ subscription: 'claude', window: 'seven_day', percent: 100, resetsAt: Date.now() + 3_600_000, limited: true, source: 'cli' });
  assert.match((await compact())!, /at its limit/);
  s.store.session(s.chat, 'codex-thread', 'codex/default');
  assert.match((await compact())!, /Send a message and let it finish/);
  assert.equal(s.calls.length, 1); assert.equal(s.session(), 'codex-thread');
});

test('stop or a new message ends a requested compaction and keeps the original session', async t => {
  const s = setup(t, () => 'hang');
  await s.turn();
  let started!: () => void;
  const running = () => new Promise<void>(resolve => { started = resolve; });
  s.during = async () => { started(); };
  let begun = running();
  const stopped = s.engine.idleCompaction.compact(s.chat);
  await begun;
  assert.match((await s.engine.idleCompaction.compact(s.chat))!, /already being compacted/);
  s.engine.stop(s.chat);
  assert.match((await stopped)!, /it was stopped/);
  assert.throws(() => s.engine.stop(s.chat), /No active turn/);
  begun = running();
  const interrupted = s.engine.idleCompaction.compact(s.chat);
  await begun;
  await s.turn('go on');
  assert.match((await interrupted)!, /a new message arrived/);
  assert.equal(s.calls.at(-1)!.sessionId, 'main-session'); assert.equal(s.session(), 'main-session');
});

test('a request takes over a running idle compaction', async t => {
  let kind: Compaction = 'hang';
  const s = setup(t, () => kind);
  await s.turn();
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  s.during = async () => { started(); };
  const idle = s.compact();
  await running;
  s.during = undefined; kind = 'ok';
  assert.equal(await s.engine.idleCompaction.compact(s.chat), undefined);
  await idle;
  assert.ok(s.calls[1]!.signal.aborted);
  assert.equal(s.session(), 'forked-session');
});

test('a request after a turn that did not finish compacts without counting that turn again', async t => {
  const s = setup(t);
  await s.turn();
  await tick();
  // As a failed turn leaves it: a later message, and the record of the turn before.
  s.store.prompt(s.chat, 'another', 'general');
  assert.equal(await s.engine.idleCompaction.compact(s.chat), undefined);
  assert.equal(s.session(), 'forked-session');
  assert.equal(compactionRows(s)[0]!.estimated, 1);
  assert.match(s.store.idleRecord(s.chat)!.note!, /last request was: another/);
});

test('a summary must be a real one about this chat', () => {
  const asked = ['please refactor the parser module'];
  assert.equal(summaryProblem(summary, asked, []), undefined);
  assert.equal(summaryProblem(`Summary: edited reader.ts. ${'x '.repeat(300)}`, asked, ['reader.ts']), undefined);
  assert.equal(summaryProblem(undefined, asked, []), 'no summary');
  assert.equal(summaryProblem('refactor parser', asked, []), 'the summary is too short');
  assert.equal(summaryProblem(`I'm sorry, I can't summarise the parser module refactor. ${'x '.repeat(300)}`, asked, []), 'the summary is a refusal');
});
