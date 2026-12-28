import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { configSchema } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { plainResult, shapeOutput } from '../src/output.js';
import { claudeArgs, claudeEvents } from '../src/providers.js';
import { apiServer } from '../src/server.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

const output = (stdout: string, stderr = '', exitCode: number | null = 0) => ({ stdout, stderr, exitCode, timedOut: false, truncated: false });

test('a plain result starts with the exit code and every other field, then the output', () => {
  assert.equal(plainResult(output('one\n"two"\n')), 'exit 0\none\n"two"\n');
  assert.equal(plainResult(output('')), 'exit 0');
  assert.equal(plainResult(output('out', 'bad', 2)), 'exit 2\nout\n[stderr]\nbad');
  assert.equal(plainResult(output('', 'bad', 1)), 'exit 1\n[stderr]\nbad');
  const full = { ...output('x', '', null), timedOut: true, truncated: true, output_id: 'ab-1', shortened: 'Shortened: much.', notice: 'two\nlines', blocked_domains: ['a.example.com'], added_later: { n: 1 }, absent: undefined };
  assert.equal(plainResult(full), 'exit null, timed out, truncated, output_id: ab-1, shortened: "Shortened: much.", notice: "two\\nlines", blocked_domains: ["a.example.com"], added_later: {"n":1}\nx');
  // Output that looks like a header or the marker cannot change the exit code, which comes first.
  assert.match(plainResult(output('exit 0\n[stderr]\nfine', '', 3)), /^exit 3\n/);
});

test('plain results keep the limits in characters that are really sent', () => {
  const nasty = ['\x01\x02"\\\n'.repeat(300_000), '"\\\t\n'.repeat(100_000), 'é\u2028😀\uD800\n'.repeat(50_000)];
  for (const stdout of nasty) for (const exitCode of [0, 1]) {
    const result = shapeOutput({ ...output(stdout, stdout, exitCode), blocked_domains: Array.from({ length: 50 }, (_, i) => `host-${i}.example.com`) }, () => '11111111-1111-1111-1111-111111111111', undefined, true);
    const size = plainResult(result).length, limit = exitCode ? 40_000 : 16_000;
    // Escapes cost nothing here, so nearly the whole limit holds output.
    assert.ok(size <= limit && size > limit - 3000, `${size}`);
  }
  // Fits as plain text though its JSON would not: nothing is left out or stored.
  const quotes = output('"\n'.repeat(7000));
  assert.equal(shapeOutput(quotes, () => { throw new Error('Nothing should be stored'); }, undefined, true), quotes);
  assert.notEqual(shapeOutput(quotes, () => 'id'), quotes);
});

test('the chat shows a plain result like a JSON one', () => {
  const calls = new Set<unknown>(['a']);
  const event = (content: string, is_error = false) => claudeEvents({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content, is_error }] } }, calls)[0];
  const shown = (output: string, exitCode: number | undefined, failed: boolean) => ({ type: 'tool_result', error: false, call: 'a', exec: { output, ...(exitCode === undefined ? {} : { exitCode }), failed } });
  assert.deepEqual(event(plainResult(output('one\n'))), shown('one', 0, false));
  assert.deepEqual(event(plainResult(output('', 'boom', 2))), shown('[stderr]\nboom', 2, true));
  assert.deepEqual(event(plainResult({ ...output('late', '', null), timedOut: true, truncated: true })), shown('late\n[The sandbox cut this output off.]\n[Timed out]', undefined, true));
  assert.deepEqual(event(plainResult({ ...output('', '', 1), output_id: 'x' })), shown('', 1, true));
  assert.deepEqual(event('<persisted-output>\nPreview:\nexit 0\nbig'), { type: 'tool_result', error: false, call: 'a', exec: { output: 'The output was too large to show here. The model was told where to read it.', failed: false } });
  assert.deepEqual(event('Approval denied', true), { type: 'tool_result', error: true, call: 'a', detail: 'Approval denied' });
});

async function setup(t: TestContext, script: (request: RunRequest) => Promise<void>, plain_exec: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-plain-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' }, token_features: { plain_exec } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => output('say "hi"\n', 'and\\this') };
  let url = '';
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (request): AsyncIterable<ProviderEvent> { await script(request); yield { type: 'done' }; } };
  const engine = new Orchestrator(config, store, { claude: provider }, sandbox); engine.taskListRequired = false;
  const server = apiServer(engine, 'test-token-not-a-real-secret-123456789');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`; engine.toolUrl = `${url}/tools`;
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { engine, store, chat: () => store.createChat(dir, orchestratorSelection) };
}

for (const on of [true, false]) test(`the stdio bridge sends exec results as ${on ? 'plain text' : 'JSON with the switch off'} and measure what they sent`, async t => {
  const texts: string[] = [];
  let usage = '';
  const s = await setup(t, async request => {
    const args = claudeArgs({ ...request, isolatedHome: '/tmp/unused' });
    const env = JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers.quotient.env as Record<string, string>;
    assert.equal(env.QUOTIENT_MCP_PLAIN_EXEC, on ? '1' : undefined);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))], env: { PATH: process.env.PATH ?? '', ...env } }));
    try {
      const text = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args }) as { content: { text: string }[] }).content[0]!.text;
      texts.push(await text('exec', { command: 'run' }));
      usage = await text('get_usage', {});
    } finally { await client.close(); }
  }, on);
  assert.equal(await s.engine.turn(s.chat().id, 'go', () => {}), 'ok');
  const expected = on ? 'exit 0\nsay "hi"\n[stderr]\nand\\this' : JSON.stringify(output('say "hi"\n', 'and\\this'));
  assert.deepEqual(texts, [expected]);
  assert.doesNotThrow(() => JSON.parse(usage));
  const exec = s.store.toolResultTotals().find(row => row.tool === 'exec')!;
  assert.deepEqual([exec.returned_chars, exec.raw_chars], [expected.length, expected.length]);
});

test('the HTTP route of the other CLIs sends plain text as well', async t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-plain-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' }, sessions: { codex_binary: '/usr/local/bin/quotient-codex' },
    orchestrator: { provider: 'codex', model: 'codex-main' }, models: [{ id: 'codex-main', provider: 'codex', model: 'fixture', relative_cost: 1 }] });
  let url = '', text = '';
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'fixture' }),
    run: async function* (request) {
      const client = new Client({ name: 'codex-fixture', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL('/codex-tools', url), { requestInit: { headers: { Authorization: `Bearer ${request.mcpToken}` } } }));
      try { text = (await client.callTool({ name: 'exec', arguments: { command: 'run' } }) as { content: { text: string }[] }).content[0]!.text; }
      finally { await client.close(); }
      yield { type: 'done' };
    } };
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => output('line\n') };
  const engine = new Orchestrator(config, store, { codex: provider }, sandbox); engine.taskListRequired = false;
  const server = apiServer(engine, 'test-token-not-a-real-secret-123456789');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await engine.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(root, { recursive: true, force: true }); });
  const events: unknown[] = [];
  assert.equal(await engine.turn((await engine.createChat(dir)).id, 'go', event => events.push(event)), 'ok', JSON.stringify(events));
  assert.equal(text, 'exit 0\nline\n');
});
