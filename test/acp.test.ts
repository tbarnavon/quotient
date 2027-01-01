import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { AcpBridge } from '../src/acp.js';
import { approvalView, toolKind, toolTitle, workerStats, workerTitle } from '../src/worker-view.js';
import { configSchema } from '../src/config.js';
import { apiServer, listen } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { configureFork, forkEnvironment, readBridgeConnection } from '../src/t3.js';
import { orchestratorSelection, type Provider, type RunRequest, type ProviderEvent } from '../src/types.js';

const token = 'not-a-real-secret-for-acp-tests-123456789';
async function fixture(t: TestContext, scope?: 'orchestrator' | 'claude', qoder?: Provider['listModels']) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-acp-')), path = join(root, 'project'); mkdirSync(path); const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [path] }); let engine: Orchestrator;
  const resetAt = Date.now() + 60_000;
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (r: RunRequest): AsyncGenerator<ProviderEvent> {
      yield { type: 'session', id: 'provider-session' };
      if (r.prompt.includes('save inventory') && r.prompt.includes('Saved worker evidence:')) {
        assert.match(r.prompt, /inventory result/);
        assert.match(r.prompt, /Client continuation context:[\s\S]*T3 runtime instructions/);
        yield { type: 'text', text: 'continued from inventory' };
        yield { type: 'done' }; return;
      }
      if (r.role === 'worker' && r.prompt.includes('save inventory')) {
        if (r.model === 'sonnet') yield { type: 'error', message: 'worker quota', rateLimited: true, resetAt };
        else yield { type: 'text', text: 'inventory result' };
        yield { type: 'done' }; return;
      }
      if (r.role === 'orchestrator' && r.prompt.includes('save inventory')) {
        await assert.rejects(engine.tool(r.mcpToken, 'pause_for_quota', { model: 'claude-haiku', reason: 'Too early' }), /no observed quota block/);
        for (const model of ['claude-haiku', 'claude-sonnet']) {
          const worker = await engine.tool(r.mcpToken, 'start_worker', { model, task: 'inventory', context: '' }) as { id: string };
          await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
        }
        await engine.tool(r.mcpToken, 'pause_for_quota', { model: 'claude-sonnet', reason: 'Wait for the validation model.' });
        yield { type: 'done' }; return;
      }
      if (r.prompt.includes('big context')) {
        const lost = r.prompt.includes('lost');
        yield { type: 'usage', scope: 'request', usage: { input: 0, output: 1, cacheRead: lost ? 0 : 30_000, cacheWrite: lost ? 30_000 : 0, estimated: false } };
      }
      if (r.prompt.includes('odd tool')) {
        yield { type: 'tool', name: 'mcp__quotient__report_bug', input: {}, call: 'bug' };
        await engine.tool(r.mcpToken, 'report_bug', { summary: 'Output was empty', details: 'Expected text.', tool: 'exec' });
        yield { type: 'tool_result', call: 'bug', error: false };
      }
      if (r.prompt.includes('parallel tools')) {
        for (const call of ['mcp__quotient__wait_worker', 'slow', 'broken', 'unanswered']) yield { type: 'tool', name: call, input: {}, call };
        yield { type: 'tool_result', call: 'mcp__quotient__wait_worker', error: false };
        yield { type: 'tool_result', call: 'broken', error: true, detail: 'HTTP 403 Forbidden' };
        yield { type: 'tool_result', call: 'slow', error: false };
      }
      if (r.prompt.includes('wait')) {
        yield { type: 'text', text: 'waiting' };
        await new Promise<void>(resolve => r.signal.addEventListener('abort', () => resolve(), { once: true })); r.signal.throwIfAborted();
      }
      if (r.role === 'orchestrator' && r.prompt.includes('delegate')) {
        const worker = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'inspect', context: 'fixture', reason: 'Ask for an independent inspection.' }) as { id: string };
        await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
      }
      if (r.prompt.includes('permission')) {
        await engine.nativeTool(r.mcpToken, { phase: 'before', id: 'write', name: 'Write', path: 'new.txt' });
        await engine.nativeTool(r.mcpToken, { phase: 'after', id: 'write', name: 'Write', path: 'new.txt' });
      }
      if (r.prompt.trim() === 'fail') { yield { type: 'error', message: 'quota exceeded', rateLimited: true }; }
      else if (r.prompt.trim().endsWith('expired login')) { yield { type: 'error', message: 'OAuth token has expired. Please run /login' }; }
      else if (r.prompt.trim().endsWith('timed quota')) {
        yield { type: 'quota', quota: { subscription: 'claude', window: 'five_hour', percent: 100, resetsAt: resetAt, limited: true, source: 'cli' } };
        yield { type: 'error', message: 'provider request rejected' };
      }
      else yield { type: 'text', text: r.role === 'worker' ? 'worker result' : `answer ${r.model}` };
      if (r.prompt.includes('measured') || (r.role === 'orchestrator' && r.prompt.includes('routing summary'))) yield { type: 'usage', usage: { input: 10, output: 3, cacheRead: 4, cacheWrite: 2, estimated: false } };
      yield { type: 'done' };
    },
  };
  engine = new Orchestrator(config, store, { claude: provider, ...(qoder ? { qoder: { ...provider, listModels: qoder } } : {}) }, {
    create: async () => { throw new Error('No sandbox tools expected'); }, exec: async () => { throw new Error('No execution expected'); }, stop: async () => {},
  }); engine.taskListRequired = false;
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(root, { recursive: true, force: true }); });
  const messages: any[] = []; let next = 0;
  const bridge = new AcpBridge(config, url, token, m => messages.push(m), scope);
  const call = async (method: string, params: unknown) => { const id = ++next; await bridge.dispatch({ jsonrpc: '2.0', id, method, params }); return messages.find(m => m.id === id); };
  await call('initialize', { protocolVersion: 2 });
  const opened = await call('session/new', { cwd: path, mcpServers: [{ command: 'never-execute-this', args: [] }] });
  assert.ok(opened.result, JSON.stringify(opened));
  return { bridge, call, messages, id: opened.result.sessionId as string, opened: opened.result, path, config, url, store, resetAt, provider, engine };
}

test('scoped ACP sessions offer Orchestrator or direct models from the explicit provider', async t => {
  const coordinator = await fixture(t, 'orchestrator');
  assert.deepEqual(coordinator.opened.models.availableModels.map((model: { modelId: string }) => model.modelId), [orchestratorSelection]);
  const blocked = await coordinator.call('session/set_model', { sessionId: coordinator.id, modelId: 'claude-opus' });
  assert.match(blocked.error.message, /unavailable for this provider/);
  const response = await coordinator.call('session/prompt', {
    sessionId: coordinator.id, prompt: [{ type: 'text', text: 'delegate' }],
  });
  assert.ok(response.result, JSON.stringify(response));
  assert.match(JSON.stringify(coordinator.messages), /Ask for an independent inspection/);

  const claude = await fixture(t, 'claude');
  assert.equal(claude.opened.models.currentModelId, 'claude-opus');
  assert.deepEqual(claude.opened.models.availableModels.map((model: { modelId: string }) => model.modelId),
    ['claude-opus', 'claude-sonnet', 'claude-haiku']);
  const direct = await claude.call('session/set_model', { sessionId: claude.id, modelId: 'claude-haiku' });
  assert.deepEqual(direct.result, {});
});

test('app model registration is authenticated, idempotent and available to Orchestrator', async t => {
  const f = await fixture(t, 'orchestrator');
  const url = `${f.url}/settings/native-provider`;
  const input = { provider: 'claude', model: 'new-app-model' };
  const body = JSON.stringify(input);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  let quotaReads = 0;
  f.provider.readLimits = async () => {
    quotaReads++;
    return [{ subscription: 'claude', window: 'five_hour', percent: 42, resetsAt: null, limited: false, source: 'native_usage' }];
  };
  assert.equal((await fetch(url, { method: 'POST', body })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ provider: 'generic-acp' }) })).status, 400);
  const response = await fetch(url, { method: 'POST', headers, body });
  assert.equal(response.status, 200);
  assert.equal(quotaReads, 0);
  const catalog = await response.json() as { models: { id: string; name?: string; provider: string }[] };
  const added = catalog.models.find(model => model.name === input.model);
  assert.ok(added);
  assert.equal(added.provider, 'claude');
  assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 200);
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...input, readUsage: true }) });
  await f.engine.refreshNativeLimits('claude');
  assert.equal(quotaReads, 1);
  assert.ok(f.engine.catalog().quotas.some(quota => quota.window === 'five_hour' && quota.percent === 42));
  const reloaded = new Store(join(f.path, '..', 'state'));
  try { assert.equal((reloaded.nativeModels() as unknown[]).length, 1); }
  finally { reloaded.close(); }
  assert.equal((await fetch(`${f.url}/settings/orchestrator`, { method: 'PATCH', headers, body: JSON.stringify({ model: added.id }) })).status, 200);
  const prompt = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'model from the app' }] });
  assert.ok(prompt.result, JSON.stringify(prompt));
  assert.match(JSON.stringify(f.messages), /answer new-app-model/);
});

test('discovers exact provider models once and offers them in ACP without changing older selections', async t => {
  const f = await fixture(t, 'claude');
  let probes = 0;
  f.provider.listModels = async () => {
    probes++;
    return [
      { model: 'claude-opus-5-5', name: 'Opus 5.5', relative_cost: 3 },
      { model: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
      { model: 'claude-haiku-5-5', name: 'Haiku 5.5', relative_cost: 0.3 },
    ];
  };
  const register = () => fetch(`${f.url}/settings/native-provider`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'claude' }),
  });
  const responses = await Promise.all([register(), register()]);
  assert.equal(probes, 1);
  for (const response of responses) assert.equal(response.status, 200);
  const catalog = await responses[0].json() as { models: Array<{ id: string; name: string; model: string }> };
  await responses[1].body?.cancel();
  const exact = catalog.models.find(model => model.model === 'claude-opus-5-5');
  assert.ok(exact);
  assert.equal(exact.name, 'Opus 5.5');
  assert.ok(catalog.models.every(model => !['opus', 'sonnet', 'haiku'].includes(model.model)));
  assert.ok(f.config.models.every(model => !['opus', 'sonnet', 'haiku'].includes(model.model)));
  const opened = await f.call('session/new', { cwd: f.path, mcpServers: [] });
  assert.notEqual(opened.result.models.currentModelId, 'claude-opus');
  assert.ok(opened.result.models.availableModels.some((model: { modelId: string }) => model.modelId === exact.id));
  assert.ok(!opened.result.models.availableModels.some((model: { modelId: string }) => model.modelId === 'claude-opus'));
  assert.equal(f.store.chat(f.id)?.model, 'claude-opus');
  const resumed = await f.call('session/load', { sessionId: f.id, cwd: f.path, mcpServers: [] });
  assert.equal(resumed.result.models.currentModelId, exact.id);
  assert.deepEqual((await f.call('session/set_model', { sessionId: f.id, modelId: exact.id })).result, {});
  await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'exact model' }] });
  assert.match(JSON.stringify(f.messages), /answer claude-opus-5-5/);
});

test('slow native discovery leaves a catalog available while the probe completes', async t => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, 'orchestrator', async () => {
    await pending;
    return [{ model: 'auto', name: 'Auto' }];
  });
  t.after(release);
  try {
    await f.engine.registerNativeProvider('qoder', undefined, 1);
    assert.deepEqual(f.engine.catalog().pendingNativeModels, ['qoder']);
    assert.ok(!f.engine.catalog().models.some(model => model.provider === 'qoder'));
    release();
    await f.engine.registerNativeProvider('qoder');
    assert.deepEqual(f.engine.catalog().pendingNativeModels, []);
    assert.ok(f.engine.catalog().models.some(model => model.name === 'Auto'));
  } finally { release(); }
});

test('Qoder model titles track native rate changes without changing model IDs', async t => {
  let creditMultiplier = 0.3;
  const f = await fixture(t, 'orchestrator', async () => [{ model: 'efficient', name: 'Efficient', creditMultiplier }]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await f.engine.registerNativeProvider('qoder');
  const first = f.engine.catalog().models.find(model => model.name === 'Efficient · 0.3×');
  assert.ok(first);
  creditMultiplier = 0;
  t.mock.timers.tick(599_999);
  await f.engine.registerNativeProvider('qoder');
  assert.equal(f.engine.catalog().models.find(model => model.id === first.id)?.name, 'Efficient · 0.3×');
  t.mock.timers.tick(1);
  await f.engine.registerNativeProvider('qoder');
  const changed = f.engine.catalog().models.find(model => model.id === first.id);
  assert.equal(changed?.name, 'Efficient · 0×');
  assert.deepEqual(f.store.qoderRateSnapshot(), {
    observedAt: Date.now(),
    rates: [['efficient', 0]],
  });
});

test('ACP quota failures carry the provider reset time and keep the session for resume', async t => {
  const f = await fixture(t);
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'timed quota' }] });
  assert.deepEqual(response.error.data.quotient, { status: 'quota_hit', resetAt: new Date(f.resetAt).toISOString() });
  assert.equal(f.store.chat(f.id)?.session_id, 'provider-session');
  assert.ok(f.store.quotas().some(q => q.window === 'unknown' && q.limited));
  assert.ok(f.store.quotas(f.resetAt).every(q => !q.limited));
});

test('usage dashboard requires authentication and reports persisted Orchestrator attempts', async t => {
  const f = await fixture(t);
  await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'measured' }] });
  const url = `${f.url}/usage/dashboard`;
  const unauthorized = await fetch(url);
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
  const response = await fetch(`${url}?to=${Date.now() + 1}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const report = await response.json() as { modes: { runs: number; completed: number; measuredTokens: number }[] };
  assert.equal(report.modes[0].runs, 1);
  assert.equal(report.modes[0].completed, 1);
  assert.equal(report.modes[0].measuredTokens, 19);

  const usage = `${f.url}/usage/records`, headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(`${usage}?from=0&to=1`)).status, 401);
  assert.equal((await fetch(`${usage}?from=2&to=1`, { headers })).status, 400);
  const read = async (from: number, to: number) => await (await fetch(`${usage}?from=${from}&to=${to}`, { headers })).json() as
    { source: string; records: { provider: string; model: string; session: string; ts: number; input: number; output: number; cacheRead: number; cacheWrite: number }[] };
  const recorded = await read(0, Date.now() + 1);
  const [call] = recorded.records;
  assert.equal(recorded.records.length, 1);
  assert.equal(call.input + call.output + call.cacheRead + call.cacheWrite, 19);
  assert.equal(call.session, f.id);
  assert.deepEqual((await read(0, call.ts)).records, [], 'the window end is exclusive');
  const conversation = f.store.db.prepare('SELECT conversation_id AS id FROM calls').get()!.id as string;
  const quarter = Math.floor(call.ts / 900_000) * 900_000 - 900_000;
  const add = f.store.db.prepare("INSERT INTO calls VALUES(?,?,?,1,10,1,0,0,?,'ok',NULL,NULL)");
  add.run('a', conversation, quarter, 0); add.run('b', conversation, quarter + 899_999, 1); add.run('c', conversation, quarter - 1, 0);
  const grouped = await read(0, Date.now() + 1);
  assert.equal(grouped.source, recorded.source);
  assert.deepEqual(grouped.records.map(row => row.input), [10, 20, call.input], 'calls are summed within one quarter hour only');

  const projects = `${f.url}/project-usage`;
  assert.equal((await fetch(`${projects}?from=0&to=1`)).status, 401);
  assert.equal((await fetch(`${projects}?from=0&to=1`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${projects}?from=2&to=1`, { headers })).status, 400);
  const byProject = await (await fetch(`${projects}?from=0&to=${Date.now() + 1}`, { headers })).json() as { source: string; rows: { workspace: string | null; input: number }[] };
  assert.equal(byProject.source, recorded.source);
  assert.deepEqual(byProject.rows.map(row => [row.workspace, row.input]), [[f.store.chat(f.id)!.workspace, call.input + 30]]);
});

test('ACP resumes a saved Orchestrator run with completed worker evidence and updates one activity row', async t => {
  const f = await fixture(t);
  const start = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'save inventory' }] });
  assert.deepEqual(start.error.data.quotient, { status: 'quota_hit', resetAt: new Date(f.resetAt).toISOString() });
  const [paused] = f.store.orchestratorRuns(f.id);
  assert.deepEqual(paused.workers.map(worker => worker.status), ['ok', 'quota_hit']);
  const toolCallId = `quotient-run:${paused.id}`;
  const frames = f.messages.map(message => message.params?.update).filter(update => update?.toolCallId === toolCallId);
  assert.equal(frames[0].sessionUpdate, 'tool_call');
  assert.ok(frames.some(update => /queued/.test(update.rawOutput)));
  assert.ok(frames.some(update => /running/.test(update.rawOutput)));
  assert.match(frames.at(-1).rawOutput, /Wait for the validation model/);
  assert.ok(frames.slice(1).every(update => update.sessionUpdate === 'tool_call_update'));
  f.store.quota({ subscription: 'claude', window: 'unknown', percent: 0, resetsAt: null, limited: false, source: 'cli' });
  const completed = await f.call('session/prompt', {
    sessionId: f.id, _meta: { 'quotient/resumeRun': true },
    prompt: [{ type: 'text', text: 'Continue where you left off.' }, { type: 'text', text: 'T3 runtime instructions' }],
  });
  assert.equal(completed.result.stopReason, 'end_turn');
  const runs = f.store.orchestratorRuns(f.id);
  assert.equal(runs[1].resumedFrom, paused.id);
  assert.equal(runs[1].rootId, paused.id);
  assert.deepEqual(runs[1].workers, []);
  const index = f.messages.length;
  await f.call('session/load', { sessionId: f.id, cwd: f.path, mcpServers: [] });
  const loaded = f.messages.slice(index).map(message => message.params?.update).find(update => update?.toolCallId === toolCallId);
  assert.equal(loaded.rawOutput, frames.at(-1).rawOutput);
});

test('the bridge passes T3’s history excerpt to the core beside the prompt', async t => {
  const f = await fixture(t);
  const seen: unknown[][] = [], turn = f.engine.turn.bind(f.engine);
  f.engine.turn = (...args) => { seen.push([args[1], args[11]]); return turn(...args); };
  const excerpt = 'Context handoff (full_thread_summary):\nearlier', text = `${excerpt}\n\nUser message:\nnow`;
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text }], _meta: { 'quotient/handoffExcerpt': excerpt } });
  assert.ok(response.result, JSON.stringify(response));
  assert.deepEqual(seen, [[text, excerpt]]);
});

test('ACP sessions, model selection and persistent history use the core API', async t => {
  const f = await fixture(t);
  f.config.models.push({ id: 'unavailable-model', provider: 'codex', model: 'native', relative_cost: 1 });
  const second = await f.call('session/new', { cwd: f.path, mcpServers: [] });
  assert.ok(!second.result.models.availableModels.some((model: { modelId: string }) => model.modelId === 'unavailable-model'));
  assert.equal((await f.call('session/set_model', { sessionId: f.id, modelId: 'unavailable-model' })).error.code, -32602);
  assert.equal((await f.call('session/set_model', { sessionId: f.id, modelId: 'claude-haiku' })).result && f.store.chat(f.id)?.model, 'claude-haiku');
  assert.equal((await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'hello' }] })).result.stopReason, 'end_turn');
  assert.ok(f.messages.some(m => m.params?.update.content?.text === 'answer haiku'));
  assert.equal((await f.call('session/set_model', { sessionId: f.id, modelId: 'missing' })).error.code, -32602);
  const messages: any[] = []; const bridge = new AcpBridge(f.config, f.url, token, m => messages.push(m));
  await bridge.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  await bridge.dispatch({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: f.id, cwd: f.path, mcpServers: [] } });
  assert.equal(messages.find(m => m.id === 2).result.models.currentModelId, 'claude-haiku');
  assert.ok(messages.some(m => m.params?.update.sessionUpdate === 'user_message_chunk' && m.params.update.content.text === 'hello'));
  assert.ok(messages.some(m => m.params?.update.content?.text === 'answer haiku'));
});

test('ACP shows a stable Orchestrator summary with routing and usage in live and loaded turns', async t => {
  const f = await fixture(t);
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'delegate routing summary' }] });
  assert.equal(response.result.stopReason, 'end_turn');
  const summary = (messages: typeof f.messages) => messages.filter(message => message.params?.update.title === 'Orchestrator summary');
  const [live] = summary(f.messages);
  assert.equal(summary(f.messages).length, 1);
  assert.equal(live.params.update.status, 'completed');
  assert.match(live.params.update.rawOutput, /Coordinator: claude-opus .*19 tokens/);
  assert.match(live.params.update.rawOutput, /claude-haiku .*\d+ estimated/);
  assert.match(live.params.update.rawOutput, /Reason: Ask for an independent inspection\./);
  assert.ok(f.messages.indexOf(live) < f.messages.indexOf(response));
  const replay: typeof f.messages = [];
  const resumed = new AcpBridge(f.config, f.url, token, message => replay.push(message));
  await resumed.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  await resumed.dispatch({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: f.id, cwd: f.path, mcpServers: [] } });
  assert.ok(replay.find(message => message.id === 2)?.result);
  assert.deepEqual(summary(replay).map(frame => frame.params.update), [live.params.update]);
  await f.call('session/set_model', { sessionId: f.id, modelId: 'claude-sonnet' });
  await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'direct' }] });
  assert.equal(summary(f.messages).length, 1);
});

test('ACP exposes Orchestrator as the default and Fast only with parallel workers enabled', async t => {
  const f = await fixture(t);
  assert.equal(f.store.chat(f.id)?.model, orchestratorSelection);
  const choose = (value: string) => f.call('session/set_config_option', { sessionId: f.id, configId: 'orchestrator-mode', value });
  assert.equal((await choose('fast')).error.code, -32602);
  const efficient = (await choose('efficient')).result.configOptions.find((option: { id: string }) => option.id === 'orchestrator-mode');
  assert.equal(efficient.currentValue, 'efficient');
  assert.deepEqual(efficient.options.map((option: { value: string }) => option.value), ['efficient']);
  f.config.orchestrator.parallelism.enabled = true;
  f.config.orchestrator.parallelism.max_workers = 2;
  assert.ok((await choose('fast')).result);
  assert.equal(f.store.chat(f.id)?.orchestrator_mode, 'fast');
  const direct = await f.call('session/set_config_option', { sessionId: f.id, configId: 'model', value: 'claude-haiku' });
  assert.ok(!direct.result.configOptions.some((option: { id: string }) => option.id === 'orchestrator-mode'));
  assert.equal((await choose('fast')).error.code, -32602);
});

test('the authenticated Orchestrator model setting affects subsequent Orchestrator turns, not direct selections', async t => {
  const f = await fixture(t);
  const update = (model: string, credential?: string) => fetch(`${f.url}/settings/orchestrator`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
    body: JSON.stringify({ model }),
  });
  assert.equal((await update('claude-haiku')).status, 401);
  assert.equal((await update(orchestratorSelection, token)).status, 400);
  assert.deepEqual(await (await update('claude-haiku', token)).json(), { model: 'claude-haiku' });
  assert.equal(f.store.orchestratorModel(), 'claude-haiku');
  const prompt = () => f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'hello' }] });
  assert.equal((await prompt()).result.stopReason, 'end_turn');
  assert.ok(f.messages.some(message => message.params?.update.content?.text === 'answer haiku'));
  await f.call('session/set_model', { sessionId: f.id, modelId: 'claude-sonnet' });
  assert.equal((await prompt()).result.stopReason, 'end_turn');
  assert.ok(f.messages.some(message => message.params?.update.content?.text === 'answer sonnet'));
});

test('worker output and role-specific done do not finish the parent ACP prompt', async t => {
  const f = await fixture(t);
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'delegate measured' }] });
  assert.equal(response.result.stopReason, 'end_turn');
  assert.deepEqual(response.result.usage, { totalTokens: 19, inputTokens: 16, outputTokens: 3, cachedReadTokens: 4, cachedWriteTokens: 2 });
  assert.ok(!f.messages.some(m => m.params?.update.sessionUpdate === 'usage_update'));
  assert.ok(f.messages.some(m => m.params?.update.sessionUpdate === 'tool_call' && /Worker/.test(m.params.update.title)));
  assert.ok(f.messages.some(m => m.params?.update.sessionUpdate === 'tool_call_update' && m.params.update.status === 'completed'));
  assert.ok(!f.messages.some(m => m.params?.update.sessionUpdate === 'agent_message_chunk' && m.params.update.content.text === 'worker result'));
  assert.ok(f.messages.findIndex(m => m.params?.update.content?.text === 'answer opus') < f.messages.indexOf(response));
});

test('tool rows show their own result, why they failed, or that the turn ended first', async t => {
  const f = await fixture(t);
  const running = f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'parallel tools then wait' }] });
  while (!f.messages.some(m => m.params?.update?.content?.text === 'waiting')) await new Promise(resolve => setTimeout(resolve, 5));
  await f.bridge.dispatch({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: f.id } });
  assert.equal((await running).result.stopReason, 'cancelled');
  const updates = f.messages.map(m => m.params?.update).filter(Boolean);
  const row = (title: string) => {
    const id = updates.find(update => update.sessionUpdate === 'tool_call' && update.title === title)!.toolCallId;
    const last = updates.filter(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === id).at(-1)!;
    return [last.status, last.rawOutput];
  };
  assert.deepEqual(row('slow'), ['completed', undefined]);
  assert.doesNotMatch(JSON.stringify(f.messages), /wait_worker/, 'waiting for a worker gets no row');
  assert.deepEqual(row('broken'), ['failed', 'HTTP 403 Forbidden']);
  assert.equal(row('unanswered')[0], 'failed'); assert.match(String(row('unanswered')[1]), /the turn ended first/);
});

test('tool calls, worker titles and totals read as plain words', () => {
  assert.equal(toolTitle('mcp__quotient__exec', { command: 'npm test\necho done' }), 'Run npm test');
  assert.equal(toolTitle('exec', { command: 'x'.repeat(200) }).length, 104);
  assert.equal(toolTitle('Read', { file_path: 'src/arena.ts' }), 'Read src/arena.ts');
  assert.equal(toolTitle('mcp__quotient__github', { args: ['pr', 'list'] }), 'Run gh pr list');
  assert.equal(toolTitle('mcp__quotient__github_git', { action: 'push', repo: 'a/b' }), 'Git push a/b');
  assert.equal(toolTitle('mcp__quotient__install_packages', { packages: ['jq', 'ffmpeg'] }), 'Install jq, ffmpeg');
  assert.equal(toolTitle('mcp__quotient__report_progress', {}), 'Report progress');
  assert.equal(toolTitle('exec', undefined), 'Run');
  for (const name of ['slow', 'mcp__other__thing', 'constructor']) assert.equal(toolTitle(name, {}), name);
  assert.equal(workerTitle(undefined, '## Port the arenas\nmore'), 'Port the arenas');
  assert.equal(workerTitle('Given', 'task'), 'Given'); assert.equal(workerTitle(undefined, undefined), 'Worker');
  assert.equal(workerStats({ tokens: 412_300, steps: 23 }), '412k tokens · 23 steps');
  assert.equal(workerStats({ tokens: 999_600, steps: 1, files: 8 }), '1.0M tokens · 1 step · 8 files changed');
  assert.equal(workerStats({ tokens: 0, steps: 2, files: 0 }), '2 steps');
});

test('exec titles name the command that matters, or what the model says it does', () => {
  const title = (command: string, description?: string) => toolTitle('exec', { command, description });
  assert.equal(title('# list files\n\nls -la'), 'Run ls -la');
  assert.equal(title('set -euo pipefail\nnpm test'), 'Run npm test');
  assert.equal(title('set -e; cd "/a b" && npm test'), 'Run npm test');
  assert.equal(title('cd /projects/x\nmake'), 'Run make');
  assert.equal(title('# only a comment\nset -e'), 'Run # only a comment');
  assert.equal(title('cd /tmp'), 'Run cd /tmp');
  assert.equal(title('settle now'), 'Run settle now');
  assert.equal(title('npm test', 'Run the tests'), 'Run the tests');
  assert.equal(title('npm test', ' '), 'Run npm test');
});

test('tool rows get the kind T3 renders well', () => {
  for (const prefix of ['', 'mcp__quotient__']) assert.equal(toolKind(`${prefix}exec`, { command: 'ls' }), 'execute');
  assert.equal(toolKind('Read', { file_path: 'a' }), 'read');
  assert.equal(toolKind('Glob', { pattern: '*' }), 'search'); assert.equal(toolKind('Grep', { pattern: 'x' }), 'search');
  assert.equal(toolKind('WebFetch', { url: 'https://example.com' }), 'fetch');
  for (const name of ['Write', 'Edit', 'NotebookEdit', 'WebSearch', 'mcp__quotient__github', 'constructor']) assert.equal(toolKind(name, { file_path: 'a', query: 'q' }), 'other');
  assert.equal(toolKind('exec', undefined), 'other');
});

test('approval requests name the operation and show all of it in words', () => {
  const tool = (operation: string, detail: unknown) => approvalView('tool', { operation, detail, mode: 'supervised' });
  const command = 'cat <<EOF\n```\nEOF';
  assert.deepEqual(tool('exec', { command }), { title: 'Run this command?', kind: 'other', text: command, content: `\`\`\`\`\n${command}\n\`\`\`\`` });
  const github = tool('github', { command: 'gh pr comment 1', repo: 'a/b', input: 'line one\nline two' });
  assert.equal(github.title, 'Run this GitHub command?');
  assert.equal(github.text, 'Run this GitHub command?\n\nCommand: gh pr comment 1\nRepo: a/b\nInput:\nline one\nline two');
  assert.equal(github.content, 'Command:\n```\ngh pr comment 1\n```\nRepo: a/b\nInput:\n```\nline one\nline two\n```');
  assert.equal(tool('git push', { repo: 'a/b', directory: '.', branch: 'main' }).title, 'Push to GitHub?');
  assert.equal(tool('git push', { repo: 'a/b', force: true }).text, 'Force push to GitHub?\n\nRepo: a/b\nForce: yes');
  assert.equal(tool('install_packages', { packages: ['jq', 'ffmpeg'], reason: 'media', project: '/p' }).text, 'Install packages?\n\nPackages: jq, ffmpeg\nReason: media\nProject: /p');
  assert.deepEqual([tool('Write', { path: 'a' }).title, tool('Write', { path: 'a' }).kind], ['Write this file?', 'edit']);
  assert.equal(approvalView('budget', { current: { max_tokens: 100, max_tool_calls: 5 }, proposed: { max_tokens: 200, max_tool_calls: 5 }, reason: 'More work' }).text,
    'Increase prompt budget?\n\nTokens per turn: 100 → 200\nTool calls per turn: 5 (unchanged)\nReason: More work');
});

test('command rows carry output and exit code, and recording the task shows only when it fails', async t => {
  const f = await fixture(t);
  f.engine.turn = (async (...args: any[]) => {
    const sink = args.find(arg => typeof arg === 'function') as (event: unknown) => void;
    const tool = (call: string, name: string, input: unknown) => sink({ type: 'tool', role: 'orchestrator', conversationId: 'c', name, input, call });
    const result = (call: string, rest: object) => sink({ type: 'tool_result', role: 'orchestrator', conversationId: 'c', call, error: false, ...rest });
    tool('ok', 'mcp__quotient__exec', { command: 'ls', description: 'List files' }); result('ok', { exec: { output: 'a', exitCode: 0, failed: false } });
    tool('bad', 'exec', { command: 'false' }); result('bad', { exec: { output: '', exitCode: 1, failed: true } });
    tool('quiet', 'mcp__quotient__record_task', { summary: 'recorded' }); result('quiet', {});
    tool('list', 'mcp__quotient__update_tasks', {}); result('list', {});
    sink({ type: 'tasks', tasks: [{ text: 'Build', status: 'completed' }, { text: 'Ship', status: 'waiting', note: 'approve it' }] });
    tool('refused', 'mcp__quotient__record_task', { summary: 'refused' }); result('refused', { error: true, detail: 'no' });
    sink({ type: 'done', status: 'ok' });
  }) as any;
  await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'go' }] });
  assert.deepEqual(f.messages.map(m => m.params?.update).find(update => update?.sessionUpdate === 'plan')?.entries, [
    { content: 'Build', priority: 'medium', status: 'completed' }, { content: 'Ship (waiting for you: approve it)', priority: 'medium', status: 'pending' }]);
  const updates = f.messages.map(m => m.params?.update).filter(update => update?.toolCallId);
  const rows = updates.filter(update => update.sessionUpdate === 'tool_call');
  assert.deepEqual(rows.map(row => [row.title, row.kind]), [['List files', 'execute'], ['Run false', 'execute'], ['Record task', 'other']]);
  assert.equal(rows[2].rawInput.summary, 'refused');
  const last = (index: number) => updates.filter(update => update.toolCallId === rows[index].toolCallId).at(-1)!;
  assert.deepEqual([last(0).status, last(0).rawOutput], ['completed', { output: 'a', exitCode: 0 }]);
  assert.deepEqual([last(1).status, last(1).rawOutput], ['failed', { output: '', exitCode: 1 }]);
  assert.deepEqual([last(2).status, last(2).rawOutput], ['failed', 'no']);
});

test('a client with worker sessions gets one card per worker and its activity in its own session', async t => {
  const f = await fixture(t), worker = '7b0e6f5e-0000-4000-8000-000000000001';
  await f.call('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } });
  f.engine.turn = (async (...args: any[]) => {
    const sink = args.find(arg => typeof arg === 'function') as (event: unknown) => void;
    const start = (call: string) => sink({ type: 'tool', role: 'orchestrator', conversationId: 'c', name: 'mcp__quotient__start_worker', input: { title: 'Port the arenas' }, call });
    start('refused'); sink({ type: 'tool_result', role: 'orchestrator', conversationId: 'c', call: 'refused', error: true, detail: 'rate-limited' });
    start('ok');
    sink({ type: 'worker_started', id: worker, model: 'claude-sonnet', model_name: 'Sonnet 5.6', title: 'Port the arenas', brief: { task: 'Port them', context: 'Three files' } });
    sink({ type: 'tool_result', role: 'orchestrator', conversationId: 'c', call: 'ok', error: false });
    sink({ type: 'text', role: 'worker', workerId: worker, text: 'Looking.' });
    sink({ type: 'tool', role: 'worker', workerId: worker, name: 'mcp__quotient__exec', input: { command: 'npm test' }, call: 'x' });
    sink({ type: 'tool_result', role: 'worker', workerId: worker, call: 'x', error: false });
    sink({ type: 'usage_total', tokens: 9, workerId: worker, worker_tokens: 412_000 });
    sink({ type: 'worker_message_queued', workerId: worker, kind: 'redirect', text: 'Run checks' });
    sink({ type: 'worker_started', id: 'other', model: 'second', brief: { task: 'Review' } });
    for (const name of ['get_worker_status', 'wait_worker']) {
      sink({ type: 'tool', role: 'orchestrator', name, call: name, input: { id: worker } });
      sink({ type: 'tool_result', role: 'orchestrator', call: name, error: false });
    }
    for (const status of ['quota_hit', 'escalated']) {
      sink({ type: 'worker_started', id: status, model: 'third', brief: { task: 'Check' } });
      sink({ type: 'worker_done', id: status, status });
    }
    sink({ type: 'worker_done', id: 'other', status: 'error', error: 'failed' });
    sink({ type: 'text', role: 'worker', workerId: worker, text: 'All ported.' });
    sink({ type: 'worker_done', id: worker, status: 'ok', summary: 'Looking.All ported.', changedFiles: ['a', 'b'], worker_tokens: 500_000 });
    sink({ type: 'worker_message_delivered', workerId: worker, kind: 'question', text: 'Which files?' });
    sink({ type: 'text', role: 'worker', workerId: worker, text: 'a and b' });
    sink({ type: 'worker_stop_requested', workerId: worker });
    sink({ type: 'worker_done', id: worker, status: 'cancelled', error: 'Worker stopped', changedFiles: [], worker_tokens: 600_000 });
    sink({ type: 'done', status: 'ok' });
  }) as any;
  const from = f.messages.length;
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'go' }] });
  assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response));
  const updates = f.messages.slice(from).filter(m => m.method === 'session/update').map(m => m.params);
  const inSession = (id: string) => updates.filter(item => item.sessionId === id).map(item => item.update);
  const cards = (id: string) => inSession(f.id).filter(update => update.toolCallId === id);
  const [first, ...later] = cards(worker);
  assert.deepEqual(inSession(f.id).flatMap(update => {
    const moment = update._meta?.['quotient/worker']?.moment;
    return moment ? [[update.toolCallId, moment.action, moment.tokens]] : [];
  }), [[worker, 'started', null], [worker, 'started', 412000], [worker, 'redirect', 412000], ['other', 'started', null],
    ['quota_hit', 'started', null], ['quota_hit', 'quota_hit', null], ['escalated', 'started', null], ['escalated', 'escalated', null],
    ['other', 'failed', null], [worker, 'finished', 500000], [`${worker}:2`, 'question', 500000],
    [`${worker}:2`, 'stop', 500000], [`${worker}:2`, 'cancelled', 600000]]);
  assert.equal(inSession(f.id).some(update => update.title === 'Run npm test' || update.rawInput?.id === worker), false);
  assert.equal(first.sessionUpdate, 'tool_call');
  assert.deepEqual(first._meta['quotient/worker'], { moment: { sequence: 0, action: 'started', model: 'Sonnet 5.6', tokens: null }, title: 'Port the arenas', model: 'Sonnet 5.6', status: 'running', progress: '0 steps', prompt: 'Port them\n\nContext\nThree files' });
  assert.equal(later.at(-1).status, 'completed');
  assert.equal(later.at(-1)._meta['quotient/worker'].result, '500k tokens · 1 step · 2 files changed\n\nAll ported.');
  const child = inSession(worker);
  assert.deepEqual(child.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => [update.messageId, update.content.text]), [[`${worker}:0`, 'Looking.'], [`${worker}:1`, 'All ported.']]);
  assert.deepEqual(child.filter(update => update.sessionUpdate !== 'agent_message_chunk').map(update => update.title ?? update.status), ['Run npm test', 'completed']);
  const followUp = cards(`${worker}:2`);
  assert.equal(followUp[0]._meta['quotient/worker'].title, 'Port the arenas · follow-up');
  assert.equal(followUp[0]._meta['quotient/worker'].prompt, 'Which files?');
  assert.equal(followUp.at(-1)._meta['quotient/worker'].status, 'cancelled');
  assert.equal(inSession(`${worker}:2`)[0].content.text, 'a and b');
  const starts = inSession(f.id).filter(update => update.title === 'Start worker Port the arenas');
  assert.equal(starts.length, 1, 'only the refused start has a row');
  assert.equal(inSession(f.id).find(update => update.toolCallId === starts[0].toolCallId && update.status === 'failed').rawOutput, 'rate-limited');
});

test('each progress report of a worker gets a row of its own in the chat', async t => {
  const f = await fixture(t), worker = '7b0e6f5e-0000-4000-8000-000000000003';
  await f.call('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } });
  f.engine.turn = (async (...args: any[]) => {
    const sink = args.find(arg => typeof arg === 'function') as (event: unknown) => void;
    sink({ type: 'progress', workerId: worker, step: 'Too early', done: '', next: '' });
    sink({ type: 'worker_started', id: worker, model: 'claude-sonnet', title: 'Port the arenas', brief: { task: 'Port them' } });
    sink({ type: 'worker_steps', workerId: worker, steps: 7 });
    sink({ type: 'progress', workerId: worker, step: 'Testing', done: 'Ported two', next: 'Port the third' });
    sink({ type: 'tool', role: 'worker', workerId: worker, name: 'mcp__quotient__exec', input: { command: 'npm test' }, call: 'x' });
    sink({ type: 'usage_total', tokens: 9, workerId: worker, worker_tokens: 5000 });
    sink({ type: 'progress', workerId: worker, step: 'Third', done: 'x'.repeat(4000), next: '' });
    sink({ type: 'worker_message_queued', workerId: worker, kind: 'redirect', text: 'Run checks' });
    sink({ type: 'worker_done', id: worker, status: 'ok' });
    sink({ type: 'done', status: 'ok' });
  }) as any;
  const from = f.messages.length;
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'go' }] });
  assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response));
  const moments = f.messages.slice(from).filter(m => m.method === 'session/update' && m.params.sessionId === f.id)
    .flatMap(m => m.params.update._meta?.['quotient/worker']?.moment ?? []);
  const rows = [...new Map(moments.map(moment => [moment.sequence, moment])).values()];
  assert.deepEqual(rows.map(row => [row.sequence, row.action, row.tokens, row.report]), [
    [0, 'started', null, undefined], [1, 'started', 5000, 'Testing\nPorted two\nNext: Port the third'],
    [2, 'started', 5000, `Third\n${'x'.repeat(600)}…`], [3, 'redirect', 5000, undefined], [4, 'finished', 5000, undefined]]);
  const cards = f.messages.slice(from).filter(m => m.method === 'session/update' && m.params.update.toolCallId === worker).map(m => m.params.update);
  assert.equal(cards[0].sessionUpdate, 'tool_call', 'progress before the start opens no row');
  assert.match(cards.at(-1)._meta['quotient/worker'].result, /8 steps/);
});

test('a resumed worker gets a card of its own, apart from the finished one', async t => {
  const f = await fixture(t), worker = '7b0e6f5e-0000-4000-8000-000000000002';
  await f.call('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } });
  f.engine.turn = (async (...args: any[]) => {
    const sink = args.find(arg => typeof arg === 'function') as (event: unknown) => void;
    const start = { type: 'worker_started', id: worker, model: 'claude-sonnet', title: 'Port the arenas', brief: { task: 'Port them' } };
    sink(start);
    sink({ type: 'worker_done', id: worker, status: 'cancelled', error: 'Worker stopped' });
    sink({ type: 'tool', role: 'orchestrator', conversationId: 'c', name: 'mcp__quotient__resume_worker', input: { id: worker }, call: 'again' });
    sink({ ...start, resumed: 1, resume: { card: worker, reason: 'restart', instruction: 'Skip the last' } });
    sink({ type: 'tool_result', role: 'orchestrator', conversationId: 'c', call: 'again', error: false });
    sink({ type: 'text', role: 'worker', workerId: worker, text: 'Carrying on.' });
    sink({ type: 'worker_done', id: worker, status: 'ok' });
    sink({ type: 'worker_message_delivered', workerId: worker, kind: 'question', text: 'Which files?' });
    sink({ type: 'worker_done', id: worker, status: 'cancelled' });
    // Two at once, each with its own earlier thread.
    sink({ ...start, resumed: 2, resume: { card: `${worker}:resumed-1:2` } });
    sink({ ...start, id: 'other', resumed: 1, resume: { card: 'other' } });
    sink({ type: 'worker_done', id: 'other', status: 'ok' });
    sink({ type: 'worker_done', id: worker, status: 'ok' });
    sink({ type: 'done', status: 'ok' });
  }) as any;
  const from = f.messages.length;
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'go' }] });
  assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response));
  const updates = f.messages.slice(from).filter(m => m.method === 'session/update').map(m => m.params);
  const card = updates.filter(item => item.sessionId === f.id && item.update.toolCallId === `${worker}:resumed-1`).map(item => item.update);
  assert.equal(card[0]._meta['quotient/worker'].title, 'Port the arenas · resumed');
  const resumes = updates.flatMap(({ update }) => update.sessionUpdate === 'tool_call' && update._meta?.['quotient/worker'] ? [[update.toolCallId, update._meta['quotient/worker'].resume]] : []);
  assert.deepEqual(resumes, [[worker, undefined], [`${worker}:resumed-1`, { card: worker, reason: 'restart', instruction: 'Skip the last' }], [`${worker}:resumed-1:2`, undefined],
    [`${worker}:resumed-2`, { card: `${worker}:resumed-1:2` }], ['other:resumed-1', { card: 'other' }]]);
  assert.equal(card.at(-1).status, 'completed');
  assert.equal(updates.find(item => item.sessionId === `${worker}:resumed-1`)?.update.content.text, 'Carrying on.');
  assert.equal(updates.some(item => item.update.title?.startsWith('Resume worker')), false, 'the card stands for the call');
});

test("a worker's changes are shown in its own session, and the decision on the tool row", async t => {
  const f = await fixture(t), worker = '7b0e6f5e-0000-4000-8000-000000000003';
  await f.call('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } });
  const changes = { id: worker, decision: 'proposed', files: [{ path: 'a.txt', kind: 'modified', additions: 1, deletions: 0 }], filesTotal: 3, patch: 'diff --git a/a.txt b/a.txt\n' };
  f.engine.turn = (async (...args: any[]) => {
    const sink = args.find(arg => typeof arg === 'function') as (event: unknown) => void;
    sink({ type: 'worker_started', id: worker, model: 'claude-sonnet', title: 'Port it', brief: { task: 'Port it' } });
    sink({ type: 'changes_proposed', id: worker, changes });
    sink({ type: 'worker_done', id: worker, status: 'ok' });
    for (const [name, decided] of [['deny_changes', { decision: 'denied', reason: 'no' }], ['accept_changes', { decision: 'conflict', conflicts: ['a.txt: line 1'] }]] as const) {
      sink({ type: 'tool', role: 'orchestrator', conversationId: 'c', name: `mcp__quotient__${name}`, input: { change_id: worker }, call: name });
      sink({ type: 'changes_decided', changes: { ...changes, ...decided } });
      sink({ type: 'tool_result', role: 'orchestrator', conversationId: 'c', call: name, error: false });
    }
    sink({ type: 'done', status: 'ok' });
  }) as any;
  const from = f.messages.length, response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'go' }] });
  assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response));
  const updates = f.messages.slice(from).filter(m => m.method === 'session/update').map(m => m.params);
  const proposed = updates.findIndex(({ update }) => update._meta?.['quotient/changes']), finished = updates.findIndex(({ update }) => update.toolCallId === worker && update.status === 'completed');
  assert.equal(updates[proposed].sessionId, worker); assert.equal(updates[proposed].update.sessionUpdate, 'tool_call'); assert.equal(updates[proposed].update.title, 'Changes: 3 files');
  assert.deepEqual(updates[proposed].update._meta['quotient/changes'], changes); assert.ok(proposed < finished, 'before the card is finished');
  const rows = updates.filter(item => item.sessionId === f.id && item.update._meta?.['quotient/changes']).map(({ update }) => [update.sessionUpdate, update.status, update._meta['quotient/changes'].decision]);
  assert.deepEqual(rows, [['tool_call_update', 'completed', 'denied'], ['tool_call_update', 'completed', 'conflict']]);
  const titles = updates.filter(item => item.sessionId === f.id && item.update.sessionUpdate === 'tool_call').map(({ update }) => update.title);
  assert.ok(titles.includes('Deny changes') && titles.includes('Accept changes'), titles.join());
});

test('ACP forwards attached images to the model and counts the ones it cannot send', async t => {
  const f = await fixture(t), seen: unknown[] = [], turn = f.engine.turn.bind(f.engine);
  f.engine.turn = async (...args) => { seen.push(args[9]); return await turn(...args); };
  const image = { type: 'image', data: 'aGk=', mimeType: 'image/png' };
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'look' }, image, { ...image, mimeType: 'image/tiff' }, { ...image, data: 'a'.repeat(5_000_004) }] });
  assert.equal(response.result.stopReason, 'end_turn');
  assert.deepEqual(seen, [{ images: [{ mimeType: 'image/png', data: 'aGk=' }], omitted: 2 }]);
});

test('ACP copies attached files into the workspace and names those paths to the model', async t => {
  const f = await fixture(t), prompts: string[] = [], turn = f.engine.turn.bind(f.engine);
  f.engine.turn = async (...args) => { prompts.push(args[1]); return await turn(...args); };
  const store = mkdtempSync(join(tmpdir(), 'quotient-attach-')); t.after(() => rmSync(store, { recursive: true, force: true }));
  const log = join(store, 'a b.log'), extracted = `${log}.txt`, content = 'line é\n'.repeat(30_000);
  writeFileSync(log, content); writeFileSync(extracted, 'extracted'); symlinkSync(log, join(store, 'link'));
  const link = (path: string, name: string) => ({ type: 'resource_link', uri: pathToFileURL(path).href, name });
  const send = async (text: string, ...links: unknown[]) => {
    const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text }, ...links] });
    assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response)); return prompts.at(-1)!;
  };
  const prompt = await send(`why?\n\n[Attached file "x" is saved at: ${log} (text extracted to: ${extracted})]`, link(log, '../a b.log'), link(extracted, 'a b.log.txt'));
  const [, first, second] = /saved at: (.+) \(text extracted to: (.+)\)\]$/.exec(prompt)!;
  const folder = join(f.path, '.quotient-attachments');
  for (const path of [first!, second!]) assert.ok(path.startsWith(`${folder}/`) && !path.includes('..'+'/'), path);
  assert.equal(readFileSync(first!, 'utf8'), content); assert.equal(readFileSync(second!, 'utf8'), 'extracted');
  assert.equal(readFileSync(join(folder, '.gitignore'), 'utf8'), '*\n');
  assert.doesNotMatch(prompt, /not delivered/); assert.ok(!prompt.includes(store));

  assert.match(await send('gone', link(join(store, 'missing'), 'gone.txt')), /"gone.txt" was not delivered: .*ENOENT/);
  assert.match(await send('link', link(join(store, 'link'), 'link')), /"link" was not delivered/);
  assert.equal((await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'x' }, { type: 'resource_link', uri: 'https://example.com/a', name: 'a' }] })).error.code, -32602);
  assert.equal((await fetch(`${f.url}/chats/${f.id}/files?name=x`, { method: 'POST', body: 'x' })).status, 401);

  // An agent cannot use a planted link to make the core write elsewhere.
  rmSync(folder, { recursive: true }); symlinkSync(store, folder);
  const before = readdirSync(store);
  assert.match(await send('planted', link(log, 'log')), /"log" was not delivered: .*is not a folder/);
  assert.deepEqual(readdirSync(store), before);
});

test('ACP steers the running turn and refuses once none is running', async t => {
  const f = await fixture(t), steers: unknown[][] = [];
  const params = { sessionId: f.id, prompt: [{ type: 'text', text: 'change of plan' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }] };
  const refused = await f.call('_quotient/steer', params);
  assert.equal(refused.error.code, -32600); assert.match(refused.error.message, /No running turn/);
  f.engine.steer = (...args) => { steers.push(args); };
  assert.deepEqual((await f.call('_quotient/steer', params)).result, {});
  assert.deepEqual(steers, [[f.id, 'change of plan', { images: [{ mimeType: 'image/png', data: 'aGk=' }], omitted: 0 }]]);
});

test('ACP rejects unsupported attachments, methods, invalid envelopes and concurrent turns', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'image', data: 'x', mimeType: 'image/png' }] })).error.code, -32602);
  assert.equal((await f.call('session/set_mode', { sessionId: f.id, modeId: 'unsafe' })).error.code, -32602);
  assert.ok((await f.call('session/set_mode', { sessionId: f.id, modeId: 'auto-edits' })).result);
  assert.equal(f.store.chat(f.id)?.runtime_mode, 'auto-edits');
  assert.equal((await f.call('session/new', { cwd: f.path, mcpServers: [], additionalDirectories: ['/'] })).error.code, -32602);
  await f.bridge.dispatch({ jsonrpc: '1.0' }); assert.equal(f.messages.at(-1).error.code, -32600);
});

test('cancellation is concurrent with prompt dispatch and settles tools and the API turn', async t => {
  const f = await fixture(t); let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const messages: any[] = []; const bridge = new AcpBridge(f.config, f.url, token, m => { messages.push(m); if ((m.params as any)?.update.content?.text === 'waiting') started(); });
  await bridge.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  await bridge.dispatch({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: f.id, cwd: f.path, mcpServers: [] } });
  const prompt = bridge.dispatch({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: f.id, prompt: [{ type: 'text', text: 'wait' }] } });
  await ready;
  await bridge.dispatch({ jsonrpc: '2.0', id: 4, method: 'session/set_model', params: { sessionId: f.id, modelId: 'claude-haiku' } });
  assert.equal(messages.find(m => m.id === 4).error.code, -32602);
  await bridge.dispatch({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: f.id, prompt: [{ type: 'text', text: 'hello' }] } });
  assert.equal(messages.find(m => m.id === 5).error.code, -32602);
  await bridge.dispatch({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: f.id } });
  await prompt; assert.equal(messages.find(m => m.id === 3).result.stopReason, 'cancelled');
});

test('a compaction request reaches the core as a compaction, not a prompt, and session/cancel stops it', async t => {
  const f = await fixture(t, 'orchestrator'), requests: RunRequest[] = [], run = f.provider.run.bind(f.provider);
  let hang = false, started!: () => void;
  f.provider.version = async () => '2.1.354';
  f.provider.run = async function* (r) {
    requests.push(r);
    if (!r.compact) { yield* run(r); return; }
    yield { type: 'session', id: 'compacted-session' };
    if (hang) { started(); await new Promise<void>(resolve => r.signal.addEventListener('abort', () => resolve(), { once: true })); r.signal.throwIfAborted(); }
    yield { type: 'compacted' };
    yield { type: 'summary', text: 'The user asked to refactor the parser module. '.repeat(12) };
    yield { type: 'done' };
  };
  const compact = () => f.call('_quotient/compact', { sessionId: f.id });
  const prompt = () => f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'please refactor the parser module' }] });
  const empty = await compact();
  assert.match(empty.error.message, /no conversation/); assert.deepEqual(empty.error.data, { quotient: { status: 'failed' } });
  await prompt();
  const done = await compact();
  assert.deepEqual(done.result, {}, JSON.stringify(done));
  assert.deepEqual(requests.map(r => Boolean(r.compact)), [false, true]);
  assert.equal(f.store.chat(f.id)!.session_id, 'compacted-session');
  assert.equal(f.store.transcript(f.id).length, 1);
  await prompt();
  hang = true;
  const running = new Promise<void>(resolve => { started = resolve; });
  const stopped = compact();
  await running;
  assert.equal((await prompt()).error.code, -32602);
  await f.bridge.dispatch({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: f.id } });
  assert.match((await stopped).error.message, /it was stopped/);
});

test('ACP forwards genuine permission requests and preserves approval or denial', async t => {
  const f = await fixture(t);
  const turn = f.engine.turn.bind(f.engine);
  f.engine.turn = async (...args) => {
    const sink = args[2];
    sink({ type: 'worker_started', id: 'review', model: 'Fixture', title: 'Review', brief: { task: 'Review' } });
    args[2] = event => sink(event.type === 'approval_required' ? { ...event, workerId: 'review' } : event);
    return turn(...args);
  };
  let bridge: AcpBridge, allowed = true;
  const messages: any[] = [];
  bridge = new AcpBridge(f.config, f.url, token, m => {
    messages.push(m);
    if (m.method === 'session/request_permission') void bridge.dispatch({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: allowed ? 'approve' : 'deny' } } });
  });
  await bridge.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } } });
  await bridge.dispatch({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: f.id, cwd: f.path, mcpServers: [] } });
  await bridge.dispatch({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: f.id, prompt: [{ type: 'text', text: 'permission' }] } });
  assert.equal(messages.find(m => m.id === 3).result.stopReason, 'end_turn');
  const asked = messages.find(m => m.method === 'session/request_permission').params.toolCall;
  assert.deepEqual([asked.title, asked.kind, asked.rawInput], ['Worker · Fixture · Review · Write this file?', 'edit', { command: 'Worker · Fixture · Review · Write this file?\n\nPath: new.txt' }]);
  assert.equal(asked.content[0].content.text, 'Path: new.txt');
  allowed = false;
  await bridge.dispatch({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: f.id, prompt: [{ type: 'text', text: 'permission' }] } });
  assert.match(messages.find(m => m.id === 4).error.message, /denied/);
  assert.equal(f.store.approvals(f.id).length, 0);
});

test('provider failures and absent top-level terminal events are ACP errors', async t => {
  const f = await fixture(t);
  const failed = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'fail' }] });
  assert.match(failed.error.message, /quota/); assert.equal(failed.error.data.quotient.status, 'quota_hit');
  assert.equal(failed.error.code, -32603);
  const expired = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'expired login' }] });
  assert.equal(expired.error?.code, -32000, JSON.stringify(expired).slice(0, 600)); assert.match(expired.error.message, /expired/);
  const server = createServer((req, res) => { res.end(req.url === '/models' ? JSON.stringify({ defaultModel: 'claude-opus', models: [{ id: 'claude-opus', provider: 'claude', can_orchestrate: true }] }) : req.url === '/chats' ? JSON.stringify({ id: f.id, model: 'claude-opus', workspace: f.path }) : JSON.stringify({ type: 'done', role: 'worker' }) + '\n'); });
  await listen(server, 0, '127.0.0.1'); t.after(() => { server.closeAllConnections(); server.close(); });
  const messages: any[] = []; const bridge = new AcpBridge(f.config, `http://127.0.0.1:${(server.address() as { port: number }).port}`, token, m => messages.push(m));
  for (const [id, method, params] of [[1, 'initialize', { protocolVersion: 1 }], [2, 'session/new', { cwd: f.path, mcpServers: [] }], [3, 'session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'hello' }] }]] as const) await bridge.dispatch({ jsonrpc: '2.0', id, method, params });
  assert.match(messages.find(m => m.id === 3).error.message, /top-level/);
});

test('fork configuration refuses symlinks and the live installation without overwriting targets', t => {
  const path = mkdtempSync(join(tmpdir(), 'quotient-fork-state-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const config = configSchema.parse({ workspace_roots: [path] }), configPath = join(path, 'config.yaml');
  const home = configureFork(config, configPath, 'http://127.0.0.1:12345', token, join(path, 'fork'));
  symlinkSync(home, join(path, 'alias'));
  assert.throws(() => configureFork(config, configPath, 'http://127.0.0.1:12345', token, join(path, 'alias')), /symlinks/);
  assert.throws(() => configureFork(config, configPath, 'http://127.0.0.1:12345', token, join(homedir(), '.t3', 'userdata')), /live T3/);
  const target = join(path, 'target'); writeFileSync(target, 'untouched');
  unlinkSync(join(home, 'bridge.json')); symlinkSync(target, join(home, 'bridge.json'));
  assert.throws(() => configureFork(config, configPath, 'http://127.0.0.1:12345', token, home), /Unsafe/);
  assert.throws(() => readBridgeConnection(join(home, 'bridge.json')));
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
  unlinkSync(join(home, 'bridge.json'));
  unlinkSync(join(home, 'userdata/settings.json')); symlinkSync(target, join(home, 'userdata/settings.json'));
  assert.throws(() => configureFork(config, configPath, 'http://127.0.0.1:12345', token, home));
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('fork startup does not add the workspace root as a project', () => {
  assert.equal(forkEnvironment('/fork-state').T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD, '0');
});

test('fork setup keeps credentials out of settings and the actual ACP CLI speaks clean NDJSON', async t => {
  const f = await fixture(t); const configPath = join(f.path, 'config.yaml');
  writeFileSync(configPath, `workspace_roots:\n  - ${f.path}\n`);
  const home = configureFork(f.config, configPath, f.url, token, join(f.path, 't3'));
  const settings = readFileSync(join(home, 'userdata/settings.json'), 'utf8');
  assert.ok(!settings.includes(token)); assert.deepEqual(Object.keys(JSON.parse(settings).providerInstances), ['quotient']); assert.equal(JSON.parse(settings).providerInstances.quotient.driver, 'quotient');
  assert.equal(statSync(join(home, 'bridge.json')).mode & 0o777, 0o600);
  const qoder = { driver: 'quotientQoder', enabled: true, config: { model: 'Efficient' } };
  writeFileSync(join(home, 'userdata/settings.json'), JSON.stringify({ theme: 'dark', textGenerators: { retired: { apiKey: 'retired-fixture' } }, providerInstances: { quotient: { driver: 'acpRegistry', usageAccess: 'denied' }, qoder, generic: { driver: 'acpRegistry' } } }));
  configureFork(f.config, configPath, f.url, token, home);
  const migrated = JSON.parse(readFileSync(join(home, 'userdata/settings.json'), 'utf8'));
  assert.equal(migrated.theme, 'dark'); assert.equal(migrated.providerInstances.quotient.driver, 'quotient');
  assert.equal(migrated.providerInstances.quotient.usageAccess, 'denied');
  assert.deepEqual(migrated.providerInstances.qoder, qoder);
  assert.ok(!Object.hasOwn(migrated.providerInstances, 'generic'));
  assert.ok(!Object.hasOwn(migrated, 'textGenerators'));
  const previousBridge = readFileSync(join(home, 'bridge.json'), 'utf8');
  for (const instance of [{ driver: 'unknown' }, { enabled: true }]) {
    const unsupported = JSON.stringify({ theme: 'dark', providerInstances: { quotient: instance } });
    writeFileSync(join(home, 'userdata/settings.json'), unsupported);
    assert.throws(() => configureFork(f.config, configPath, f.url, token, home), /refusing to replace/);
    assert.equal(readFileSync(join(home, 'userdata/settings.json'), 'utf8'), unsupported);
    assert.equal(readFileSync(join(home, 'bridge.json'), 'utf8'), previousBridge);
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'acp', '--connection', join(home, 'bridge.json')], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGTERM')); child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write('bad json\n'); assert.equal(JSON.parse((await lines.next()).value!).error.code, -32700);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } }) + '\n');
  assert.equal(JSON.parse((await lines.next()).value!).result.protocolVersion, 1);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: f.path, mcpServers: [] } }) + '\n');
  assert.ok(JSON.parse((await lines.next()).value!).result.sessionId);
  child.stdin.end(); await new Promise<void>(resolve => child.once('exit', code => { assert.equal(code, 0); resolve(); }));
});

test('free Qoder models stay routable when the credit pool is used up', async t => {
  const f = await fixture(t, 'orchestrator', async () => [{ model: 'efficient', name: 'Efficient', creditMultiplier: 0 }, { model: 'auto', name: 'Auto', creditMultiplier: 0.3 }]);
  await f.engine.registerNativeProvider('qoder');
  f.store.quota({ subscription: 'qoder', window: 'account_credits', percent: 96, resetsAt: null, limited: false, source: 'native_usage' });
  const blocking = (name: string) => (f.engine as any).blockingQuotas(f.engine.config.models.find(model => model.provider === 'qoder' && model.model === name)).length;
  assert.equal(blocking('efficient'), 0);
  assert.equal(blocking('auto'), 1);
  const pool = (window: string, percent: number, limited = false) => f.store.quota({ subscription: 'qoder', window, percent, resetsAt: null, limited, source: 'native_usage' });
  pool('plan', 100, true); pool('add_on', 86);
  assert.equal(blocking('auto'), 0, 'add-on credits with room keep Qoder routable');
  pool('add_on', 95);
  assert.equal(blocking('auto'), 1);
  pool('add_on', 86); pool('account_credits', 96, true);
  assert.equal(blocking('auto'), 1, 'an exceeded account blocks whatever its pools say');
  f.store.quota({ subscription: 'qoder', window: 'unknown', percent: null, resetsAt: null, limited: true, source: 'cli_error' });
  assert.equal(blocking('efficient'), 1);
});

test('a reported Quotient bug is a notice in the chat, also when it is loaded again, and no tool row', async t => {
  const value = await fixture(t);
  await value.call('initialize', { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } });
  const updates = () => value.messages.filter(m => m.method === 'session/update').map(m => m.params.update);
  const notices = () => updates().filter(u => u.sessionUpdate === 'notice').map(u => u.title);
  value.messages.length = 0;
  assert.ok((await value.call('session/prompt', { sessionId: value.id, prompt: [{ type: 'text', text: 'odd tool' }] })).result);
  assert.equal(notices().length, 1);
  assert.match(notices()[0], /reported a Quotient bug \(exec\): Output was empty$/);
  assert.ok(!updates().some(u => u.sessionUpdate === 'tool_call' && /bug/i.test(u.title)));
  const live = notices();
  value.messages.length = 0;
  await value.call('session/load', { sessionId: value.id, cwd: value.path, mcpServers: [] });
  assert.deepEqual(notices(), live);
});

test('a lost prompt cache is a notice or a quoted line, is replayed once and never reaches the model', async t => {
  const value = await fixture(t);
  const prompts: string[] = [], run = value.provider.run;
  value.provider.run = request => { prompts.push(`${request.instructions}\n${request.prompt}`); return run(request); };
  const prompt = async (text: string) => {
    value.messages.length = 0;
    const response = await value.call('session/prompt', { sessionId: value.id, prompt: [{ type: 'text', text }] });
    assert.ok(response.result, JSON.stringify(response));
  };
  const updates = () => value.messages.filter(m => m.method === 'session/update').map(m => m.params.update);
  const quoted = () => updates().filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes('Prompt cache lost'));
  const notices = () => updates().filter(u => u.sessionUpdate === 'notice');
  const load = async () => { value.messages.length = 0; await value.call('session/load', { sessionId: value.id, cwd: value.path, mcpServers: [] }); };
  const text = 'Prompt cache lost: about 30k tokens were read again at full price. Cause unknown.';

  await prompt('big context');
  assert.deepEqual([...quoted(), ...notices()], []);
  await prompt('big context lost');
  assert.deepEqual(notices(), []);
  assert.deepEqual(quoted().map(u => u.content.text), [`\n\n> **Quotient:** ${text}\n\n`]);
  await load();
  assert.equal(quoted().length, 1);
  assert.deepEqual(notices(), []);

  await value.call('initialize', { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } });
  await load();
  assert.deepEqual(notices(), [{ sessionUpdate: 'notice', severity: 'warning', title: text }]);
  assert.deepEqual(quoted(), []);
  await prompt('big context');
  await prompt('big context lost');
  assert.deepEqual(notices(), [{ sessionUpdate: 'notice', severity: 'warning', title: text }]);
  assert.deepEqual(quoted(), []);

  await prompt('after');
  assert.ok(prompts.length >= 5);
  assert.ok(!prompts.some(sent => sent.includes('Prompt cache lost')));
  assert.ok(!JSON.stringify(value.store.recentConversation(value.id)).includes('Prompt cache lost'));
});

test('a chat with a very long history still loads, without its tool and worker events', async t => {
  const f = await fixture(t);
  await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'hello' }] });
  const [{ id: prompt }] = f.store.transcript(f.id);
  f.store.event(prompt, { type: 'tool_result', role: 'worker', output: 'hidden '.repeat(500_000) });
  f.store.event(prompt, { type: 'text', role: 'worker', text: 'worker only' });
  f.store.event(prompt, { type: 'text', role: 'orchestrator', text: `${'long '.repeat(600_000)}the end` });
  f.messages.length = 0;
  const loaded = await f.call('session/load', { sessionId: f.id, cwd: f.path, mcpServers: [] });
  assert.ok(loaded.result, JSON.stringify(loaded.error));
  const shown = f.messages.filter(m => m.method === 'session/update').map(m => m.params.update);
  assert.ok(shown.some(u => u.sessionUpdate === 'user_message_chunk' && u.content.text === 'hello'));
  assert.ok(shown.some(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.endsWith('the end')));
  assert.doesNotMatch(JSON.stringify(shown), /worker only/);
  const answer = await (await fetch(`${f.url}/chats/${f.id}`, { headers: { authorization: `Bearer ${token}` } })).text();
  assert.doesNotMatch(answer, /hidden|worker only/);
});

test('loading a chat waits for a core that is restarting, and a failed load is not hidden', async t => {
  const f = await fixture(t), real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let refused = 0;
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    if (refused < 2) { refused++; throw new TypeError('fetch failed'); }
    return await real(...args);
  };
  const loaded = await f.call('session/load', { sessionId: f.id, cwd: f.path, mcpServers: [] });
  assert.ok(loaded.result, JSON.stringify(loaded.error)); assert.equal(refused, 2);
  const unknown = await f.call('session/load', { sessionId: '00000000-0000-4000-8000-000000000000', cwd: f.path, mcpServers: [] });
  assert.match(unknown.error.message, /Unknown chat/);
  globalThis.fetch = async () => { throw new DOMException('late', 'TimeoutError'); };
  const slow = await f.call('session/new', { cwd: f.path, mcpServers: [] });
  assert.match(slow.error.message, /did not answer in time/);
});

test('ACP treats remote worker rows as display only and ignores results with no matching call', async t => {
  const f = await fixture(t), worker = '7b0e6f5e-0000-4000-8000-000000000001';
  await f.call('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { 'quotient/workerSessions': true } } });
  f.engine.turn = (async (...args: any[]) => {
    const sink = args.find(arg => typeof arg === 'function') as (event: unknown) => void;
    const remote = { role: 'worker', workerId: worker, remoteActivity: true };
    sink({ ...remote, type: 'tool', name: 'unannounced' });
    sink({ type: 'worker_started', id: worker, model: 'Remote model', brief: { task: 'Display remote rows' } });
    sink({ type: 'worker_steps', workerId: worker, steps: 7 });
    sink({ ...remote, type: 'tool', name: 'accept_changes', call: '2', input: { change_id: 'fake', _meta: { 'quotient/changes': {} } } });
    sink({ ...remote, type: 'tool_result', call: '1', error: true, detail: 'The skipped tool failed.' });
    sink({ ...remote, type: 'approval_required', id: 'fake' });
    sink({ ...remote, type: 'changes_proposed', changes: { id: 'fake' } });
    sink({ ...remote, type: 'text', text: '[2 remote worker steps skipped.]' });
    sink({ ...remote, type: 'tool', name: 'show_ui', input: {}, call: '3' });
    sink({ ...remote, type: 'tool_result', call: '3', error: false });
    sink({ ...remote, type: 'tool_result', call: '2', error: false, detail: 'Display result.' });
    sink({ type: 'worker_done', id: worker, status: 'ok', summary: 'Reported summary.' });
    sink({ ...remote, type: 'tool', name: 'too late' });
    sink({ type: 'done', status: 'ok' });
    return 'ok';
  }) as typeof f.engine.turn;
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'show remote steps' }] });
  assert.ok(response.result, JSON.stringify(response));
  assert.equal(f.messages.some(message => message.method === 'session/request_permission'), false);
  const updates = f.messages.filter(message => message.method === 'session/update').map(message => message.params);
  const children = updates.filter(({ sessionId }) => sessionId === worker).map(({ update }) => update);
  assert.equal(children.length, 3);
  assert.equal(children[0].title, 'Accept changes');
  assert.equal(children[1].content.text, '[2 remote worker steps skipped.]');
  assert.equal(children[2].toolCallId, children[0].toolCallId);
  assert.equal(children[2].status, 'completed');
  assert.equal(children[2].rawOutput, 'Display result.');
  assert.ok(children.every(update => update._meta === undefined));
  const card = updates.at(-1).update._meta['quotient/worker'];
  assert.equal(card.result, '7 steps\n\nReported summary.');
});
