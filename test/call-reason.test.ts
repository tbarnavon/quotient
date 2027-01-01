import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readUsageSql } from '../src/analytics-query.js';
import { cleanReason, unquoted } from '../src/call-reason.js';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { emptyUsage, orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

function directory(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'quotient-reason-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function setup(t: TestContext, script: (engine: Orchestrator, r: RunRequest) => AsyncIterable<ProviderEvent>) {
  const root = directory(t), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }) };
  let engine: Orchestrator;
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    run: r => script(engine, r), auth: async () => ({ loggedIn: true, detail: 'test' }) };
  engine = new Orchestrator(config, store, { claude: provider, qoder: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); });
  config.models.push({ id: 'qoder-auto', provider: 'qoder', model: 'auto', relative_cost: 1 });
  const calls = () => store.db.prepare('SELECT v.role,c.outcome,c.reason FROM calls c JOIN conversations v ON v.id=c.conversation_id ORDER BY c.rowid').all().map(row => ({ ...row }));
  return { engine, store, calls, chat: store.createChat(dir, orchestratorSelection) };
}

test('a reason is one short line without secrets', () => {
  const secrets = ['sk-ant-api03-abcdefgh', 'ghp_abcdefghijklmnopqrstuvwx', 'abc.def-123456', 'hunter2', 'me@example.com', 'a1'.repeat(32)];
  const cleaned = cleanReason(`\u001b[31mAPI Error\u001b[0m\nkey ${secrets[0]} ${secrets[1]} Bearer ${secrets[2]}\r password=${secrets[3]} ${secrets[4]}\u0007 ${secrets[5]}`)!;
  for (const secret of secrets) assert.ok(!cleaned.includes(secret), secret);
  assert.match(cleaned, /^API Error key \[redacted\]/);
  assert.doesNotMatch(cleaned, /[\u0000-\u001f\u007f]/);
  assert.equal(cleanReason('no '.repeat(200))!.length <= 300, true);
  assert.equal(cleanReason(' \n '), null);
  assert.equal(cleanReason(undefined), null);
});

test('a message that quotes the prompt or the answer is dropped', () => {
  const prompt = 'please refactor the parser so that it keeps comments', answer = 'API Error: 529 the service is overloaded right now';
  assert.equal(unquoted(`bad input: ${prompt}`, prompt, ''), undefined);
  assert.equal(unquoted('I could not finish: the tests still fail in three places', '', 'I could not finish: the tests still fail in three places'), undefined);
  assert.equal(unquoted(answer, prompt, answer), answer);
});

test('an old database gets the column, and its rows stay null', t => {
  const dir = directory(t), original = new Store(dir);
  const conversation = original.conversation(original.prompt(original.createChat('/existing', 'opus').id, 'x'), 'claude', 'opus', 'worker');
  original.finishConversation(conversation, 'error', undefined, emptyUsage(), 1, false);
  original.close();
  const old = new DatabaseSync(join(dir, 'usage.db')); old.exec('ALTER TABLE calls DROP COLUMN reason'); old.close();
  const store = new Store(dir); t.after(() => store.close());
  assert.deepEqual(store.db.prepare('SELECT outcome,reason FROM calls').all().map(row => ({ ...row })), [{ outcome: 'error', reason: null }]);
});

test('a failed call keeps its cleaned reason, an ok call has none, and the SQL tool reads it', async t => {
  let fail = true;
  const s = setup(t, async function* () {
    if (fail) yield { type: 'error', message: `upstream refused\ntoken=abcdef123456 ${'very long '.repeat(60)}` };
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'go', () => {});
  fail = false;
  await s.engine.turn(s.chat.id, 'again', () => {});
  const [failed, ok] = s.calls();
  assert.equal(failed!.outcome, 'error');
  assert.match(String(failed!.reason), /^upstream refused token=\[redacted\] very long/);
  assert.ok(String(failed!.reason).length <= 300);
  assert.deepEqual(ok, { role: 'orchestrator', outcome: 'ok', reason: null });
  assert.deepEqual((await readUsageSql(s.store.path, "SELECT reason FROM calls WHERE outcome='error'")).rows, [{ reason: failed!.reason }]);
});

test('a worker keeps why its process failed, and never its escalation report', async t => {
  let escalate = false;
  const s = setup(t, async function* (engine, r) {
    if (r.role === 'worker') {
      if (!escalate) throw new Error('qoder exited 1: out of memory');
      await engine.tool(r.mcpToken, 'escalate', { status: 'blocked', report: 'PRIVATE REPORT' });
      r.signal!.throwIfAborted();
    }
    const { id } = await engine.tool(r.mcpToken, 'start_worker', { model: 'qoder-auto', task: 'x', context: '' }) as { id: string };
    await engine.tool(r.mcpToken, 'wait_worker', { id });
    yield { type: 'done' };
  });
  await s.engine.turn(s.chat.id, 'go', () => {});
  escalate = true;
  await s.engine.turn(s.chat.id, 'again', () => {});
  assert.deepEqual(s.calls().filter(call => call.role === 'worker').map(call => [call.outcome, call.reason]),
    [['error', 'qoder exited 1: out of memory'], ['escalated', 'escalated: blocked']]);
});
