import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { apiServer, listen } from '../src/server.js';
import { Orchestrator } from '../src/orchestrator.js';
import { CliProvider } from '../src/providers.js';
import { emptyUsage, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';
import { post } from '../src/http.js';
import { lines } from '../src/process.js';
import { UsageLookup } from '../src/usage-lookup.js';
import { sessionEnv, type SessionRuntime } from '../src/sessions.js';

const fixtureSessions: SessionRuntime = { prepare: async (r, command, args) => ({ command, args: args({ ...r, isolatedHome: r.cwd }), env: { ...sessionEnv(r.cwd), PATH: process.env.PATH }, home: r.cwd }) };

const token = 'test-token-not-a-real-secret-123456789';
function dir(t: any): string { const path = mkdtempSync(join(tmpdir(), 'quotient-integration-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; }

test('HTTP client → scoped stdio MCP → engine → sandbox; auth and persistence', async t => {
  const path = dir(t); const store = new Store(path);
  let engine: Orchestrator, capability = '';
  const provider: Provider = {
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
  engine = new Orchestrator(configSchema.parse({ workspace_roots: [path] }), store, { claude: provider }, {
    create: async () => { actions.push('create'); }, exec: async () => ({ stdout: 'isolated', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => { actions.push('stop'); },
  });
  const server = apiServer(engine, token); await listen(server, 0, '127.0.0.1');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`; engine.toolUrl = `${url}/tools`;
  t.after(async () => { await engine.close(); await new Promise<void>(r => server.close(() => r())); store.close(); });
  assert.equal((await fetch(`${url}/health`)).status, 401);
  assert.equal((await fetch(`${url}/health`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  const chat = await post<{ id: string }>(`${url}/chats`, token, { workspace: path });
  await assert.rejects(post(`${url}/chats`, token, { workspace: '/' }), /403/);
  const response = await fetch(`${url}/chats/${chat.id}/turns`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ prompt: 'work' }) });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.at(-1).status, 'ok'); assert.equal(events.at(-1).tokens, 15);
  assert.deepEqual(actions, ['create', 'stop']); assert.equal(store.chat(chat.id)?.session_id, 'resume-session');
  assert.ok(store.history(chat.id).length > 0);
  await assert.rejects(post(`${url}/tools`, capability, { name: 'get_usage', arguments: {} }), /401/);
  assert.equal((await fetch(`${url}/usage`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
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

test('usage routes require API auth and reject unsupported providers before launching a CLI', async t => {
  const path = dir(t), store = new Store(path);
  const provider: Provider = { auth: async () => ({ loggedIn: true, detail: 'test' }), run: async function* () {} };
  const engine = new Orchestrator(configSchema.parse({ workspace_roots: [path] }), store, { claude: provider }, { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} });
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
