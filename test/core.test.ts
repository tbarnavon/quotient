import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store, QuotaNotes } from '../src/store.js';
import { emptyUsage } from '../src/types.js';
import { qoderUsage, kimiUsage, kimiReady } from '../src/usage-lookup.js';
import { claudeEvents, codexEvents, quotaEvent, claudeArgs, codexArgs, providerEnv } from '../src/providers.js';

function temp(t: any): string { const dir = mkdtempSync(join(tmpdir(), 'quotient-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('configuration enforces serial, known models, strict keys and workspace roots', () => {
  const base = { workspace_roots: ['/projects'] };
  assert.equal(configSchema.parse(base).orchestrator.parallelism.max_workers, 1);
  assert.equal(configSchema.parse({ ...base, orchestrator: { parallelism: { enabled: true, max_workers: 2, native_subagents: false } } }).orchestrator.parallelism.max_workers, 2);
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { parallelism: { enabled: true, max_workers: 11, native_subagents: false } } }));
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { parallelism: { enabled: true, max_workers: 2, native_subagents: true } } }));
  assert.throws(() => configSchema.parse({ ...base, orchestrator: { model: 'missing' } }));
  assert.throws(() => configSchema.parse({ workspace_roots: ['relative'] }));
  assert.throws(() => configSchema.parse({ ...base, arbitrary: true }));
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

test('expired quota becomes unknown; thresholds are merged and reset-aware', t => {
  const store = new Store(temp(t)); t.after(() => store.close());
  const q = { subscription: 'claude', window: 'five_hour', percent: 52, resetsAt: Date.now() + 100000, limited: false, source: 'cli' };
  store.quota(q); assert.equal(store.quotas()[0].percent, 52);
  assert.equal(store.quotas(Date.now() + 200000)[0].percent, null);
  const notes = new QuotaNotes(5);
  notes.update(q); assert.match(notes.take(), /52.0%/);
  notes.update({ ...q, percent: 54 }); assert.equal(notes.take(), '');
  notes.update({ ...q, percent: 56 }); notes.update({ ...q, percent: 76 });
  const note = notes.take(); assert.match(note, /76.0%/); assert.doesNotMatch(note, /56.0%/);
  notes.update({ ...q, percent: 1, resetsAt: q.resetsAt + 1000 }); assert.match(notes.take(), /1.0%/);
  notes.update({ ...q, percent: null, limited: true }); assert.match(notes.take(), /unknown \(limited/);
  store.quota({ ...q, window: 'unknown', percent: null, limited: true, source: 'cli_error' });
  assert.ok(store.quotas().some(q => q.window === 'unknown' && q.limited));
  store.quota({ ...q, percent: 10 });
  assert.ok(store.quotas().some(q => q.window === 'unknown' && !q.limited));
});

test('Claude events normalize tools, cached tokens and is_error despite success subtype', () => {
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
  assert.equal(codexEvents({ type: 'turn.failed', error: { message: 'quota exceeded' } })[0].type, 'error');
});

test('provider flags disable native shell, subagents, ambient settings and API keys', () => {
  const request = { model: 'opus', prompt: 'hello', instructions: 'safe', cwd: '/projects', sessionId: 'id', isolatedHome: '/sessions/200001', mcpUrl: 'http://localhost/tools', mcpToken: 'cap', role: 'worker' as const, signal: new AbortController().signal };
  const args = claudeArgs(request);
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep,NotebookEdit');
  assert.ok(args.includes('--restricted')); assert.ok(args.includes('dontAsk'));
  assert.throws(() => claudeArgs({ ...request, isolatedHome: undefined }), /isolated/);
  assert.doesNotMatch(args[args.indexOf('--disallowedTools') + 1], /Read|Write|Edit/);
  assert.ok(args.includes('--strict-mcp-config')); assert.ok(args.includes('--resume'));
  assert.match(args[args.indexOf('--disallowedTools') + 1], /Agent/);
  assert.match(codexArgs(request).join(' '), /features.shell_tool=false/);
  process.env.QUOTIENT_TOKEN = 'secret'; process.env.ANTHROPIC_API_KEY = 'secret';
  assert.equal(providerEnv().QUOTIENT_TOKEN, undefined); assert.equal(providerEnv().ANTHROPIC_API_KEY, undefined);
  delete process.env.QUOTIENT_TOKEN; delete process.env.ANTHROPIC_API_KEY;
});

test('Qoder native usage view preserves real pools, unknowns and expired resets', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  const text = '\x1b[2KQoder CLI · Usage\r\nPlan Expires At: Jan 6, 2027, 16:00:00 GMT+0\r\nPlan Credits Used: 2,000/2,000\r\nAdd-on Credits Used: 0/1,800\r\nOrg Resource Package: N/A\r\n';
  const result = qoderUsage(text, now);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.credits.plan, { used: 2000, total: 2000, remaining: 0 });
  assert.deepEqual(result.credits.add_on, { used: 0, total: 1800, remaining: 1800 });
  assert.equal(result.credits.organization, undefined);
  assert.equal(result.windows[0].percent, 100);
  assert.equal(result.windows[1].percent, 0);
  assert.equal(result.windows[0].resetsAt, Date.parse('2027-01-06T16:00:00Z'));
  assert.equal(qoderUsage(text, Date.parse('2027-01-07T00:00:00Z')).windows[0].percent, null);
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
