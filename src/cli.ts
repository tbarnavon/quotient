#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { loadConfig, secret } from './config.js';
import { capture } from './process.js';
import { providers } from './providers.js';
import { Store } from './store.js';
import { DockerSpawner, SpawnerClient, spawnerServer } from './spawner.js';
import { apiServer, listen } from './server.js';
import { Orchestrator } from './orchestrator.js';
import { post } from './http.js';
import { AcpBridge } from './acp.js';
import { configureFork, launchFork, readBridgeConnection } from './t3.js';
import { UsageLookup } from './usage-lookup.js';
import { LinuxSessions } from './sessions.js';

const help = `Quotient v0 — official subscriptions, sequential workers, isolated execution

npm start -- <command> [options]
  doctor                  Check config, CLIs, login and Docker
  serve                   Run the authenticated headless API
  spawner                 Run the Docker-only sandbox service
  chat --workspace PATH   Create a chat and send --prompt TEXT
  chat --chat UUID        Resume a chat and send --prompt TEXT
  spike --workspace PATH  Verify native file tools plus sandbox shell
  chats                   List persistent chats
  usage                   Read stored model token totals and quota windows
  usage --provider NAME   Look up qoder or kimi subscription usage (no model call)
  stop --chat UUID        Cancel the active turn
  acp                     Run the stdio ACP bridge (server-side)
  t3-setup                Configure the isolated T3-derived client
  t3 [--dev]              Run the configured fork

Options: --config PATH (default quotient.yaml), --url URL, --model ID
Tokens: QUOTIENT_TOKEN and QUOTIENT_SPAWNER_TOKEN (32+ characters each).
Model tools have no host-shell fallback; user-driven T3 terminal/git remain host operations.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, workspace: { type: 'string' }, chat: { type: 'string' }, prompt: { type: 'string' },
    model: { type: 'string' }, url: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    connection: { type: 'string' }, dev: { type: 'boolean' }, port: { type: 'string' }, host: { type: 'string' },
    'no-browser': { type: 'boolean' }, lan: { type: 'boolean' }, provider: { type: 'string' },
  } });
  const command = positionals[0];
  if (!command || values.help) { console.log(help); return; }
  if (command === 'acp') {
    const connection = values.connection ? readBridgeConnection(values.connection) : { url: values.url, token: secret('QUOTIENT_TOKEN'), configPath: values.config };
    const config = loadConfig(connection.configPath);
    const bridge = new AcpBridge(config, connection.url ?? `http://127.0.0.1:${config.server.port}`, connection.token, message => {
      if (process.stdout.writableLength > 1024 * 1024) throw new Error('Slow ACP client');
      process.stdout.write(`${JSON.stringify(message)}\n`);
    });
    const stop = () => { process.stdin.destroy(); void bridge.close(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    await bridge.run(process.stdin); return;
  }
  const config = loadConfig(values.config);
  const adapter = providers();
  if (command === 'doctor') {
    console.log(`Config OK; models: ${config.models.map(m => m.id).join(', ')}; workspace roots: ${config.workspace_roots.join(', ')}`);
    for (const provider of new Set(config.models.map(m => m.provider))) {
      const auth = await adapter[provider].auth();
      console.log(`${provider}: ${auth.loggedIn ? 'logged in' : 'not available/logged in'}${provider === 'codex' ? ' (execution disabled in v0)' : ''}`);
    }
    try { console.log(`Docker: ${await capture('docker', ['version', '--format', '{{.Server.Version}}'])}`); } catch { console.log('Docker: unavailable; workspace tools and spike cannot run'); }
    console.log('Relative model costs are uncalibrated; quota percentages come only from CLI telemetry.');
    return;
  }
  const token = command === 'spawner' ? '' : secret('QUOTIENT_TOKEN');
  const url = values.url ?? `http://127.0.0.1:${config.server.port}`;
  if (command === 't3-setup' || command === 't3') {
    const home = configureFork(config, values.config ?? process.env.QUOTIENT_CONFIG ?? 'quotient.yaml', url, token);
    if (command === 't3-setup') { console.log(`Fork configured at ${home}; API credentials remain server-side`); return; }
    const args = [...(values.port ? ['--port', values.port] : []), ...(values.host ? ['--host', values.host] : []), ...(values['no-browser'] ? ['--no-browser'] : []), ...(values.lan ? ['--lan'] : [])];
    await launchFork(home, args, values.dev ?? false, config.workspace_roots[0]!); return;
  }
  if (command === 'serve') {
    const store = new Store(config.data_dir);
    const sessions = new LinuxSessions(config, store);
    try { await sessions.check(); } catch (error) { console.error(`Native model execution unavailable: ${(error as Error).message}. Usage lookup remains available.`); }
    const engine = new Orchestrator(config, store, providers(sessions), new SpawnerClient(config.spawner.url, secret('QUOTIENT_SPAWNER_TOKEN')), `${url}/tools`);
    const usageLookup = new UsageLookup(store, config.usage_lookup);
    const server = apiServer(engine, token, usageLookup);
    await listen(server, config.server.port, config.server.host);
    console.log(`Quotient v0 listening on ${config.server.host}:${config.server.port}`);
    let closing = false;
    const shutdown = async () => {
      if (closing) return; closing = true;
      server.close(); await Promise.all([engine.close(), usageLookup.close()]); server.closeAllConnections(); store.close();
    };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    return;
  }
  if (command === 'spawner') {
    const spawner = new DockerSpawner(config); await spawner.recover();
    const server = spawnerServer(spawner, secret('QUOTIENT_SPAWNER_TOKEN'));
    await listen(server, config.spawner.port, config.spawner.host);
    console.log(`Quotient spawner listening on ${config.spawner.host}:${config.spawner.port}`);
    let closing = false;
    const shutdown = async () => { if (closing) return; closing = true; server.close(); await spawner.close(); server.closeAllConnections(); };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    return;
  }
  if (command === 'usage' || command === 'chats') {
    if (values.provider && (command !== 'usage' || (values.provider !== 'qoder' && values.provider !== 'kimi'))) throw new Error('--provider must be qoder or kimi for usage');
    const route = values.provider ? `usage/${values.provider}` : command;
    const response = await fetch(`${url}/${route}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(values.provider ? 50000 : 15000) });
    if (!response.ok) throw new Error(`Server ${response.status}: ${await response.text()}`);
    console.log(JSON.stringify(await response.json(), null, 2)); return;
  }
  if (command === 'stop') { if (!values.chat) throw new Error('--chat is required'); console.log(await post(`${url}/chats/${values.chat}/stop`, token, {})); return; }
  if (command !== 'chat' && command !== 'spike') throw new Error(`Unknown command: ${command}`);
  const prompt = command === 'spike' ? 'Use native Write to create quotient-spike.txt containing exactly sandbox-ok, native Read to verify it, and Quotient MCP exec to verify its exact content with a shell command. Report the result. Do not use native shell, delegate, or change other files.' : values.prompt;
  if (!prompt) throw new Error('--prompt is required');
  let id = values.chat;
  if (!id) {
    if (!values.workspace) throw new Error('--workspace is required for a new chat');
    const chat = await post<{ id: string }>(`${url}/chats`, token, { workspace: resolve(values.workspace), ...(values.model ? { model: values.model } : {}) }); id = chat.id;
    console.error(`Chat ${id}`);
  }
  const response = await fetch(`${url}/chats/${id}/turns`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }), signal: AbortSignal.timeout(config.budget.timeout_ms + 30000) });
  if (!response.ok) throw new Error(`Server ${response.status}: ${await response.text()}`);
  if (!response.body) throw new Error('Missing event stream');
  let buffer = '', terminal = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (!line) continue;
      const event = JSON.parse(line);
      if (event.type === 'text' && event.role === 'orchestrator') process.stdout.write(`${event.text}\n`);
      else if (event.type === 'error') console.error(event.message);
      else if (event.type === 'quota_note') console.error(event.text);
      else if (event.type === 'worker_started' || event.type === 'worker_done') console.error(JSON.stringify(event));
      else if (event.type === 'done' && !event.role) { terminal = true; console.error(`Status: ${event.status}; tokens: ${event.tokens}; delegations: ${event.delegations}`); if (event.status !== 'ok') process.exitCode = 1; }
    }
  }
  if (!terminal) throw new Error('Stream ended without prompt completion');
}
main().catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
