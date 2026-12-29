import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store, QuotaNotes } from '../src/store.js';
import { budgetUsage, emptyUsage } from '../src/types.js';
import { sessionIdentity } from '../src/sessions.js';
import { readUsageSql } from '../src/analytics-query.js';
import { projectUsage, usageDashboard } from '../src/usage-dashboard.js';
import { qoderUsage, kimiUsage, kimiReady } from '../src/usage-lookup.js';
import { budgetAnswerMs, cliToolMs, toolCallMs } from '../src/http.js';
import { assistantBlock, boundOutput, claudeEvents, codexEvents, quotaEvent, claudeArgs, codexArgs, codexContext, providerEnv, userMessage } from '../src/providers.js';

function temp(t: any): string { const dir = mkdtempSync(join(tmpdir(), 'quotient-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('usage dashboard preserves recorded modes and counts failed, cancelled and legacy attempts once', t => {
  const store = new Store(temp(t));
  t.after(() => store.close());
  const chat = store.createChat('/workspace', 'quotient-orchestrator', 'project', 'fast');
  const create = (mode: 'efficient' | 'fast', resumedFrom?: string) => store.startOrchestratorRun(chat.id, 'request', 'general', id => ({
    id, rootId: resumedFrom ?? id, resumedFrom, mode, coordinator: 'claude-opus', status: 'running', workers: [], approvals: [],
  }));
  const addCall = (id: string, tokens: number, estimated: boolean, account = 'default') => {
    const conversation = store.conversation(id, 'claude', 'opus', estimated ? 'worker' : 'orchestrator', account);
    store.finishConversation(conversation, 'ok', undefined, { ...emptyUsage(), input: tokens, estimated }, 5000, !estimated);
  };
  const start = Date.now();
  const efficient = create('efficient');
  addCall(efficient.id, 100, false);
  addCall(efficient.id, 70, true, 'backup');
  store.finishOrchestratorRun({ ...efficient, status: 'error' });
  store.event(efficient.id, { type: 'orchestrator_summary', summary: { mode: 'efficient', elapsedMs: 2000 } });
  const fast = create('fast', efficient.id);
  addCall(fast.id, 200, false);
  store.finishOrchestratorRun({ ...fast, status: 'ok' });
  store.event(fast.id, { type: 'orchestrator_summary', summary: { mode: 'fast', elapsedMs: 1000 } });
  const legacy = store.prompt(chat.id, 'legacy');
  addCall(legacy, 40, true);
  store.finishPrompt(legacy, 'ok');
  store.event(legacy, { type: 'orchestrator_summary', summary: { mode: 'efficient', elapsedMs: 4000 } });
  const interrupted = create('fast');
  store.saveOrchestratorRun({ ...interrupted, status: 'interrupted' });
  store.finishPrompt(interrupted.id, 'interrupted');
  const cancelled = create('efficient');
  store.finishOrchestratorRun({ ...cancelled, status: 'cancelled' });
  store.event(cancelled.id, { type: 'orchestrator_summary', summary: { elapsedMs: 3000 } });
  create('fast');
  const direct = store.prompt(chat.id, 'direct');
  addCall(direct, 400, false);
  store.finishPrompt(direct, 'ok');
  store.setOrchestratorMode(chat.id, 'efficient');
  store.quota({ subscription: 'claude/backup', window: 'seven_day', percent: 97, resetsAt: start + 60_000, limited: true, source: 'cli' });
  store.quota({ subscription: 'claude', window: 'five_hour', percent: 65, resetsAt: start - 1, limited: false, source: 'cli' });
  const report = usageDashboard(store, configSchema.parse({ workspace_roots: ['/workspace'] }).models, start, Date.now() + 1);
  assert.deepEqual(report.modes, [
    { mode: 'efficient', runs: 3, completed: 1, failed: 1, cancelled: 1, elapsedSamples: 3, averageElapsedMs: 3000, measuredTokens: 100, estimatedTokens: 110 },
    { mode: 'fast', runs: 2, completed: 1, failed: 1, cancelled: 0, elapsedSamples: 1, averageElapsedMs: 1000, measuredTokens: 200, estimatedTokens: 0 },
  ]);
  const backup = report.subscriptions.find(s => s.provider === 'claude' && s.account === 'backup');
  assert.equal(backup?.estimatedTokens, 70);
  assert.equal(backup?.windows[0].limited, true);
  const primary = report.subscriptions.find(s => s.provider === 'claude' && s.account === 'default');
  assert.equal(primary?.measuredTokens, 700);
  assert.equal(primary?.windows[0].percent, null);
});

test('configuration enforces serial, known models, strict keys and workspace roots', () => {
  const base = { workspace_roots: ['/projects'] };
  assert.equal(configSchema.parse(base).orchestrator.parallelism.max_workers, 1);
  assert.equal(configSchema.parse({ ...base, orchestrator: { parallelism: { enabled: true, max_workers: 2, native_subagents: false } } }).orchestrator.parallelism.max_workers, 2);
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { parallelism: { enabled: true, max_workers: 11, native_subagents: false } } }));
  assert.equal(configSchema.parse({ ...base, orchestrator: { provider: 'claude', model: 'opus', parallelism: { enabled: true, max_workers: 2, native_subagents: true } } }).orchestrator.model, 'claude-opus');
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { provider: 'codex' } }), /provider must match/);
  assert.throws(() => configSchema.parse({ ...base, models: [{ id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 1, account: 'missing' }] }), /reference an account/);
  for (const provider of ['gemini', 'qoder', 'kimi', 'acpRegistry']) {
    assert.throws(() => configSchema.parse({ ...base, models: [{ id: 'claude-opus', provider, model: 'fixture', relative_cost: 1 }] }));
  }
  const codexOnly = { ...base, models: [{ id: 'codex-main', provider: 'codex', model: 'fixture', relative_cost: 1 }], orchestrator: { provider: 'codex', model: 'codex-main' } };
  assert.throws(() => configSchema.parse(codexOnly), /explicitly configured native executable/);
  assert.equal(configSchema.parse({ ...codexOnly, sessions: { codex_binary: '/usr/local/bin/quotient-codex' } }).orchestrator.provider, 'codex');
  for (const provider of ['qoder', 'kimi']) {
    const models = [{ id: 'explicit', provider, model: 'fixture', relative_cost: 1 }];
    const orchestrator = { provider, model: 'explicit' };
    assert.equal(configSchema.parse({ ...base, models, orchestrator, sessions: { [`${provider}_entry`]: '/opt/cli/entry.js' } }).orchestrator.provider, provider);
  }
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { model: 'missing' } }));
  assert.throws(() => configSchema.parse({ workspace_roots: ['relative'] }));
  assert.throws(() => configSchema.parse({ ...base, arbitrary: true }));
  const first = configSchema.parse(base), second = configSchema.parse(base);
  first.models[0].account = 'other'; first.orchestrator.parallelism.enabled = true; first.quota.budget_thresholds.push(90);
  assert.equal(second.models[0].account, undefined); assert.equal(second.orchestrator.parallelism.enabled, false); assert.deepEqual(second.quota.budget_thresholds, [50, 80]);
});

test('SQLite logs each role, resumes sessions and recovers interrupted prompts', t => {
  const dir = temp(t); let store = new Store(dir);
  const chat = store.createChat(dir, 'claude-opus');
  store.session(chat.id, 'session');
  const prompt = store.prompt(chat.id, 'original');
  const conv = store.conversation(prompt, 'claude', 'opus', 'orchestrator');
  store.finishConversation(conv, 'ok', 'session', { ...emptyUsage(), input: 100, output: 20, cacheRead: 30, cacheWrite: 40 }, 50, true);
  store.event(prompt, { type: 'text', text: 'answer' });
  store.conversation(prompt, 'claude', 'sonnet', 'worker');
  assert.equal((store.db.prepare('SELECT total_tokens FROM prompts').get()!).total_tokens, 190);
  store.close(); store = new Store(dir);
  assert.equal(store.chat(chat.id)?.session_id, 'session');
  assert.equal(store.history(chat.id).length, 1);
  assert.equal((store.db.prepare('SELECT status FROM prompts').get()!).status, 'interrupted');
  assert.equal((store.db.prepare("SELECT status FROM conversations WHERE role='worker'").get()!).status, 'interrupted');
  store.close();
});

test('project usage sums workers by project, keeps one scratch row and only confirmed worktrees', async t => {
  const root = realpathSync(temp(t)), store = new Store(join(root, 'state'));
  t.after(() => store.close());
  const [app, other, tree, forged, scratch] = ['a/app', 'b/app', 'tree', 'forged', 'scratch'].map(name => join(root, name));
  for (const path of [app, other, tree, forged, join(scratch, 'chat-old')]) mkdirSync(path, { recursive: true });
  mkdirSync(join(app, '.git/worktrees/tree'), { recursive: true });
  writeFileSync(join(tree, '.git'), `gitdir: ${app}/.git/worktrees/tree\n`);
  writeFileSync(join(app, '.git/worktrees/tree/gitdir'), `${tree}/.git\n`);
  // Claims to be a worktree, but the repository does not know it.
  writeFileSync(join(forged, '.git'), `gitdir: ${app}/.git/worktrees/tree\n`);
  const config = configSchema.parse({ workspace_roots: [root], scratch_root: scratch });
  assert.deepEqual((await projectUsage(store, config, 0, Date.now() + 1)).rows, []);
  const spend = (workspace: string, input: number, kind: 'project' | 'scratch' = 'project', provider = 'claude', role = 'orchestrator') => {
    const prompt = store.prompt(store.createChat(workspace, 'claude-opus', kind).id, 'private');
    const id = store.conversation(prompt, provider, 'opus', role);
    store.finishConversation(id, 'ok', undefined, { ...emptyUsage(), input, output: 2, cacheRead: 3, cacheWrite: 4 }, 1, true);
    return id;
  };
  spend(app, 100); spend(app, 50, 'project', 'claude', 'worker'); spend(app, 7, 'project', 'codex', 'worker');
  spend(other, 30); spend(tree, 20); spend(forged, 10);
  spend(join(scratch, 'chat-one'), 5, 'scratch');
  spend(join(scratch, 'chat-old'), 6); // Recorded as a project before scratch chats were marked.
  const row = (workspace: string | null, provider: string, input: number, calls = 1, repository: string | null = null) =>
    ({ workspace, repository, provider, input, output: 2 * calls, cacheRead: 3 * calls, cacheWrite: 4 * calls });
  const report = await projectUsage(store, config, 0, Date.now() + 1);
  const order = (a: { workspace: string | null; provider: string }, b: { workspace: string | null; provider: string }) =>
    `${a.workspace} ${a.provider}`.localeCompare(`${b.workspace} ${b.provider}`);
  assert.deepEqual(report.rows.toSorted(order), [
    row(app, 'claude', 150, 2), row(app, 'codex', 7), row(other, 'claude', 30), row(tree, 'claude', 20, 1, app),
    row(forged, 'claude', 10), row(null, 'claude', 11, 2),
  ].toSorted(order));
  store.db.prepare('UPDATE calls SET ts=1000').run();
  store.db.prepare('UPDATE calls SET ts=2000 WHERE input_tokens=30').run();
  assert.deepEqual((await projectUsage(store, config, 1000, 2000)).rows.filter(r => r.workspace === other), []);
  assert.deepEqual((await projectUsage(store, config, 2000, 2001)).rows, [row(other, 'claude', 30)]);
});

test('usage SQL is isolated, read-only, content-restricted and bounded', async t => {
  const store = new Store(temp(t)); t.after(() => store.close());
  const chat = store.createChat('/workspace', 'claude-opus');
  const prompt = store.prompt(chat.id, 'private prompt'); const conversation = store.conversation(prompt, 'claude', 'opus', 'orchestrator');
  store.finishConversation(conversation, 'ok', undefined, { ...emptyUsage(), input: 10 }, 1, true);
  assert.deepEqual((await readUsageSql(store.path, 'SELECT SUM(input_tokens) AS tokens FROM calls')).rows, [{ tokens: 10 }]);
  for (const sql of ['DELETE FROM calls RETURNING *', 'SELECT original_text FROM prompts', 'SELECT detail FROM approvals', 'SELECT payload FROM events', 'SELECT * FROM sqlite_master', "SELECT load_extension('/tmp/extension')", 'SELECT randomblob(100000000)', "ATTACH DATABASE '/tmp/other.db' AS other", 'PRAGMA writable_schema=ON', 'WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT * FROM r']) await assert.rejects(readUsageSql(store.path, sql), /Query rejected/);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM calls').get()!.n, 1);
  assert.deepEqual((await readUsageSql(store.path, `SELECT ch.workspace, ch.workspace_kind, ch.created_at > 0 AS dated, SUM(c.input_tokens) AS tokens
    FROM calls c JOIN conversations v ON v.id=c.conversation_id JOIN prompts p ON p.id=v.prompt_id JOIN chats ch ON ch.id=p.chat_id GROUP BY ch.workspace`)).rows,
    [{ workspace: '/workspace', workspace_kind: 'project', dated: 1, tokens: 10 }]);
  assert.deepEqual((await readUsageSql(store.path, 'SELECT x.i FROM (SELECT id AS i FROM chats) x')).rows, [{ i: chat.id }]);
  for (const column of ['model', 'session_id', 'session_key', 'runtime_mode', 'orchestrator_mode']) {
    for (const sql of [`SELECT ${column} FROM chats`, `SELECT ch.${column} AS id FROM chats AS ch`, `SELECT x.v FROM (SELECT ${column} AS v FROM chats) x`,
      `WITH x AS (SELECT ${column} AS workspace FROM chats) SELECT workspace FROM x`, `SELECT id FROM chats WHERE ${column} IS NOT NULL`,
      `SELECT (SELECT ${column} FROM chats) AS v FROM calls`]) await assert.rejects(readUsageSql(store.path, sql), /Query rejected/, sql);
  }
  for (const sql of ['SELECT * FROM chats', 'SELECT x.id FROM (SELECT * FROM chats) x', 'SELECT original_text AS workspace FROM prompts']) {
    await assert.rejects(readUsageSql(store.path, sql), /Query rejected/, sql);
  }
  const many = await readUsageSql(store.path, Array.from({ length: 210 }, (_, i) => `SELECT ${i} AS n`).join(' UNION ALL '));
  assert.equal(many.rows.length, 200); assert.equal(many.truncated, true);
  const controller = new AbortController(); const query = readUsageSql(store.path, 'SELECT * FROM calls', controller.signal); controller.abort(); await assert.rejects(query, /cancelled/);
  for (let i = 0; i < 100; i++) {
    const call = store.conversation(prompt, 'claude', 'opus', 'orchestrator');
    store.finishConversation(call, 'ok', undefined, emptyUsage(), 1, true);
  }
  await assert.rejects(readUsageSql(store.path, 'SELECT COUNT(*) AS n FROM calls a CROSS JOIN calls b CROSS JOIN calls c CROSS JOIN calls d CROSS JOIN calls e CROSS JOIN calls f'), /exceeded 2 seconds/);
  assert.deepEqual((await readUsageSql(store.path, 'SELECT COUNT(*) AS n FROM calls')).rows, [{ n: 101 }]);
});

test('usage reports group accounts, roles, task types and time without inventing costs', t => {
  const store = new Store(temp(t)); t.after(() => store.close()); const chat = store.createChat('/workspace', 'claude-opus');
  const prompt = store.prompt(chat.id, 'original', 'code'); store.recordTask(prompt, 'review', 'Review only');
  for (let i = 0; i < 3; i++) { const id = store.conversation(prompt, 'claude', 'opus', 'orchestrator', 'work', 'review', 'claude-opus'); store.finishConversation(id, 'ok', undefined, { ...emptyUsage(), input: 10 }, 10, true); }
  const estimated = store.conversation(prompt, 'claude', 'haiku', 'worker', 'other', 'code'); store.finishConversation(estimated, 'ok', undefined, { ...emptyUsage(), input: 100, estimated: true }, 1, false);
  const report = store.usage() as { byAccount: { account: string; tokens: number }[]; measuredTaskCosts: { mean_tokens: number; observations: number }[]; byTask: unknown[]; daily: unknown[] };
  assert.equal(report.byAccount.find(v => v.account === 'work')!.tokens, 30); assert.equal(report.byTask.length, 2); assert.equal(report.daily.length, 1);
  assert.deepEqual(report.measuredTaskCosts.map(v => [v.mean_tokens, v.observations]), [[10, 3]]);
  assert.equal(store.db.prepare('SELECT original_text,rewritten_summary,task_type FROM prompts').get()!.original_text, 'original');
  assert.equal((store.usage(0, 1) as { byAccount: unknown[] }).byAccount.length, 0);
});

test('native session identities bind the workspace and provider account', t => {
  const store = new Store(temp(t)); t.after(() => store.close());
  const id = '11111111-1111-1111-1111-111111111111';
  assert.equal(sessionIdentity(id, 'claude'), id);
  const first = sessionIdentity(id, 'claude', 'first'), second = sessionIdentity(id, 'claude', 'second');
  assert.notEqual(first, second); assert.notEqual(first, sessionIdentity(id, 'codex', 'first'));
  const uid = store.sessionIdentity(first, '/workspace', 'claude', 'first');
  assert.equal(store.sessionIdentity(first, '/workspace', 'claude', 'first'), uid);
  assert.throws(() => store.sessionIdentity(first, '/workspace', 'claude', 'second'), /another workspace or provider account/);
  assert.throws(() => store.sessionIdentity(first, '/other', 'claude', 'first'), /another workspace or provider account/);
});

test('expired quota becomes unknown; thresholds are merged and reset-aware', t => {
  const store = new Store(temp(t)); t.after(() => store.close());
  const q = { subscription: 'claude', window: 'five_hour', percent: 52, resetsAt: Date.now() + 100000, limited: false, source: 'cli' };
  store.quota(q); assert.equal(store.quotas()[0].percent, 52);
  assert.equal(store.quotas(Date.now() + 200000)[0].percent, null);
  const notes = new QuotaNotes(5);
  notes.update(q); assert.match(notes.take(), /52.0%/);
  notes.update({ ...q, percent: 52, resetsAt: q.resetsAt + 1000 }); assert.equal(notes.take(), '');
  notes.update({ ...q, percent: 54 }); assert.equal(notes.take(), '');
  notes.update({ ...q, percent: 56 }); notes.update({ ...q, percent: 76 });
  const note = notes.take(); assert.match(note, /76.0%/); assert.doesNotMatch(note, /56.0%/);
  notes.update({ ...q, percent: 1, resetsAt: q.resetsAt + 1000 }); assert.match(notes.take(), /1.0%/);
  notes.update({ ...q, percent: null, limited: true }); assert.match(notes.take(), /unknown \(limited/);
  store.quota({ ...q, window: 'unknown', percent: null, limited: true, source: 'cli_error' });
  assert.ok(store.quotas().some(q => q.window === 'unknown' && q.limited));
  store.quota({ ...q, percent: 10 });
  assert.ok(store.quotas().some(q => q.window === 'unknown' && !q.limited));
  notes.budget('prompt', 49, 0, 100, [50, 80]); assert.equal(notes.take(), '');
  notes.budget('prompt', 50, 1, 100, [50, 80]); notes.budget('prompt', 85, 2, 100, [50, 80]);
  assert.match(notes.take(), /85 tokens · 2 delegations · 85%/);
  notes.budget('prompt', 86, 2, 100, [50, 80]); assert.equal(notes.take(), '');
});

test('exec results reach the chat as bounded output with their exit code, whatever the CLI', () => {
  const sandbox = (stdout: string, stderr = '', exitCode = 0, timedOut = false, truncated = false) => [{ type: 'text', text: JSON.stringify({ stdout, stderr, exitCode, timedOut, truncated }) }];
  const calls = new Set<unknown>();
  claudeEvents({ type: 'assistant', message: { content: ['a', 'b', 'c', 'd'].map(id => ({ type: 'tool_use', id, name: 'mcp__quotient__exec', input: { command: 'x' } })) } }, calls);
  const claude = (id: string, content: unknown, is_error = false) => claudeEvents({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } }, calls)[0];
  assert.deepEqual(claude('a', sandbox('one\n', 'two\n')), { type: 'tool_result', error: false, call: 'a', exec: { output: 'one\ntwo', exitCode: 0, failed: false } });
  assert.deepEqual(claude('b', sandbox('', 'boom', 2, false, true)), { type: 'tool_result', error: false, call: 'b', exec: { output: 'boom\n[The sandbox cut this output off.]', exitCode: 2, failed: true } });
  assert.deepEqual(claude('c', 'Approval denied', true), { type: 'tool_result', error: true, call: 'c', detail: 'Approval denied' });
  assert.deepEqual(claude('d', '<persisted-output>\nPreview: {"stdout":"…'), { type: 'tool_result', error: false, call: 'd', exec: { output: 'The output was too large to show here. The model was told where to read it.', failed: false } });
  assert.deepEqual(claude('other', sandbox('private')), { type: 'tool_result', error: false, call: 'other' });
  const codex = (tool: string, item: object) => codexEvents({ type: 'item.completed', item: { type: 'mcp_tool_call', id: 'i', server: 'quotient', tool, status: 'completed', ...item } })[0];
  assert.deepEqual(codex('exec', { result: { content: sandbox('late', '', 124, true) } }), { type: 'tool_result', error: false, call: 'i', exec: { output: 'late\n[Timed out]', exitCode: 124, failed: true } });
  assert.deepEqual(codex('exec', { status: 'failed', result: { content: [{ type: 'text', text: 'Sandbox gone' }] } }), { type: 'tool_result', error: true, call: 'i', detail: 'Sandbox gone' });
  assert.deepEqual(codex('github', { result: { content: sandbox('private') } }), { type: 'tool_result', error: false, call: 'i' });
  const long = boundOutput(`head${'x'.repeat(300_000)}tail`);
  assert.ok(long.length <= 8000 && long.startsWith('head') && long.endsWith('tail'));
  assert.match(long, /characters not shown/);
  assert.equal(boundOutput('x'.repeat(7800)).length, 7800);
});

test('Claude events normalize tools, cached tokens and is_error despite success subtype', () => {
  assert.deepEqual(claudeEvents({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: [{ type: 'text', text: 'HTTP 403' }] }, { type: 'tool_result', tool_use_id: 'b', content: 'page text' }] } }),
    [{ type: 'tool_result', error: true, call: 'a', detail: 'HTTP 403' }, { type: 'tool_result', error: false, call: 'b' }]);
  const events = claudeEvents({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'exec', input: { command: 'pwd' } }], usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 } } });
  assert.deepEqual(events.map(e => e.type), ['text', 'tool', 'usage']);
  const result = claudeEvents({ type: 'result', subtype: 'success', is_error: true, result: 'rate limit reached', usage: { input_tokens: 10, output_tokens: 4 } });
  assert.ok(result.some(e => e.type === 'error' && e.rateLimited));
  assert.equal(result.at(-1)?.type, 'done');
  assert.equal(quotaEvent('five_hour', { utilization: 0.76, resetsAt: 1797559800, status: 'rejected' }).percent, 76);
  assert.equal(quotaEvent('five_hour', { utilization: 76, resetsAt: 1797559800000 }).resetsAt, 1797559800000);
  assert.equal(quotaEvent('five_hour', { status: 'allowed' }).percent, null);
  assert.equal(claudeEvents({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', unifiedWindows: { seven_day: { utilization: 0.96 } } } }).length, 2);
});

test('Codex cached input is not double counted and failure is terminal', () => {
  const events = codexEvents({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 70, output_tokens: 10 } });
  assert.deepEqual(events[0], { type: 'usage', usage: { input: 30, output: 10, cacheRead: 70, cacheWrite: 0, estimated: false } });
  assert.deepEqual(codexEvents({ type: 'turn.completed' }), [{ type: 'done' }]);
  assert.equal(codexEvents({ type: 'turn.failed', error: { message: 'quota exceeded' } })[0].type, 'error');
});

test('Codex is not told that its own read-only sandbox covers the Quotient tools', () => {
  const args = codexArgs({ model: 'gpt', prompt: 'hello', instructions: 'safe', cwd: '/projects/app', isolatedHome: '/sessions/200001', mcpUrl: 'http://localhost/tools', mcpToken: 'cap', role: 'worker', signal: new AbortController().signal });
  // Its own tools stay restricted; only the text about it is left out.
  for (const flag of ['sandbox_mode="read-only"', 'approval_policy="never"', 'include_permissions_instructions=false', 'include_environment_context=false']) assert.equal(args[args.indexOf(flag) - 1], '-c', flag);
  const text = codexContext({ cwd: '/projects/app', toolNames: ['exec'] }, new Date('2026-12-29T12:00:00Z'));
  assert.match(text, /working directory is \/projects\/app\. Today is 2026-12-\d\d \(/);
  assert.match(text, /do not report the workspace as read-only unless a Quotient tool refused/);
  assert.doesNotMatch(codexContext({ cwd: '/projects/app', toolNames: [] }), /MCP tools/);
  assert.equal(codexContext({ cwd: '/projects/app', generateImage: true }), '');
});

test('provider flags disable native shell, subagents, ambient settings and API keys', () => {
  const request = { model: 'opus', prompt: 'hello', instructions: 'safe', cwd: '/projects', sessionId: 'id', isolatedHome: '/sessions/200001', mcpUrl: 'http://localhost/tools', mcpToken: 'cap', role: 'worker' as const, signal: new AbortController().signal };
  const args = claudeArgs(request);
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep,NotebookEdit,WebFetch,WebSearch');
  assert.doesNotMatch(args[args.indexOf('--disallowedTools') + 1], /Web/);
  assert.match(args[args.indexOf('--allowedTools') + 1], /WebFetch,WebSearch/);
  assert.ok(args.includes('--restricted')); assert.ok(args.includes('dontAsk'));
  assert.throws(() => claudeArgs({ ...request, isolatedHome: undefined }), /isolated/);
  assert.doesNotMatch(args[args.indexOf('--disallowedTools') + 1], /Read|Write|Edit/);
  assert.ok(args.includes('--strict-mcp-config')); assert.ok(args.includes('--resume'));
  assert.match(args[args.indexOf('--disallowedTools') + 1], /Agent/);
  const sessionId = 'c1102cda-408a-45ba-a980-dfed165c6c05';
  const codex = codexArgs({ ...request, sessionId });
  assert.deepEqual(codex.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(codex.slice(-2), [sessionId, '-']);
  assert.ok(codex.includes('features.shell_tool=false'));
  assert.ok(codex.includes('web_search="live"'));
  assert.ok(codex.includes('features.image_generation=false'));
  const picture = codexArgs({ ...request, sessionId: undefined, mcpToken: '', generateImage: true });
  assert.ok(picture.includes('features.image_generation=true')); assert.ok(picture.includes('web_search="disabled"'));
  assert.ok(!picture.some(arg => arg.includes('mcp_servers')));
  assert.ok(codex.includes('mcp_servers.quotient.url="http://localhost/codex-tools"'));
  assert.ok(codex.includes('mcp_servers.quotient.default_tools_approval_mode="approve"'));
  // A Claude hook that times out lets the tool run, so it must outlast the hook's own request.
  assert.ok(cliToolMs > toolCallMs && toolCallMs > budgetAnswerMs);
  const hooks = JSON.parse(args[args.indexOf('--settings') + 1]!).hooks;
  assert.equal(hooks.PreToolUse[0].hooks[0].timeout, cliToolMs / 1000);
  assert.ok(!codex.includes(request.mcpToken));
  assert.throws(() => codexArgs(request), /Invalid Codex session ID/);
  assert.deepEqual(codexArgs({ ...request, sessionId, imagePaths: ['/sessions/200001/tmp/a.png'] }).slice(0, 3), ['exec', 'resume', '--image=/sessions/200001/tmp/a.png']);
  const image = { mimeType: 'image/png' as const, data: 'aGk=' }, withImage = claudeArgs({ ...request, images: [image] });
  assert.ok(!args.includes('--input-format')); assert.equal(withImage[withImage.indexOf('--input-format') + 1], 'stream-json');
  assert.deepEqual(JSON.parse(userMessage({ ...request, images: [image] })).message.content, [
    { type: 'text', text: 'hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } },
  ]);
  process.env.QUOTIENT_TOKEN = 'secret'; process.env.ANTHROPIC_API_KEY = 'secret';
  assert.equal(providerEnv().QUOTIENT_TOKEN, undefined); assert.equal(providerEnv().ANTHROPIC_API_KEY, undefined);
  delete process.env.QUOTIENT_TOKEN; delete process.env.ANTHROPIC_API_KEY;
});

test('Qoder native usage view preserves real pools and keeps plan expiration separate from resets', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  const text = '\x1b[2KQoder CLI · Usage\r\nPlan Expires At: Jan 6, 2027, 16:00:00 GMT+0\r\nPlan Credits Used: 2,000/2,000\r\nAdd-on Credits Used: 0/1,800\r\nOrg Resource Package: N/A\r\n';
  const result = qoderUsage(text, now);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.credits.plan, { used: 2000, total: 2000, remaining: 0 });
  assert.deepEqual(result.credits.add_on, { used: 0, total: 1800, remaining: 1800 });
  assert.equal(result.credits.organization, undefined);
  assert.equal(result.windows[0].percent, 100);
  assert.equal(result.windows[1].percent, 0);
  assert.equal(result.planExpiresAt, Date.parse('2027-01-06T16:00:00Z'));
  assert.ok(result.windows.every(q => q.resetsAt === null));
  assert.equal(qoderUsage('Plan Credits Used: N/A').status, 'unavailable');
  assert.equal(qoderUsage('Plan Credits Used: 0/0').windows[0].percent, null);
});

test('Kimi subscription windows use ratios, not token totals or guessed K3 quotas', () => {
  const result = kimiUsage({ code: 0, data: { kind: 'ok', quota: { usages: {
    limit5h: { usedRatio: 0, resetAt: '2027-01-01T00:00:00Z' },
    limit7d: { usedRatio: '0.75' }, monthTotal: {}, monthCode: { usedRatio: 1.02 },
  }, extraUsage: { balanceCents: 0, totalCents: '100', currency: 'USD', secret: 'private' } } } });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.windows.map(q => q.percent), [0, 75, null, 102]);
  assert.equal(result.windows[3].limited, true);
  assert.deepEqual(result.credits.booster_wallet_cents, { remaining: 0, total: 100, used: null });
  assert.doesNotMatch(JSON.stringify(result), /private|secret|USD|K3/);
  assert.equal(kimiUsage({ code: 0, data: { kind: 'ok', quota: { usages: { limit5h: { usedRatio: '', resetAt: 'invalid' } } } } }).windows[0].percent, null);
  assert.equal(kimiUsage({ code: 0, data: { kind: 'ok', quota: { usages: { limit5h: { usedRatio: 0.8, resetAt: '2020-01-01T00:00:00Z' } } } } }).windows[0].percent, null);
  assert.equal(kimiUsage({ code: 0, data: { kind: 'error', message: 'private-token' } }).status, 'unavailable');
  assert.equal(kimiUsage({ code: 0, data: { kind: 'ok', quota: {} } }).status, 'unavailable');
});

test('native ready messages reject external origins and credential-bearing URLs', () => {
  const token = 'local-ephemeral-token-12345';
  assert.equal(kimiReady({ origin: 'http://127.0.0.1:12345', token }).origin.port, '12345');
  for (const origin of ['http://127.0.0.1:0', 'http://localhost:12345', 'https://127.0.0.1:12345', 'http://example.com:12345', 'http://user@127.0.0.1:12345', 'http://127.0.0.1:12345/path']) assert.throws(() => kimiReady({ origin, token }));
  assert.throws(() => kimiReady({ origin: 'http://127.0.0.1:12345', token: 'bad\nheader' }));
});

test('subscription snapshots persist separately from model tokens and expire windows', t => {
  const path = temp(t); let store = new Store(path);
  const result = kimiUsage({ code: 0, data: { kind: 'ok', quota: { usages: { limit5h: { usedRatio: 1, resetAt: '2027-01-01T00:00:00Z' } } } } });
  store.subscriptionUsage(result); store.close(); store = new Store(path);
  t.after(() => store.close());
  assert.equal(store.subscriptionUsages().length, 1);
  assert.equal(store.quotas()[0].percent, 100);
  assert.equal(store.subscriptionUsages(Date.parse('2027-01-02T00:00:00Z'))[0].windows[0].percent, null);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM calls').get()?.n, 0);
});

test('Claude replies streamed one block per event keep every block and count usage once', () => {
  const seen = new Set<string>(), usage = { input_tokens: 10, output_tokens: 4 };
  const block = (content: unknown[]) => ({ type: 'assistant', message: { id: 'msg_1', content, usage } });
  const events = [block([{ type: 'thinking', thinking: 'plan' }]), block([{ type: 'text', text: 'Asking the workers' }]),
    block([{ type: 'text', text: 'Asking the workers' }]), block([{ type: 'tool_use', name: 'start_worker', input: {} }])]
    .flatMap(event => { const kept = assistantBlock(event, seen); return kept ? claudeEvents(kept) : []; });
  assert.deepEqual(events.map(event => event.type), ['usage', 'text', 'tool']);
  assert.equal(events.filter(event => event.type === 'text').length, 1);
});

test('turn budgets count cache reads at a tenth, since every agent step re-reads the cached context', () => {
  assert.equal(budgetUsage({ ...emptyUsage(), input: 1000, output: 500, cacheWrite: 200, cacheRead: 1_000_000 }), 101_700);
});
