// /compact for Orchestrator chats whose CLI can neither compact nor fork a session.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { recordLimit } from '../src/orchestrator/chat-record.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { emptyUsage, orchestratorSelection, type Event, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

type Name = 'codex' | 'qoder' | 'kimi';
type Asked = 'ok' | 'error' | 'session error' | 'refusal' | 'hang';

const summary = `Summary: the user asked to refactor the parser module. ${'The parser was split into a reader and a printer, and its tests pass. '.repeat(8)}`;
const asks = (r: RunRequest) => r.prompt.includes('asked to compact it');

function setup(t: TestContext, name: Name = 'codex') {
  const root = mkdtempSync(join(tmpdir(), 'quotient-summary-')), project = join(root, 'project'), state = join(root, 'state');
  mkdirSync(project);
  const config = configSchema.parse({ workspace_roots: [project], permissions: { default_mode: 'full-access' }, orchestrator: { model: 'main' },
    sessions: { codex_binary: '/usr/bin/codex', qoder_entry: '/usr/bin/qodercli', kimi_entry: '/usr/bin/kimi' },
    models: [{ id: 'main', provider: name, model: 'main-model', relative_cost: 2 }, { id: 'spare', provider: 'claude', model: 'opus', relative_cost: 3 }] });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  const calls: RunRequest[] = [], refused: string[] = [];
  let sessions = 0;
  const s = { config, calls, refused, asked: 'ok' as Asked, fail: undefined as string | undefined, loggedIn: true, answer: 'EARLIER ANSWER',
    during: undefined as (() => void) | undefined, store: new Store(state), engine: undefined as unknown as Orchestrator, chat: '' };
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: s.loggedIn, detail: 'test' }),
    async *run(r): AsyncGenerator<ProviderEvent> {
      calls.push(r);
      if (!asks(r)) {
        yield { type: 'session', id: r.sessionId ?? `session-${++sessions}` };
        if (s.fail) { yield { type: 'error', message: s.fail }; return; }
        yield { type: 'text', text: s.answer };
        yield { type: 'done' };
        return;
      }
      await s.engine.tool(r.mcpToken, 'exec', { command: 'ls' }).catch(error => refused.push(String(error)));
      yield { type: 'session', id: r.sessionId ?? 'record-session' };
      s.during?.();
      if (s.asked === 'hang') await new Promise((_, reject) => { const wait = setTimeout(reject, 10_000, new Error('not cancelled')); r.signal.addEventListener('abort', () => { clearTimeout(wait); reject(r.signal.reason); }); });
      if (s.asked === 'error' || (s.asked === 'session error' && r.sessionId)) { yield { type: 'error', message: 'summary call broke' }; return; }
      yield { type: 'text', text: s.asked === 'refusal' ? `I'm sorry, I can't summarise the parser module refactor. ${'x '.repeat(300)}` : summary };
      yield { type: 'usage', usage: { ...emptyUsage(), input: 900, output: 100 } };
      yield { type: 'done' };
    },
  };
  const open = () => {
    s.engine = new Orchestrator(config, s.store, { [name]: provider, claude: provider }, sandbox, 'http://localhost/tools');
    s.engine.taskListRequired = false;
  };
  open();
  s.chat = s.store.createChat(project, orchestratorSelection).id;
  t.after(async () => { await s.engine.close(); s.store.close(); rmSync(root, { recursive: true, force: true }); });
  return Object.assign(s, {
    turn: (text = 'please refactor the parser module', events: Event[] = []) => s.engine.turn(s.chat, text, event => events.push(event)),
    compact: () => s.engine.idleCompaction.compact(s.chat),
    session: () => s.store.chat(s.chat)!.session_id,
    last: () => calls.at(-1)!,
    async restart() { await s.engine.close(); s.store.close(); s.store = new Store(state); open(); },
  });
}
type Setup = ReturnType<typeof setup>;

/** The next message starts a new session from the summary, without the old one or its transcript. */
function seeded(s: Setup): void {
  const call = s.last();
  assert.equal(call.sessionId, undefined);
  assert.match(call.prompt, /the user compacted this conversation[\s\S]*split into a reader[\s\S]*last request before the compaction: please refactor the parser module[\s\S]*Current user request:\nnext step/);
  assert.doesNotMatch(call.prompt, /Recent chat history|EARLIER ANSWER|moved to another account/);
}

for (const name of ['codex', 'qoder', 'kimi'] as const) {
  test(`a ${name} chat is summarised in its session, and the next message starts a new one with the summary`, async t => {
    const s = setup(t, name);
    await s.turn();
    const promptId = s.store.transcript(s.chat)[0]!.id;
    s.store.event(promptId, { type: 'tasks', tasks: [{ text: 'write the printer tests', status: 'pending' }] });
    s.store.saveWorkerRecord({ id: 'w1', chatId: s.chat, promptId, status: 'interrupted', title: 'Printer tests', task: 'x', modelId: 'main', sessionId: 'worker-session', step: '', done: '', next: '', summary: '', changedFiles: ['printer.ts'], noted: 'session-1', resumes: 0 } as never);
    assert.equal(await s.compact(), undefined);
    const [first, ask] = s.calls;
    assert.equal(ask!.sessionId, 'session-1'); assert.equal(ask!.compact, undefined);
    for (const key of ['model', 'account', 'instructions', 'identity'] as const) assert.equal(ask![key], first![key], key);
    assert.deepEqual(ask!.toolNames, first!.toolNames);
    assert.match(s.refused[0]!, /Tools are disabled/);
    // The old session stays until the next message.
    assert.equal(s.session(), 'session-1');
    assert.deepEqual(s.store.db.prepare("SELECT v.status,v.session_id,c.input_tokens,c.estimated FROM conversations v JOIN calls c ON c.conversation_id=v.id WHERE v.role='compaction'").all().map(row => ({ ...row })),
      [{ status: 'ok', session_id: 'session-1', input_tokens: 900, estimated: 0 }]);
    assert.equal(s.store.transcript(s.chat).length, 1);
    assert.match((await s.compact())!, /nothing was added since the last compaction/);
    assert.equal(s.calls.length, 2);
    await s.turn('next step');
    seeded(s);
    assert.match(s.last().prompt, /write the printer tests[\s\S]*cut off before finishing[\s\S]*"id":"w1"/);
    assert.equal(s.session(), 'session-2');
    await s.turn('and on');
    assert.equal(s.last().sessionId, 'session-2');
    assert.doesNotMatch(s.last().prompt, /compacted this conversation|did not happen/);
    assert.equal(await s.compact(), undefined);
  });
}

test('the summary survives a restart and a next turn that fails before the model answers', async t => {
  const s = setup(t);
  await s.turn();
  assert.equal(await s.compact(), undefined);
  await s.restart();
  s.fail = 'model broke';
  assert.equal(await s.turn('next step'), 'error');
  seeded(s);
  assert.match((await s.compact())!, /nothing was added since the last compaction/);
  await s.restart();
  s.fail = undefined;
  await s.turn('next step');
  seeded(s);
  await s.turn('and on');
  assert.equal(s.last().sessionId, s.session());
  assert.doesNotMatch(s.last().prompt, /compacted this conversation/);
});

test('a backup that takes over the first turn after a compaction gets the summary', async t => {
  const s = setup(t);
  s.engine.setBackupOrchestratorModel('spare');
  await s.turn();
  assert.equal(await s.compact(), undefined);
  s.fail = '401 Unauthorized';
  s.during = undefined;
  await s.turn('next step');
  const [main, backup] = s.calls.slice(-2);
  assert.equal(main!.model, 'main-model'); assert.equal(backup!.model, 'opus'); assert.equal(backup!.sessionId, undefined);
  assert.match(backup!.prompt, /the user compacted this conversation[\s\S]*split into a reader/);
});

test('a failed or refused summary keeps the session, and the next message says the request was not a task', async t => {
  for (const [asked, reason, count] of [['error', /summary call broke/, 2], ['refusal', /the summary is a refusal/, 1], ['hang', /timed out/, 1]] as const) {
    const s = setup(t);
    await s.turn();
    s.asked = asked;
    s.engine.idleCompaction.timeoutMs = 200;
    const alive = setTimeout(() => {}, 5000);
    const result = await s.compact();
    clearTimeout(alive);
    assert.match(result!, reason); assert.match(result!, /^Compaction failed: .*[^.]\. The conversation is unchanged\.$/);
    assert.equal(s.calls.filter(asks).length, count, asked);
    assert.equal(s.session(), 'session-1');
    await s.restart();
    await s.turn('next step');
    assert.equal(s.last().sessionId, 'session-1');
    assert.match(s.last().prompt, /^\nnext step[\s\S]*did not happen/);
    assert.doesNotMatch(s.last().prompt, /compacted this conversation/);
    await s.turn('and on');
    assert.doesNotMatch(s.last().prompt, /did not happen/);
  }
});

test('a session that cannot be asked leaves the summary to the record, unless the record is too long', async t => {
  const s = setup(t);
  await s.turn();
  s.asked = 'session error';
  assert.equal(await s.compact(), undefined);
  const fallback = s.last();
  assert.equal(fallback.sessionId, undefined);
  assert.match(fallback.prompt, /<record>[\s\S]*please refactor the parser module[\s\S]*EARLIER ANSWER/);
  assert.equal(s.session(), 'session-1');
  s.answer = 'y'.repeat(recordLimit);
  await s.turn('next step');
  seeded(s);
  const calls = s.calls.length;
  assert.match((await s.compact())!, /summary call broke/);
  assert.equal(s.calls.length, calls + 1);
});

test('stop or a new message ends the summary call and keeps the session', async t => {
  const s = setup(t);
  await s.turn();
  s.asked = 'hang';
  const running = () => new Promise<void>(resolve => { s.during = resolve; });
  let begun = running();
  const stopped = s.compact();
  await begun;
  assert.match((await s.compact())!, /already being compacted/);
  s.engine.stop(s.chat);
  assert.match((await stopped)!, /it was stopped/);
  begun = running();
  const interrupted = s.compact();
  await begun;
  const ask = s.last();
  let ended = false;
  void interrupted.then(() => { ended = true; });
  await s.turn('next step');
  // Both use the same session, so the turn waits for the summary call to be over.
  assert.ok(ended); assert.ok(ask.signal.aborted);
  assert.match((await interrupted)!, /a new message arrived/);
  assert.equal(s.last().sessionId, 'session-1'); assert.equal(s.session(), 'session-1');
  assert.match(s.last().prompt, /did not happen/);
});

test('an empty, limited or logged-out chat, and one without a finished call, is refused without a call', async t => {
  const s = setup(t);
  assert.match((await s.compact())!, /no conversation/);
  await s.turn();
  s.loggedIn = false;
  await s.engine.close(); await s.restart();
  assert.match((await s.compact())!, /not logged in/);
  s.store.quota({ subscription: 'codex', window: 'seven_day', percent: 100, resetsAt: Date.now() + 3_600_000, limited: true, source: 'cli' });
  assert.match((await s.compact())!, /at its limit/);
  s.store.session(s.chat, 'unknown-session', 'codex/default');
  assert.match((await s.compact())!, /Send a message and let it finish/);
  assert.equal(s.calls.length, 1);
});
