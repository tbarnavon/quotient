// An Orchestrator chat stays on the account that holds its warm cache, and a move never drops a summary.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { emptyUsage, orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

const compacted = `Summary: the user asked to refactor the parser module. ${'The parser was split into a reader and a printer, and its tests pass. '.repeat(8)}`;
const moving = (r: RunRequest) => r.prompt.includes('moving this conversation to another account');
const hourAgo = () => Date.now() - 61 * 60_000;

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-stay-')), project = join(root, 'project');
  mkdirSync(project);
  const config = configSchema.parse({ workspace_roots: [project], permissions: { default_mode: 'full-access' }, orchestrator: { model: 'opus' },
    sessions: { codex_binary: '/usr/bin/codex' },
    accounts: [{ id: 'second', provider: 'claude', credential_home: join(root, 'second') }],
    models: [{ id: 'opus', name: 'Opus', provider: 'claude', model: 'opus', relative_cost: 5 },
      { id: 'opus-second', name: 'Opus', provider: 'claude', model: 'opus', account: 'second', relative_cost: 5 },
      { id: 'sonnet', provider: 'claude', model: 'sonnet', relative_cost: 3 },
      { id: 'gpt', name: 'GPT', provider: 'codex', model: 'gpt', relative_cost: 3 }] });
  const store = new Store(join(root, 'state'));
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  const calls: RunRequest[] = [];
  let sessions = 0;
  /** Accounts that fail their calls; `summaries` says whether summary calls work. */
  const s = { failing: new Set<string>(), summaries: true };
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: true, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    version: async () => '1.0.0',
    async *run(r): AsyncGenerator<ProviderEvent> {
      calls.push(r);
      if (r.compact) {
        yield { type: 'session', id: `forked-${++sessions}` };
        yield { type: 'compacted' };
        yield { type: 'summary', text: compacted };
        yield { type: 'done' };
        return;
      }
      if (moving(r)) {
        if (!s.summaries) { yield { type: 'error', message: 'summary call broke' }; return; }
        yield { type: 'text', text: 'MOVE SUMMARY' };
        yield { type: 'done' };
        return;
      }
      if (s.failing.has(r.account ?? 'default')) { yield { type: 'error', message: 'API Error: 503' }; return; }
      yield { type: 'session', id: r.sessionId ?? `session-${++sessions}` };
      yield { type: 'text', text: 'the parser module is refactored' };
      yield { type: 'usage', scope: 'request', usage: { ...emptyUsage(), input: 100, cacheRead: 900, output: 10 } };
      yield { type: 'done' };
    },
  };
  const engine = new Orchestrator(config, store, { claude: provider, codex: provider }, sandbox, 'http://localhost/tools');
  engine.taskListRequired = false;
  const chat = store.createChat(project, orchestratorSelection).id;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const events: Event[] = [];
  return Object.assign(s, {
    engine, store, chat, calls, events,
    turn: (text = 'please refactor the parser module') => engine.turn(chat, text, event => events.push(event)),
    key: () => store.chat(chat)!.session_key,
    last: () => calls.at(-1)!,
    /** Accounts of the calls made since `from`. */
    accounts: (from = 0) => calls.slice(from).map(call => call.account ?? 'default'),
    cool: () => store.saveCacheState(chat, { ...store.cacheState(chat)!, at: hourAgo() }),
    /** The main account fails once, so the chat's session is the second account's. */
    async failover() {
      s.failing.add('default');
      assert.equal(await engine.turn(chat, 'please refactor the parser module', () => {}), 'ok');
      s.failing.delete('default');
      assert.equal(store.chat(chat)!.session_key, 'claude/second');
    },
  });
}

test('after a failover the chat stays on the account with the warm cache', async t => {
  const s = setup(t);
  await s.failover();
  const session = s.store.chat(s.chat)!.session_id;
  // Choosing Orchestrator or the same model again changes nothing.
  s.engine.setModel(s.chat, orchestratorSelection);
  s.engine.setOrchestratorModel('opus');
  const from = s.calls.length;
  assert.equal(await s.turn('next step'), 'ok');
  assert.deepEqual(s.accounts(from), ['second']);
  assert.equal(s.last().sessionId, session);
});

test('a cold cache, a limited account or a changed setting returns the chat to the main model', async t => {
  for (const change of [
    (s: ReturnType<typeof setup>) => s.cool(),
    (s: ReturnType<typeof setup>) => s.store.quota({ subscription: 'claude/second', window: 'five_hour', percent: 100, resetsAt: Date.now() + 3_600_000, limited: true, source: 'cli' }),
    (s: ReturnType<typeof setup>) => { s.engine.setOrchestratorModel('sonnet'); s.engine.setOrchestratorModel('opus'); },
  ]) {
    const s = setup(t);
    await s.failover();
    change(s);
    const from = s.calls.length;
    assert.equal(await s.turn('next step'), 'ok');
    assert.deepEqual(s.accounts(from), ['default']);
    assert.equal(s.last().sessionId, undefined);
    assert.equal(s.key(), 'claude/default');
  }
});

test('when the account it stays on fails, the main model takes over, whatever the backup', async t => {
  for (const backup of [undefined, 'opus-second', 'gpt', null]) {
    const s = setup(t);
    await s.failover();
    if (backup !== undefined) s.engine.setBackupOrchestratorModel(backup);
    s.failing.add('second');
    const from = s.calls.length;
    assert.equal(await s.turn('next step'), 'ok', String(backup));
    assert.deepEqual(s.accounts(from), ['second', 'default'], String(backup));
    assert.equal(s.last().model, 'opus');
    assert.equal(s.key(), 'claude/default');
  }
});

test('a small compacted conversation keeps its summary when it moves', async t => {
  const s = setup(t);
  await s.failover();
  assert.equal(await s.engine.idleCompaction.compact(s.chat), undefined);
  assert.equal(s.last().account, 'second');
  // The compacted session is still the one to continue.
  let from = s.calls.length;
  await s.turn('next step');
  assert.deepEqual(s.accounts(from), ['second']);
  assert.match(s.last().sessionId!, /^forked-/);
  s.cool();
  from = s.calls.length;
  await s.turn('and on');
  assert.deepEqual(s.accounts(from), ['second', 'default']);
  assert.ok(moving(s.calls[from]!));
  assert.match(s.last().prompt, /moved to another account[\s\S]*MOVE SUMMARY/);
});

test('a compaction does not override a model chosen in settings', async t => {
  const s = setup(t);
  await s.failover();
  s.engine.setOrchestratorModel('sonnet');
  s.engine.setOrchestratorModel('opus');
  assert.equal(await s.engine.idleCompaction.compact(s.chat), undefined);
  const from = s.calls.length;
  await s.turn('next step');
  assert.equal(s.last().account, undefined);
  assert.ok(moving(s.calls[from]!));
});

test('the earlier summary is carried over when the new one fails, and waits for a session', async t => {
  const s = setup(t);
  await s.failover();
  assert.equal(await s.engine.idleCompaction.compact(s.chat), undefined);
  s.cool();
  s.summaries = false;
  s.failing.add('default');
  s.failing.add('second');
  assert.equal(await s.turn('next step'), 'error');
  // The backup that took over in that turn got it too.
  assert.match(s.last().prompt, /split into a reader[\s\S]*recent messages[\s\S]*please refactor/);
  s.failing.clear();
  assert.equal(await s.turn('and on'), 'ok');
  assert.match(s.last().prompt, /split into a reader/);
});
