import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { AcpBridge } from '../src/acp.js';
import { configSchema } from '../src/config.js';
import { apiServer, listen } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { configureFork } from '../src/t3.js';
import type { Provider, RunRequest, ProviderEvent } from '../src/types.js';

const token = 'not-a-real-secret-for-acp-tests-123456789';
async function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'quotient-acp-')); const store = new Store(path);
  const config = configSchema.parse({ workspace_roots: [path] }); let engine: Orchestrator;
  const provider: Provider = {
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (r: RunRequest): AsyncGenerator<ProviderEvent> {
      yield { type: 'session', id: 'provider-session' };
      if (r.prompt.includes('wait')) {
        yield { type: 'text', text: 'waiting' };
        await new Promise<void>(resolve => r.signal.addEventListener('abort', () => resolve(), { once: true })); r.signal.throwIfAborted();
      }
      if (r.role === 'orchestrator' && r.prompt.includes('delegate')) {
        const worker = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'inspect', context: 'fixture' }) as { id: string };
        await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
      }
      if (r.prompt.trim() === 'fail') { yield { type: 'error', message: 'quota exceeded', rateLimited: true }; }
      else yield { type: 'text', text: r.role === 'worker' ? 'worker result' : `answer ${r.model}` };
      yield { type: 'done' };
    },
  };
  engine = new Orchestrator(config, store, { claude: provider }, {
    create: async () => { throw new Error('No sandbox tools expected'); }, exec: async () => { throw new Error('No execution expected'); }, stop: async () => {},
  });
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(path, { recursive: true, force: true }); });
  const messages: any[] = []; let next = 0;
  const bridge = new AcpBridge(config, url, token, m => messages.push(m));
  const call = async (method: string, params: unknown) => { const id = ++next; await bridge.dispatch({ jsonrpc: '2.0', id, method, params }); return messages.find(m => m.id === id); };
  await call('initialize', { protocolVersion: 2 });
  const opened = await call('session/new', { cwd: path, mcpServers: [{ command: 'never-execute-this', args: [] }] });
  assert.ok(opened.result, JSON.stringify(opened));
  return { bridge, call, messages, id: opened.result.sessionId as string, path, config, url, store };
}

test('ACP sessions, model selection and persistent history use the core API', async t => {
  const f = await fixture(t);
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

test('worker output and role-specific done do not finish the parent ACP prompt', async t => {
  const f = await fixture(t);
  const response = await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'delegate' }] });
  assert.equal(response.result.stopReason, 'end_turn');
  assert.ok(f.messages.some(m => m.params?.update.sessionUpdate === 'tool_call' && /Worker/.test(m.params.update.title)));
  assert.ok(f.messages.some(m => m.params?.update.sessionUpdate === 'tool_call_update' && m.params.update.status === 'completed'));
  assert.ok(!f.messages.some(m => m.params?.update.sessionUpdate === 'agent_message_chunk' && m.params.update.content.text === 'worker result'));
  assert.ok(f.messages.findIndex(m => m.params?.update.content?.text === 'answer opus') < f.messages.indexOf(response));
});

test('ACP rejects unsupported attachments, methods, invalid envelopes and concurrent turns', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'image', data: 'x', mimeType: 'image/png' }] })).error.code, -32602);
  assert.equal((await f.call('session/set_mode', { sessionId: f.id, modeId: 'unsafe' })).error.code, -32601);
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

test('provider failures and absent top-level terminal events are ACP errors', async t => {
  const f = await fixture(t);
  assert.match((await f.call('session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'fail' }] })).error.message, /quota/);
  const server = createServer((req, res) => { res.end(req.url === '/chats' ? JSON.stringify({ id: f.id, model: 'claude-opus', workspace: f.path }) : JSON.stringify({ type: 'done', role: 'worker' }) + '\n'); });
  await listen(server, 0, '127.0.0.1'); t.after(() => { server.closeAllConnections(); server.close(); });
  const messages: any[] = []; const bridge = new AcpBridge(f.config, `http://127.0.0.1:${(server.address() as { port: number }).port}`, token, m => messages.push(m));
  for (const [id, method, params] of [[1, 'initialize', { protocolVersion: 1 }], [2, 'session/new', { cwd: f.path, mcpServers: [] }], [3, 'session/prompt', { sessionId: f.id, prompt: [{ type: 'text', text: 'hello' }] }]] as const) await bridge.dispatch({ jsonrpc: '2.0', id, method, params });
  assert.match(messages.find(m => m.id === 3).error.message, /top-level/);
});

test('fork setup keeps credentials out of settings and the actual ACP CLI speaks clean NDJSON', async t => {
  const f = await fixture(t); const configPath = join(f.path, 'config.yaml');
  writeFileSync(configPath, `workspace_roots:\n  - ${f.path}\n`);
  const home = configureFork(f.config, configPath, f.url, token, join(f.path, 't3'));
  const settings = readFileSync(join(home, 'userdata/settings.json'), 'utf8');
  assert.ok(!settings.includes(token)); assert.equal(JSON.parse(settings).providerInstances.claudeAgent.enabled, false);
  assert.equal(statSync(join(home, 'bridge.json')).mode & 0o777, 0o600);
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
