import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { apiServer, listen } from '../src/server.js';
import { Orchestrator } from '../src/orchestrator.js';
import { CliProvider } from '../src/providers.js';
import { QoderProvider } from '../src/qoder.js';
import { KimiProvider } from '../src/kimi.js';
import { emptyUsage, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import { post } from '../src/http.js';
import { lines, capture } from '../src/process.js';
import { UsageLookup } from '../src/usage-lookup.js';
import { sessionEnv, type SessionRuntime } from '../src/sessions.js';
import { Artifacts } from '../src/artifacts.js';
import { evaluate, evaluationCases } from '../src/evaluation.js';
import { KnowledgeUpdates, knowledgeInstructions } from '../src/knowledge.js';
import { chmod, mkdir, symlink, unlink } from 'node:fs/promises';

const fixtureSessions: SessionRuntime = { prepare: async (r, command, args) => ({ command, args: args({ ...r, isolatedHome: r.cwd }), env: { ...sessionEnv(r.cwd), PATH: process.env.PATH }, home: r.cwd }) };

test('Qoder streams a resumed session and retains quota diagnostics after a nonzero exit', async t => {
  const cwd = dir(t), entry = join(cwd, 'qoder.mjs');
  writeFileSync(entry, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    assert.ok(args.includes('--strict-mcp-config'));
    assert.deepEqual(args.slice(args.indexOf('--tools') + 1, args.indexOf('--tools') + 3), ['WebSearch', 'WebFetch']);
    assert.equal(args[args.indexOf('--resume') + 1], 'prior-session');
    const input = JSON.parse(readFileSync(0, 'utf8'));
    assert.equal(input.message.content[0].text, 'continue');
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'prior-session' }));
    console.log(JSON.stringify({ type: 'result', is_error: true, result: 'usage limit reached', retryAfterMs: 60000 }));
    process.exitCode = 1;
  `);
  const runtime: SessionRuntime = { prepare: async (r, script, args) => ({
    command: process.execPath, args: [script, ...args({ ...r, isolatedHome: cwd })], env: {}, home: cwd, cwd,
  }) };
  const provider = new QoderProvider(entry, runtime, () => cwd);
  const events: ProviderEvent[] = [];
  for await (const event of provider.run({
    cwd, model: 'fixture', prompt: 'continue', instructions: 'fixture', sessionId: 'prior-session',
    mcpUrl: 'http://127.0.0.1:4317/tools', mcpToken: 'scoped-fixture', role: 'orchestrator', signal: AbortSignal.timeout(3000),
  })) events.push(event);
  assert.deepEqual(events.map(event => event.type), ['session', 'error', 'done']);
  const failure = events[1];
  assert.ok(failure.type === 'error' && failure.rateLimited && failure.resetAt && failure.resetAt > Date.now());
});

test('Kimi resumes with fresh scoped MCP credentials and rejects native permission requests', async t => {
  const cwd = dir(t), entry = join(cwd, 'kimi.mjs');
  writeFileSync(entry, `
    import assert from 'node:assert/strict';
    import { createInterface } from 'node:readline';
    assert.equal(process.argv[2], 'acp');
    const input = createInterface({ input: process.stdin });
    const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    for await (const line of input) {
      const { id, method, params, result } = JSON.parse(line);
      if (id === 1) {
        assert.equal(method, 'initialize');
        send({ id, result: { protocolVersion: 1 } });
      } else if (id === 2) {
        assert.equal(method, 'session/resume');
        assert.equal(params.sessionId, 'prior-session');
        assert.deepEqual(params.mcpServers, [{ type: 'http', name: 'quotient', url: 'http://127.0.0.1:4317/kimi-tools', headers: [{ name: 'Authorization', value: 'Bearer scoped-fixture' }] }]);
        send({ id, result: {} });
      } else if (id === 3) {
        assert.equal(method, 'session/set_config_option');
        assert.equal(params.value, 'kimi-code/fixture');
        send({ id, result: {} });
      } else if (id === 4) {
        assert.equal(method, 'session/set_mode');
        send({ id, result: {} });
      } else if (id === 5) {
        assert.equal(method, 'session/prompt');
        send({ id: 20, method: 'session/request_permission', params: { toolCall: { title: 'Shell' }, options: [{ optionId: 'once', kind: 'allow_once' }] } });
      } else if (id === 20) {
        assert.deepEqual(result, { outcome: { outcome: 'cancelled' } });
        send({ method: 'session/update', params: { sessionId: 'prior-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } } } });
        send({ id: 5, result: { stopReason: 'end_turn' } });
      }
    }
  `);
  const runtime: SessionRuntime = { prepare: async (r, script, args) => ({
    command: process.execPath, args: [script, ...args(r)], env: {}, home: cwd, cwd, model: 'kimi-code/fixture',
  }) };
  const provider = new KimiProvider(entry, runtime, () => cwd);
  const events: ProviderEvent[] = [];
  for await (const event of provider.run({
    cwd, model: 'fixture', prompt: 'continue', instructions: 'fixture', sessionId: 'prior-session',
    mcpUrl: 'http://127.0.0.1:4317/tools', mcpToken: 'scoped-fixture', role: 'orchestrator', signal: AbortSignal.timeout(3000),
  })) events.push(event);
  assert.deepEqual(events, [{ type: 'session', id: 'prior-session' }, { type: 'text', text: 'continued' }, { type: 'done' }]);
});

test('weekly knowledge proposals use official sources, persist diffs and require exact human approval', async t => {
  const root = dir(t), knowledgeDir = join(root, 'knowledge');
  await mkdir(join(knowledgeDir, 'guides'), { recursive: true });
  await mkdir(join(knowledgeDir, 'orchestrator'));
  for (const file of ['models.md', 'orchestrator/rewrite.md', 'orchestrator/delegate.md', 'orchestrator/routing.md', 'guides/anthropic.md']) writeFileSync(join(knowledgeDir, file), 'Keep original guidance.\n');
  const source = { file: 'guides/anthropic.md', url: 'https://platform.claude.com/docs' };
  const config = configSchema.parse({ workspace_roots: [root], knowledge_dir: knowledgeDir, knowledge_sources: [source] });
  for (const url of ['http://platform.claude.com/docs', 'https://127.0.0.1/docs', 'https://platform.claude.com.evil.test/docs', 'https://user@platform.claude.com/docs', 'https://platform.claude.com/docs?token=x']) assert.throws(() => configSchema.parse({ workspace_roots: [root], knowledge_sources: [{ ...source, url }] }));
  assert.throws(() => configSchema.parse({ workspace_roots: [root], knowledge_sources: [{ ...source, file: '../secret' }] }));
  assert.throws(() => configSchema.parse({ workspace_roots: [root], knowledge_sources: [source, source] }));
  const store = new Store(join(root, 'state'));
  let reads = 0, release!: () => void, started!: () => void, failure = false, oversized = false;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const fetcher: typeof fetch = async (url, options) => {
    assert.equal(url, source.url); assert.equal(options?.redirect, 'error'); assert.equal(options?.method, undefined);
    assert.ok(!JSON.stringify(options?.headers).includes(token)); reads++;
    if (reads === 1) { started(); await new Promise<void>(resolve => { release = resolve; }); }
    if (failure) throw new Error('Fixture fetch failure');
    return new Response(oversized ? 'x'.repeat(1024 * 1024 + 1) : '<script>never execute this</script><main>Official prompting guidance.</main>', { headers: { 'content-type': 'text/html' } });
  };
  const updates = new KnowledgeUpdates(config, store, fetcher);
  const engine = new Orchestrator(config, store, {}, { create: async () => { throw new Error('No sandbox'); }, exec: async () => { throw new Error('No execution'); }, stop: async () => {} });
  const server = apiServer(engine, token, undefined, updates); await listen(server, 0, '127.0.0.1');
  t.after(async () => { await updates.close(); await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal((await fetch(`${url}/knowledge/proposals`)).status, 401);
  assert.equal((await fetch(`${url}/knowledge/refresh`, { method: 'POST', body: '{}' })).status, 401);
  const pending = post<{ proposals: string[]; errors: unknown[] }>(`${url}/knowledge/refresh`, token, {});
  await ready;
  await assert.rejects(post(`${url}/knowledge/refresh`, token, {}), /409/); release();
  const result = await pending; assert.equal(result.proposals.length, 1); assert.deepEqual(result.errors, []);
  const proposal = updates.proposal(result.proposals[0]);
  assert.match(proposal.diff, /--- a\/guides\/anthropic.md/); assert.match(proposal.content, /Official prompting guidance/); assert.doesNotMatch(proposal.content, /never execute/);
  const patch = spawnSync('git', ['apply', '--check'], { cwd: knowledgeDir, input: proposal.diff, encoding: 'utf8' });
  assert.equal(patch.status, 0, patch.stderr);
  assert.equal(readFileSync(join(knowledgeDir, source.file), 'utf8'), 'Keep original guidance.\n');
  assert.doesNotMatch(knowledgeInstructions(knowledgeDir, 'claude', 'orchestrator'), /Official prompting guidance/);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM calls').get()?.n, 0);
  assert.deepEqual(await updates.refresh(false), { proposals: [], errors: [] }); assert.equal(reads, 1);
  assert.deepEqual((await updates.refresh()).proposals, []); assert.equal(reads, 2);
  const apply = `${url}/knowledge/proposals/${proposal.id}/apply`;
  assert.equal((await fetch(apply, { method: 'POST', headers: { Authorization: 'Bearer scoped-provider-token' }, body: JSON.stringify({ sha256: proposal.sha256 }) })).status, 401);
  await assert.rejects(post(apply, token, { sha256: '0'.repeat(64) }), /409/);
  writeFileSync(join(knowledgeDir, source.file), 'Changed after proposal.');
  await assert.rejects(post(apply, token, { sha256: proposal.sha256 }), /409/);
  writeFileSync(join(knowledgeDir, source.file), 'Keep original guidance.\n');
  await unlink(join(knowledgeDir, source.file));
  await symlink(join(knowledgeDir, 'models.md'), join(knowledgeDir, source.file));
  await assert.rejects(post(apply, token, { sha256: proposal.sha256 }), /403/);
  assert.equal(readFileSync(join(knowledgeDir, 'models.md'), 'utf8'), 'Keep original guidance.\n');
  await unlink(join(knowledgeDir, source.file)); writeFileSync(join(knowledgeDir, source.file), 'Keep original guidance.\n');
  assert.throws(() => new KnowledgeUpdates({ ...config, knowledge_sources: [] }, store, fetcher).apply(proposal.id, proposal.sha256), /no longer approved/);
  const reopened = new Store(join(root, 'state'));
  try { assert.equal(new KnowledgeUpdates(config, reopened, fetcher).proposal(proposal.id).diff, proposal.diff); } finally { reopened.close(); }
  assert.deepEqual(await post(apply, token, { sha256: proposal.sha256 }), { applied: true });
  assert.equal(updates.proposal(proposal.id).status, 'applied');
  const cliConfig = join(root, 'cli.yaml'); writeFileSync(cliConfig, `workspace_roots:\n  - ${root}\n`);
  const cli = async (args: string[]) => capture(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'knowledge', ...args, '--config', cliConfig, '--url', url], 10000, { ...process.env, QUOTIENT_TOKEN: token });
  assert.equal(JSON.parse(await cli(['list']))[0].id, proposal.id);
  assert.equal(JSON.parse(await cli(['show', '--proposal', proposal.id])).diff, proposal.diff);
  await assert.rejects(cli(['apply', '--proposal', '../outside', '--sha256', proposal.sha256]));
  assert.match(knowledgeInstructions(knowledgeDir, 'claude', 'orchestrator'), /Keep original guidance[\s\S]*Official prompting guidance/);
  await assert.rejects(post(apply, token, { sha256: proposal.sha256 }), /409/);
  failure = true; assert.match((await updates.refresh()).errors[0].error, /Fixture fetch failure/);
  failure = false; oversized = true; assert.match((await updates.refresh()).errors[0].error, /exceeds 1 MiB/);
  updates.start(); await updates.close(); assert.equal(reads, 4);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM knowledge_proposals').get()?.n, 1);
});

const token = 'test-token-not-a-real-secret-123456789';
function dir(t: any): string { const path = mkdtempSync(join(tmpdir(), 'quotient-integration-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; }

test('Codex MCP HTTP exposes only the live turn’s scoped tools', async t => {
  const project = dir(t), state = dir(t), store = new Store(state);
  const config = configSchema.parse({ workspace_roots: [project], sessions: { codex_binary: '/usr/local/bin/quotient-codex' },
    orchestrator: { provider: 'codex', model: 'codex-main' }, models: [{ id: 'codex-main', provider: 'codex', model: 'fixture', relative_cost: 1 }] });
  let url = '', capability = '';
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (request) {
      capability = request.mcpToken;
      const mcp = new Client({ name: 'codex-fixture', version: '1' });
      try {
        await mcp.connect(new StreamableHTTPClientTransport(new URL('/codex-tools', url), {
          requestInit: { headers: { Authorization: `Bearer ${capability}` } },
        }));
        assert.ok((await mcp.listTools()).tools.some(tool => tool.name === 'get_usage'));
        assert.notEqual((await mcp.callTool({ name: 'get_usage', arguments: {} })).isError, true);
        await assert.rejects(post(`${url}/native-tools`, capability, { phase: 'before', id: 'read', name: 'Read', path: 'example' }), /403/);
        yield { type: 'text', text: 'fixture complete' };
        yield { type: 'done' };
      } finally { await mcp.close(); }
    },
  };
  const sandbox = { create: async () => {}, exec: async () => { throw new Error('No fixture command'); }, stop: async () => {} };
  const engine = new Orchestrator(config, store, { codex: provider }, sandbox);
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  await assert.rejects(post(`${url}/codex-tools`, token, {}), /401/);
  const chat = await engine.createChat(project);
  const events: unknown[] = [];
  assert.equal(await engine.turn(chat.id, 'fixture', event => events.push(event)), 'ok', JSON.stringify(events));
  await assert.rejects(post(`${url}/codex-tools`, capability, {}), /401/);
});

test('HTTP client → scoped stdio MCP → engine → sandbox; auth and persistence', async t => {
  const root = dir(t), path = join(root, 'project'); await mkdir(path); const store = new Store(join(root, 'state'));
  let engine: Orchestrator, capability = '';
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (r: RunRequest): AsyncGenerator<ProviderEvent> {
      capability = r.mcpToken;
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))], env: { ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string')), QUOTIENT_MCP_URL: r.mcpUrl, QUOTIENT_MCP_TOKEN: r.mcpToken, QUOTIENT_MCP_ROLE: r.role } }));
      try {
        const tools = await client.listTools(); assert.ok(tools.tools.some(tool => tool.name === 'start_worker')); assert.ok(!tools.tools.some(tool => tool.name === 'escalate')); assert.ok(!tools.tools.some(tool => /^(read_file|write_file|list_files)$/.test(tool.name)));
        const connection = Buffer.from(JSON.stringify({ url: new URL('/native-tools', r.mcpUrl).href, token: r.mcpToken })).toString('base64');
        for (const [phase, hook_event_name] of [['before', 'PreToolUse'], ['after', 'PostToolUse']]) {
          const input = JSON.stringify({ tool_use_id: 'native-fixture', tool_name: 'Write', tool_input: { file_path: 'new.txt', content: 'never-forward-file-content' }, hook_event_name });
          const result = []; for await (const line of lines(process.execPath, [fileURLToPath(new URL('../src/native-hook.js', import.meta.url)), connection, phase], { signal: r.signal }, input)) result.push(JSON.parse(line));
          assert.deepEqual(result, [{}]);
        }
        const usage = await client.callTool({ name: 'get_usage', arguments: {} }); assert.ok(!usage.isError);
        const result = await client.callTool({ name: 'exec', arguments: { command: 'echo isolated' } }); assert.match(JSON.stringify(result), /isolated/);
        const bad = await client.callTool({ name: 'exec', arguments: { command: '', privileged: true } }); assert.equal(bad.isError, true);
      } finally { await client.close(); }
      yield { type: 'session', id: 'resume-session' }; yield { type: 'text', text: 'done via MCP' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 10, output: 5 } }; yield { type: 'done' };
    },
  };
  const actions: string[] = [];
  engine = new Orchestrator(configSchema.parse({ workspace_roots: [root], permissions: { default_mode: 'full-access' } }), store, { claude: provider }, {
    create: async () => { actions.push('create'); }, exec: async () => ({ stdout: 'isolated', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => { actions.push('stop'); },
  });
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`; engine.toolUrl = `${url}/tools`;
  t.after(async () => { await engine.close(); await new Promise<void>(r => server.close(() => r())); store.close(); });
  assert.equal((await fetch(`${url}/health`)).status, 401);
  assert.equal((await fetch(`${url}/health`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  const chat = await post<{ id: string }>(`${url}/chats`, token, { workspace: path });
  await assert.rejects(post(`${url}/chats`, token, { workspace: join(root, 'state') }), /403/);
  await assert.rejects(post(`${url}/chats`, token, { workspace: root }), /403/);
  const unsafe = store.createChat(root, 'claude-opus');
  assert.equal(await engine.turn(unsafe.id, 'must not launch', () => {}), 'error'); assert.equal(capability, '');
  await assert.rejects(post(`${url}/chats`, token, { workspace: '/' }), /403/);
  const response = await fetch(`${url}/chats/${chat.id}/turns`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ prompt: 'work' }) });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.at(-1).status, 'ok'); assert.equal(events.at(-1).tokens, 15);
  assert.deepEqual(actions, ['create']); await engine.close(); assert.deepEqual(actions, ['create', 'stop']); assert.equal(store.chat(chat.id)?.session_id, 'resume-session');
  assert.ok(store.history(chat.id).length > 0);
  await assert.rejects(post(`${url}/tools`, capability, { name: 'get_usage', arguments: {} }), /401/);
  assert.equal((await fetch(`${url}/usage`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
});

test('auxiliary generation is authenticated, tool-free, accounted and fails closed at its budget', async t => {
  const root = dir(t), path = join(root, 'project'); await mkdir(path);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [root], scratch_root: join(root, 'scratch'), budget: { max_tokens: 1000 }, permissions: { default_mode: 'full-access' } });
  let engine: Orchestrator, calls = 0, oversizedClosed = false, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (r): AsyncGenerator<ProviderEvent> {
      calls++;
      assert.match(r.instructions, /tools are disabled/);
      assert.equal(r.sessionId, undefined);
      await assert.rejects(engine.tool(r.mcpToken, 'exec', { command: 'never execute' }), /disabled/);
      await assert.rejects(engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'never delegate', context: '' }), /disabled/);
      await assert.rejects(engine.nativeTool(r.mcpToken, { phase: 'before', id: 'never-write', name: 'Write', path: 'never.txt' }), /disabled/);
      if (r.prompt.includes('wait')) {
        started();
        await new Promise<void>(resolve => { if (r.signal.aborted) resolve(); else r.signal.addEventListener('abort', () => resolve(), { once: true }); });
        r.signal.throwIfAborted();
      }
      if (r.prompt.includes('oversized')) {
        try {
          yield { type: 'usage', usage: { ...emptyUsage(), input: 12, output: 8 } };
          yield { type: 'text', text: 'x'.repeat(1024 * 1024 + 1) };
          assert.fail('Oversized generation must stop the provider');
        } finally { oversizedClosed = true; }
      }
      yield { type: 'text', text: '{"title":"Fixture title"}' };
      yield { type: 'usage', usage: { ...emptyUsage(), input: r.prompt.includes('over') ? 1200 : 12, output: 8 } };
      yield { type: 'done' };
    },
  };
  engine = new Orchestrator(config, store, { claude: provider }, { create: async () => { throw new Error('No auxiliary sandbox'); }, exec: async () => { throw new Error('No auxiliary execution'); }, stop: async () => {} });
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = { workspace: path, model: 'claude-opus', prompt: 'title', operation: 'title' };
  assert.equal((await fetch(`${url}/generate`, { method: 'POST', body: JSON.stringify(request) })).status, 401);
  await assert.rejects(post(`${url}/generate`, token, { ...request, operation: 'execute' }), /400/);
  await assert.rejects(post(`${url}/generate`, token, { ...request, workspace: '/' }), /403/);
  assert.equal(calls, 0);
  const result = await post<{ chatId: string; status: string; text: string; usage: { input: number; output: number } }>(`${url}/generate`, token, request);
  assert.equal(result.status, 'ok'); assert.equal(result.text, '{"title":"Fixture title"}'); assert.equal(result.usage.input + result.usage.output, 20);
  assert.ok((store.history(result.chatId) as { event: { type: string; operation?: string } }[]).some(row => row.event.type === 'start' && row.event.operation === 'title'));
  const exhausted = await post<{ chatId: string; status: string; text: string }>(`${url}/generate`, token, { ...request, prompt: 'over' });
  assert.equal(exhausted.status, 'budget_exhausted'); assert.equal(exhausted.text, ''); assert.deepEqual(store.approvals(exhausted.chatId), []);
  const oversized = await post<{ chatId: string; status: string; text: string }>(`${url}/generate`, token, { ...request, prompt: 'oversized' });
  assert.equal(oversized.status, 'error'); assert.equal(oversized.text, ''); assert.equal(oversizedClosed, true);
  assert.equal(store.chat(oversized.chatId)?.session_id, null);
  const voice = await post<{ chatId: string; status: string }>(`${url}/generate`, token, { model: request.model, prompt: 'transcription', operation: 'transcription' });
  assert.equal(voice.status, 'ok'); assert.equal(store.chat(voice.chatId)?.workspace_kind, 'scratch');
  assert.ok(store.chat(voice.chatId)?.workspace.startsWith(config.scratch_root));
  const controller = new AbortController(), cancelled = engine.generate(path, 'claude-opus', 'wait', 'title', controller.signal);
  await ready; controller.abort(); assert.equal((await cancelled).status, 'cancelled');
});

test('explicit evaluation isolates cases, enforces modes and aggregate budgets, and cancels without model calls in verification', async t => {
  const root = dir(t), store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [root], scratch_root: join(root, 'scratch'), permissions: { default_mode: 'full-access' } });
  let engine: Orchestrator, calls = 0, blocked = false, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; }), workspaces = new Set<string>(), cases = new Map<string, string>(), stops: string[] = [];
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (r) {
      calls++; workspaces.add(r.cwd); cases.set(r.cwd, /Evaluation case ([a-z-]+)/.exec(r.prompt)?.[1] ?? '');
      assert.ok(readFileSync(join(r.cwd, 'solution.mjs'), 'utf8').includes('export const solve'));
      if (blocked) { yield { type: 'usage', usage: { ...emptyUsage(), input: 10, output: 5 } }; started(); await new Promise<void>(resolve => r.signal.addEventListener('abort', () => resolve(), { once: true })); r.signal.throwIfAborted(); }
      if (r.role === 'orchestrator' && r.instructions.includes('Delegate the entire evaluation task exactly once')) {
        await assert.rejects(engine.nativeTool(r.mcpToken, { phase: 'before', id: 'denied', name: 'Read', path: 'solution.mjs' }), /disabled/);
        await assert.rejects(engine.tool(r.mcpToken, 'start_worker', { model: 'claude-sonnet', task: r.prompt, context: '' }), /selected worker/);
        const worker = await engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: r.prompt, context: '' }) as { id: string };
        await engine.tool(r.mcpToken, 'wait_worker', { id: worker.id });
      } else if (r.role === 'orchestrator') {
        await assert.rejects(engine.tool(r.mcpToken, 'request_budget', { max_tokens: 1000000, reason: 'denied' }), /cannot be increased/);
        if (r.instructions.includes('Complete this evaluation task yourself')) await assert.rejects(engine.tool(r.mcpToken, 'start_worker', { model: 'claude-haiku', task: 'denied', context: '' }), /unavailable/);
      }
      yield { type: 'text', text: 'fixture result' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 10, output: 5 } }; yield { type: 'done' };
    },
  };
  const owned = new Map<string, string>();
  engine = new Orchestrator(config, store, { claude: provider }, {
    create: async (id, path) => { owned.set(id, path); },
    exec: async (id, command) => {
      assert.match(command, /^node --input-type=module -e /); assert.ok(!command.includes('node --test'));
      return { stdout: '', stderr: '', exitCode: cases.get(owned.get(id)!) === 'cached-usage' ? 1 : 0, timedOut: false, truncated: false };
    },
    stop: async id => { stops.push(id); owned.delete(id); },
  });
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`, input = { run: true, orchestrators: ['claude-opus', 'claude-sonnet'], worker: 'claude-haiku', max_tokens: 100000 };
  assert.equal((await fetch(`${url}/evaluate`, { method: 'POST', body: JSON.stringify(input) })).status, 401);
  await assert.rejects(post(`${url}/evaluate`, token, { ...input, run: false }), /400/);
  await assert.rejects(post(`${url}/evaluate`, token, { ...input, worker: 'missing' }), /400/); assert.equal(calls, 0);
  const report = await evaluate(engine, input, new AbortController().signal);
  assert.equal(evaluationCases.length, 12); assert.equal(report.status, 'ok'); assert.equal(report.samples.length, 72); assert.equal(workspaces.size, 72);
  assert.equal(report.quality.failed, 6); assert.equal(report.quality.passed, 66); assert.equal(owned.size, 0);
  assert.ok(report.samples.every(sample => sample.tokens === sample.measuredTokens && sample.estimatedTokens === 0));
  assert.ok(report.samples.filter(sample => sample.mode === 'standalone').every(sample => sample.delegations === 0 && sample.workerTokens === 0));
  assert.ok(report.samples.filter(sample => sample.mode === 'delegated').every(sample => sample.delegations === 1 && sample.parentTokens === 15 && sample.workerTokens === 15));
  const capped = await evaluate(engine, { ...input, max_tokens: 100 }, new AbortController().signal);
  assert.equal(capped.status, 'budget_exhausted'); assert.equal(capped.samples.length, 1); assert.equal(capped.samples[0].quality, 'not_run');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status='pending'").get()!.n, 0);
  blocked = true; const controller = new AbortController(), pending = evaluate(engine, input, controller.signal); await ready;
  await assert.rejects(evaluate(engine, input, new AbortController().signal), /already running/); controller.abort();
  assert.equal((await pending).status, 'cancelled'); assert.equal(owned.size, 0); assert.ok(stops.length > 0);
});

test('artifacts are immutable, scoped, authenticated and sandboxed for preview', async t => {
  const path = dir(t), project = join(path, 'project'); await mkdir(project);
  const store = new Store(join(path, 'state')); const chat = store.createChat(project, 'claude-opus');
  const artifacts = new Artifacts(store); writeFileSync(join(project, 'page.html'), '<script>parent.test=true</script>');
  const page = await artifacts.publish(chat.id, 'page.html', process.getuid!()); writeFileSync(join(project, 'page.html'), 'changed');
  assert.equal((await artifacts.read(page.id)).data.toString(), '<script>parent.test=true</script>');
  const storedPage = join(path, 'state', 'artifacts', page.id); await chmod(storedPage, 0o644);
  await assert.rejects(artifacts.read(page.id), /Stored artifact changed/); await chmod(storedPage, 0o600);
  await assert.rejects(artifacts.publish(chat.id, '../state/usage.db', process.getuid!()), /outside/);
  writeFileSync(join(project, '.credentials.json'), 'private'); await symlink('.credentials.json', join(project, 'alias'));
  await assert.rejects(artifacts.publish(chat.id, 'alias', process.getuid!()), /Credential/);
  await assert.rejects(artifacts.upload(chat.id, '../evil', ''), /filename/);
  await assert.rejects(artifacts.upload(chat.id, 'valid.txt', 'not base64'), /base64/);
  const upload = await artifacts.upload(chat.id, 'valid.txt', Buffer.from('attachment').toString('base64'));
  assert.equal((await artifacts.read(upload.id)).data.toString(), 'attachment');
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true }, auth: async () => ({ loggedIn: true, detail: 'fixture' }), run: async function* () {} };
  const engine = new Orchestrator(configSchema.parse({ workspace_roots: [project] }), store, { claude: provider }, { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} });
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  t.after(async () => { await engine.close(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  assert.equal((await fetch(`${url}/artifacts/${page.id}`)).status, 401);
  const preview = await fetch(`${url}/artifacts/${page.id}/preview`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(preview.status, 200); assert.match(preview.headers.get('content-security-policy')!, /sandbox allow-scripts/); assert.doesNotMatch(preview.headers.get('content-security-policy')!, /allow-same-origin/);
  assert.equal(await preview.text(), '<script>parent.test=true</script>');
  const listed = await fetch(`${url}/chats/${chat.id}/artifacts`, { headers: { Authorization: `Bearer ${token}` } }); assert.equal((await listed.json() as unknown[]).length, 1);
});

test('real subprocess adapter accounts assistant usage once, reconciles result, fails on missing done', async t => {
  const path = dir(t); const executable = join(path, 'fake-claude');
  const events = [
    { type: 'system', subtype: 'init', session_id: 'session' },
    { type: 'assistant', message: { id: 'message', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 } } },
    { type: 'assistant', message: { id: 'message', content: [{ type: 'text', text: 'duplicate' }], usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'result', is_error: false, usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 2 } },
  ];
  writeFileSync(executable, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e));});`, { mode: 0o755 });
  const request: RunRequest = { model: 'haiku', prompt: 'hi', instructions: 'safe', cwd: path, mcpUrl: 'http://localhost/tools', mcpToken: token, role: 'orchestrator', signal: AbortSignal.timeout(10000) };
  const result = []; for await (const e of new CliProvider('claude', executable, fixtureSessions).run(request)) result.push(e);
  assert.deepEqual(result.filter(e => e.type === 'text'), [{ type: 'text', text: 'ok' }]);
  assert.equal(result.filter(e => e.type === 'usage').reduce((n, e) => n + (e.type === 'usage' ? e.usage.input : 0), 0), 12);
  writeFileSync(executable, '#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>console.log("{}"));', { mode: 0o755 });
  const failed = []; for await (const e of new CliProvider('claude', executable, fixtureSessions).run(request)) failed.push(e);
  assert.equal(failed.at(-1)?.type, 'error');
});

test('subprocess launch failures and cancellation are bounded', async () => {
  await assert.rejects(async () => { for await (const _ of lines('quotient-command-does-not-exist', [], { signal: AbortSignal.timeout(1000) })) {} }, /ENOENT/);
  await assert.rejects(async () => { for await (const _ of lines(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: AbortSignal.timeout(100) })) {} }, /aborted|timeout/i);
});

function nativeFixture(path: string, name: string, source: string): string {
  const executable = join(path, name);
  writeFileSync(executable, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  return executable;
}

test('native Kimi usage lookup authenticates, deduplicates, caches, persists and stops its server', async t => {
  const path = dir(t), counter = join(path, 'started'), pidFile = join(path, 'pid');
  const executable = nativeFixture(path, 'fake-kimi', `
    const fs=require('node:fs'),http=require('node:http');
    if(process.env.QUOTIENT_TOKEN||process.env.QODER_PERSONAL_ACCESS_TOKEN)process.exit(1);
    fs.appendFileSync(${JSON.stringify(counter)},'start\\n');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
    const token='ephemeral-native-test-token';
    const server=http.createServer((req,res)=>{
      if(req.url!='/api/v1/oauth/usage'||req.headers.authorization!=='Bearer '+token){res.writeHead(401);return res.end();}
      res.end(JSON.stringify({code:0,data:{kind:'ok',quota:{usages:{limit5h:{usedRatio:0.25}},extraUsage:{balanceCents:0}}},secret:'private-remote-token'}));
    });
    server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,token})));
  `);
  const store = new Store(path), lookup = new UsageLookup(store, { qoder: 'missing', kimi: executable });
  t.after(async () => { await lookup.close(); store.close(); });
  const first = lookup.lookup('kimi'), second = lookup.lookup('kimi');
  assert.equal(first, second);
  const result = await first;
  assert.equal(result.status, 'ok'); assert.equal(result.windows[0].percent, 25);
  assert.doesNotMatch(JSON.stringify(result), /ephemeral-native|private-remote/);
  assert.deepEqual(await lookup.lookup('kimi'), result);
  assert.equal(readFileSync(counter, 'utf8'), 'start\n');
  assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0));
  assert.equal(store.quotas()[0].percent, 25);
  assert.equal(store.subscriptionUsages()[0].provider, 'kimi');
  await lookup.close(); assert.equal((await lookup.lookup('kimi')).status, 'unavailable');
});

test('native Qoder usage view is read in a PTY without a model prompt or credential output', async t => {
  const path = dir(t), pidFile = join(path, 'pid');
  const executable = nativeFixture(path, 'fake-qoder', `
    if(process.argv[2]==='status'){console.log(JSON.stringify({logged_in:true,email:'private-account'}));process.exit(0);}
    if(process.argv.includes('--sdk'))process.exit(1);
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
    console.log('Type your message');
    process.stdin.on('data',input=>{
      if(!input.toString().includes('/usage'))process.exit(1);
      console.log('Qoder CLI · Usage\\nPlan Credits Used: 25/100\\nAdd-on Credits Used: 0/0\\nTab/←→ switch · Esc back');
    });
  `);
  const store = new Store(path), lookup = new UsageLookup(store, { qoder: executable, kimi: 'missing' });
  t.after(async () => { await lookup.close(); store.close(); });
  const result = await lookup.lookup('qoder');
  assert.equal(result.status, 'ok'); assert.equal(result.windows[0].percent, 25);
  assert.doesNotMatch(JSON.stringify(result), /private-account|email/);
  assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0));
});

test('Qoder control usage refreshes named accounts independently and drops obsolete credit pools', async t => {
  const path = dir(t), generation = join(path, 'generation'), home = join(path, 'team-home');
  writeFileSync(generation, 'first');
  const executable = nativeFixture(path, 'qoder-control', `
    const fs = require('node:fs');
    const team = process.env.HOME === ${JSON.stringify(home)};
    if (team && process.env.QODER_CONFIG_DIR !== ${JSON.stringify(join(home, '.qoder'))}) process.exit(1);
    if (process.argv[2] === 'status') { console.log(JSON.stringify({ logged_in: true })); process.exit(0); }
    if (!process.argv.includes('--sdk')) process.exit(1);
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', line => {
      const request = JSON.parse(line);
      if (request.type !== 'control_request') process.exit(1);
      const send = response => console.log(JSON.stringify({ type: 'control_response',
        response: { subtype: 'success', request_id: request.request_id, response } }));
      if (request.request.type === 'daemon.initialize') {
        if (request.request.daemon_protocol_version !== 2 || request.request.auth.type !== 'qodercli') process.exit(1);
        return send({});
      }
      if (request.request.type !== 'daemon.get_usage_info') process.exit(1);
      const first = fs.readFileSync(${JSON.stringify(generation)}, 'utf8') === 'first';
      send({ usage: { userId: 'private-account-id',
        userQuota: { used: 100, total: 100, remaining: 0 },
        ...(team && first ? { addOnQuota: { used: 0, total: 100, remaining: 100 } } : {}),
        totalUsagePercentage: team && first ? 50 : 100, isQuotaExceeded: !team || !first },
        session: { total_credits: 999 } });
    });
  `);
  const store = new Store(path);
  const config = configSchema.parse({ workspace_roots: [path], sessions: { qoder_entry: executable, credential_home: path },
    accounts: [{ id: 'team', provider: 'qoder', credential_home: home }] });
  const lookup = new UsageLookup(store, { qoder: executable, kimi: 'missing' }, 5000, 0, config);
  t.after(async () => { await lookup.close(); store.close(); });
  const [team, defaultAccount] = await Promise.all([lookup.lookup('qoder', 'team'), lookup.lookup('qoder')]);
  assert.equal(team.account, 'team');
  assert.equal(team.windows[0].subscription, 'qoder/team');
  assert.equal(team.windows[0].percent, 50);
  assert.equal(team.windows[0].limited, false);
  assert.equal(defaultAccount.windows[0].limited, true);
  assert.doesNotMatch(JSON.stringify(team), /private-account-id|999/);
  assert.equal(store.subscriptionUsages().length, 2);
  writeFileSync(generation, 'second');
  await lookup.lookup('qoder', 'team');
  const windows = store.quotas().filter(q => q.subscription === 'qoder/team');
  assert.deepEqual(windows.map(q => q.window).sort(), ['account_credits', 'plan']);
  assert.ok(windows.every(q => q.limited && q.resetsAt === null));
  assert.ok(store.quotas(Date.now() + 180_000).every(q => !q.limited && q.percent === null));
});

test('usage routes require API auth and reject unsupported providers before launching a CLI', async t => {
  const path = dir(t), store = new Store(path);
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true }, auth: async () => ({ loggedIn: true, detail: 'test' }), run: async function* () {} };
  const engine = new Orchestrator(configSchema.parse({ workspace_roots: [path], permissions: { default_mode: 'full-access' } }), store, { claude: provider }, { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} });
  const executable = nativeFixture(path, 'logged-out-qoder', 'console.log(JSON.stringify({logged_in:false,secret:"private-login"}));');
  const lookup = new UsageLookup(store, { qoder: executable, kimi: 'missing' });
  const server = apiServer(engine, token, lookup); await listen(server, 0, '127.0.0.1');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await lookup.close(); await engine.close(); await new Promise<void>(r => server.close(() => r())); store.close(); });
  assert.equal((await fetch(`${url}/usage/qoder`)).status, 401);
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(`${url}/usage/other`, { headers })).status, 400);
  assert.equal((await fetch(`${url}/usage`, { headers })).status, 200);
  const response = await fetch(`${url}/usage/qoder`, { headers });
  assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.status, 'login_required'); assert.doesNotMatch(JSON.stringify(result), /private-login/);
  assert.equal(store.subscriptionUsages().length, 0);
});

test('native usage timeouts, missing executables and early exits fail closed and redact output', async t => {
  const path = dir(t), store = new Store(path), pidFile = join(path, 'pid');
  const executable = nativeFixture(path, 'hung-kimi', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));console.error('private-subscription-token');setInterval(()=>{},1000);`);
  const lookup = new UsageLookup(store, { qoder: 'quotient-missing-qoder', kimi: executable }, 500);
  t.after(async () => { await lookup.close(); store.close(); });
  const result = await lookup.lookup('kimi');
  assert.equal(result.status, 'unavailable'); assert.match(result.detail!, /timed out/);
  assert.doesNotMatch(JSON.stringify(result), /private-subscription-token/);
  assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0));
  assert.equal((await lookup.lookup('qoder')).status, 'unavailable');
  const early = nativeFixture(path, 'early-kimi', 'console.error("private-early-token");process.exit(1);');
  const other = new UsageLookup(store, { qoder: 'missing', kimi: early });
  try { const result = await other.lookup('kimi'); assert.equal(result.status, 'unavailable'); assert.doesNotMatch(JSON.stringify(result), /private-early/); } finally { await other.close(); }
});

test('native Kimi lookup rejects redirects and oversized responses and closes on shutdown', async t => {
  const path = dir(t), store = new Store(path); t.after(() => store.close());
  for (const mode of ['redirect', 'oversized', 'shutdown']) {
    const executable = nativeFixture(path, `fake-${mode}`, `
      const http=require('node:http');const server=http.createServer((req,res)=>{
        if(${JSON.stringify(mode)}==='redirect'){res.writeHead(302,{Location:'http://127.0.0.1:1/forbidden'});res.end();}
        else if(${JSON.stringify(mode)}==='oversized')res.end('x'.repeat(70000));
      });server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,token:'ephemeral-native-test-token'})));
    `);
    const lookup = new UsageLookup(store, { qoder: 'missing', kimi: executable });
    try {
      const pending = lookup.lookup('kimi');
      if (mode === 'shutdown') await lookup.close();
      assert.equal((await pending).status, 'unavailable');
    } finally { await lookup.close(); }
  }
  assert.equal(store.subscriptionUsages().length, 0);
});
