#!/usr/bin/env node
import { GitHubAuth, githubMissing } from './github.js';
import { backupCommand, backupSettings, heartbeat, stateVolumes } from './backup.js';
import { CoreBackups } from './backup-core.js';
import { askRecoveryCode, copyOptions, decryptBackup, serviceHooks } from './backup-service.js';
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { loadConfig, secret } from './config.js';
import { capture } from './process.js';
import { installProviders, providerInstall, requireProviders } from './provider-install.js';
import { configureBundledAdapters, providers } from './provider-registry.js';
import { NativeAuth } from './native-auth.js';
import { Store } from './store.js';
import { DockerSpawner, shareFolders, SpawnerClient, spawnerReady, spawnerServer } from './spawner.js';
import { apiServer, listen } from './server.js';
import { Orchestrator } from './orchestrator.js';
import { RemoteEnvironments } from './remote.js';
import { post, postTool } from './http.js';
import { startGateway } from './gateway.js';
import { AcpBridge, acpScope } from './acp.js';
import { configureFork, launchFork, linkPhone, localCredential, readBridgeConnection } from './t3.js';
import { UsageLookup } from './usage-lookup.js';
import { claudeLogins } from './claude-login.js';
import { LinuxSessions } from './sessions.js';
import { evaluationSchema } from './evaluation.js';
import { tokenFeatures } from './token-features.js';
import { formatOrchestratorSummary } from './orchestrator-summary.js';
import type { orchestratorRunActivity } from './orchestrator-run.js';

const help = `Quotient v0 — official subscriptions, isolated execution

npm start -- <command> [options]
  doctor                  Check config, CLIs, login and Docker
  serve                   Run the authenticated headless API
  spawner                 Run the Docker-only sandbox service
  gateway                 Run the download-only gateway for sandboxes (needs gateway.directory)
  chat --workspace PATH   Create a chat and send --prompt TEXT
  chat --chat UUID        Resume a chat and send --prompt TEXT
  spike --workspace PATH  Verify native file tools plus sandbox shell
  evaluate --run          Run isolated cases (live model calls, defaults to 12 small cases in all modes)
                          Requires --orchestrators IDS --worker ID --max-tokens N
                          Use --cases IDS, --sizes small,medium,large, --modes standalone,delegated,orchestrated
                          --compare-feature NAME runs each case with a token feature on and off
                          (${tokenFeatures.join(', ')})
                          --repeats N runs each case N times (1 to 10)
  evaluation-results      Read grouped results from saved evaluation samples
  chats                   List persistent chats
  runs --chat UUID        Inspect saved Orchestrator runs
  usage                   Read stored model token totals and quota windows
  usage --provider NAME   Look up qoder or kimi subscription usage (no model call)
                          Use --account ID for a named Qoder account
  stop --chat UUID        Cancel the active turn
  close --chat UUID       Close its idle runtime; keep workspace and history
  acp                     Run the stdio ACP bridge (server-side)
  t3-setup                Configure the isolated T3-derived client
  t3 [--dev]              Run the configured fork
                          Use --fork-home PATH to persist isolated client state
  link-phone              Show a QR code that links the phone app to the running fork
                          (--fork-home PATH, default /fork-state)
  local-credential        Print a one-time owner pairing credential of the running fork as JSON
                          (--fork-home PATH, default /fork-state)
  install-providers       Download the AI CLIs of a local stack into their volume, unless they are there
  backup [now|health]     Back up the server's state on a schedule, once, or report whether that works
  restore list            List the backups
  restore FILE --yes      Put a backup back while the other services are stopped (docs/19-backup.md)
  decrypt-backup FILE OUT Open an encrypted copy with its recovery code (asked for, or QUOTIENT_RECOVERY_CODE)

Options: --config PATH (default quotient.yaml), --url URL, --model ID, --orchestrator-mode efficient|fast
Tokens: QUOTIENT_TOKEN and QUOTIENT_SPAWNER_TOKEN (32+ characters each).
Model tools have no host-shell fallback; user-driven T3 terminal/git remain host operations.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, workspace: { type: 'string' }, chat: { type: 'string' }, prompt: { type: 'string' },
    model: { type: 'string' }, 'orchestrator-mode': { type: 'string' }, url: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    connection: { type: 'string' }, dev: { type: 'boolean' }, port: { type: 'string' }, host: { type: 'string' }, 'fork-home': { type: 'string' },
    'no-browser': { type: 'boolean' }, lan: { type: 'boolean' }, 'tailscale-serve': { type: 'boolean' }, provider: { type: 'string' }, account: { type: 'string' },
    cases: { type: 'string', multiple: true }, sizes: { type: 'string', multiple: true }, modes: { type: 'string', multiple: true },
    run: { type: 'boolean' }, yes: { type: 'boolean' }, orchestrators: { type: 'string' }, worker: { type: 'string' }, 'max-tokens': { type: 'string' }, 'timeout-ms': { type: 'string' }, 'compare-feature': { type: 'string' }, repeats: { type: 'string' },
  } });
  const command = positionals[0];
  if (!command || values.help) { console.log(help); return; }
  if (command === 'acp') {
    const connection = values.connection ? readBridgeConnection(values.connection) : { url: values.url, token: secret('QUOTIENT_TOKEN'), configPath: values.config };
    const config = loadConfig(connection.configPath);
    const bridge = new AcpBridge(config, connection.url ?? `http://127.0.0.1:${config.server.port}`, connection.token, message => {
      if (process.stdout.writableLength > 1024 * 1024) throw new Error('Slow ACP client');
      process.stdout.write(`${JSON.stringify(message)}\n`);
    }, acpScope.optional().parse(values.provider));
    const stop = () => { process.stdin.destroy(); void bridge.close(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    await bridge.run(process.stdin); return;
  }
  // Before the configuration: these need only the volumes, and no token.
  if (command === 'backup' || command === 'restore') {
    const hooks = command === 'backup' && positionals[1] !== 'health' ? serviceHooks(backupSettings(), copyOptions(stateVolumes())) : undefined;
    try { await backupCommand(command, positionals.slice(1), values.yes ?? false, hooks); }
    // The service stays; a single run is over.
    finally { if (positionals[1]) hooks?.close(); }
    return;
  }
  if (command === 'decrypt-backup') {
    const [, file, output] = positionals;
    if (!file || !output) throw new Error('Use: decrypt-backup <encrypted file> <output .tar.gz>');
    await decryptBackup(file, output, await askRecoveryCode());
    console.log(`Opened and checked: ${output}. Restore it with: restore ${output} --yes`);
    return;
  }
  if (command === 'link-phone') {
    // Before the configuration: it asks the running server, and must not write the fork state.
    process.exitCode = await linkPhone(values['fork-home'] ?? '/fork-state'); return;
  }
  if (command === 'local-credential') {
    // Before the configuration: it needs only the running server's state, and stdout is the credential alone.
    console.log(JSON.stringify({ credential: await localCredential(values['fork-home'] ?? '/fork-state') })); return;
  }
  if (command === 'install-providers') {
    const install = providerInstall();
    if (!install || process.getuid?.() !== 0) throw new Error('install-providers runs as root in the orchestrator container of a local stack; a server has the AI CLIs built in');
    console.log(await installProviders(install) ? 'The AI CLIs are installed' : 'The AI CLIs are already installed'); return;
  }
  const config = loadConfig(values.config);
  if (command === 'gateway') {
    if (!config.gateway) throw new Error('Set gateway.directory in the configuration to run the gateway');
    const gateway = await startGateway({ directory: config.gateway.directory });
    console.log(`Quotient gateway serving sandbox sockets in ${config.gateway.directory}`);
    let closing = false;
    const shutdown = async () => { if (closing) return; closing = true; await gateway.close(); };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    return;
  }
  if (process.env.QUOTIENT_BUNDLED_ADAPTERS === '1') configureBundledAdapters(config);
  const adapter = providers(config);
  if (command === 'doctor') {
    try { requireProviders(); } catch (error) { console.log((error as Error).message); }
    console.log(`Config OK; models: ${config.models.map(m => m.id).join(', ')}; workspace roots: ${config.workspace_roots.join(', ')}`);
    for (const provider of new Set(config.models.map(m => m.provider))) {
      const instance = adapter[provider];
      if (!instance) { console.log(`${provider}: no supported adapter`); continue; }
      const accounts = [...new Set(config.models.filter(m => m.provider === provider).map(m => m.account))];
      for (const account of accounts) {
        const auth = await instance.auth(account);
        console.log(`${provider}${account ? `/${account}` : ''}: ${auth.loggedIn ? 'logged in' : 'not available/logged in'}${instance.capabilities.canOrchestrate ? '' : ' (orchestration unavailable)'}`);
      }
    }
    try { console.log(`Docker: ${await capture('docker', ['version', '--format', '{{.Server.Version}}'])}`); } catch { console.log('Docker: unavailable; workspace tools and spike cannot run'); }
    console.log('Relative model costs are uncalibrated; quota percentages come only from CLI telemetry.');
    return;
  }
  const token = command === 'spawner' ? '' : secret('QUOTIENT_TOKEN');
  const url = values.url ?? `http://127.0.0.1:${config.server.port}`;
  if (command === 't3-setup' || command === 't3') {
    const home = configureFork(config, values.config ?? process.env.QUOTIENT_CONFIG ?? 'quotient.yaml', url, token, values['fork-home']);
    if (command === 't3-setup') { console.log(`Fork configured at ${home}; API credentials remain server-side`); return; }
    const args = [...(values.port ? ['--port', values.port] : []), ...(values.host ? ['--host', values.host] : []), ...(values['no-browser'] ? ['--no-browser'] : []), ...(values.lan ? ['--lan'] : []), ...(values['tailscale-serve'] ? ['--tailscale-serve'] : [])];
    const alive = heartbeat(home);
    try { await launchFork(home, args, values.dev ?? false, config.workspace_roots[0]!); }
    finally { await alive(); }
    return;
  }
  if (command === 'serve') {
    const store = new Store(config.data_dir);
    // Tells a restore that the database is in use.
    const alive = heartbeat(config.data_dir);
    const sessions = new LinuxSessions(config, store, claudeLogins);
    try { await sessions.check(); } catch (error) { console.error(`Native model execution unavailable: ${(error as Error).message}. Usage lookup remains available.`); }
    try { requireProviders(); } catch (error) { console.error((error as Error).message); }
    // It sets up the folders of a local stack. Compose waits only at `up`, not when Docker restarts the containers.
    if (process.env.QUOTIENT_BIND_WORKSPACE && !await spawnerReady(config.spawner.url)) console.error('The spawner does not answer yet; continuing without it');
    const usageLookup = new UsageLookup(store, config.usage_lookup, undefined, undefined, config);
    const engine = new Orchestrator(config, store, providers(config, sessions, usageLookup), new SpawnerClient(config.spawner.url, secret('QUOTIENT_SPAWNER_TOKEN')), `${url}/tools`);
    engine.remote = new RemoteEnvironments(store, join(config.data_dir, 'link'), engine);
    const nativeAuth = new NativeAuth(config, (provider, fresh, account) => engine.loggedIn(provider, fresh, account), (provider, account) => engine.signedIn(provider, account));
    const githubAuth = new GitHubAuth();
    engine.githubSignedIn = async () => !githubMissing(await githubAuth.view());
    const backups = new CoreBackups(join(config.data_dir, 'backup'), process.env.QUOTIENT_BACKUP_SHARE || '/backup-share', engine.remote);
    const server = apiServer(engine, token, usageLookup, nativeAuth, githubAuth, backups);
    await listen(server, config.server.port, config.server.host);
    claudeLogins.start(config);
    backups.start();
    // Only once the port is ours, so that a second server cannot stop what the first one follows.
    engine.remote.recover();
    usageLookup.startQoderRefresh();
    engine.startNativeModelRefresh();
    engine.startAutomaticModelResearch();
    console.log(`Quotient v0 listening on ${config.server.host}:${config.server.port}`);
    let closing = false;
    const shutdown = async () => {
      if (closing) return; closing = true;
      server.close(); await backups.close(); await Promise.all([engine.close(), usageLookup.close(), nativeAuth.close(), githubAuth.close(), claudeLogins.close()]); engine.remote!.close(); server.closeAllConnections(); store.close(); await alive();
    };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    return;
  }
  if (command === 'spawner') {
    // Before the server listens: a local stack's orchestrator waits for that.
    if (process.env.QUOTIENT_BIND_WORKSPACE) await shareFolders(config, process.env.QUOTIENT_BIND_WORKSPACE);
    const spawner = new DockerSpawner(config); await spawner.recover();
    const server = spawnerServer(spawner, secret('QUOTIENT_SPAWNER_TOKEN'));
    await listen(server, config.spawner.port, config.spawner.host);
    console.log(`Quotient spawner listening on ${config.spawner.host}:${config.spawner.port}`);
    let closing = false;
    const shutdown = async () => { if (closing) return; closing = true; server.close(); await spawner.close(); server.closeAllConnections(); };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    return;
  }
  if (command === 'usage' || command === 'chats' || command === 'runs' || command === 'evaluation-results') {
    if (values.provider && (command !== 'usage' || (values.provider !== 'qoder' && values.provider !== 'kimi'))) throw new Error('--provider must be qoder or kimi for usage');
    if (values.account !== undefined && (command !== 'usage' || values.provider !== 'qoder' || !/^[a-zA-Z0-9._-]+$/.test(values.account))) throw new Error('--account requires a Qoder account ID and --provider qoder');
    if (command === 'runs' && !values.chat) throw new Error('--chat is required');
    const route = command === 'runs' ? `chats/${encodeURIComponent(values.chat!)}/runs`
      : values.provider ? `usage/${values.provider}${values.account ? `?account=${encodeURIComponent(values.account)}` : ''}` : command;
    const response = await fetch(`${url}/${route}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(values.provider ? 50000 : 15000) });
    if (!response.ok) throw new Error(`Server ${response.status}: ${await response.text()}`);
    console.log(JSON.stringify(await response.json(), null, 2)); return;
  }
  if (command === 'evaluate') {
    const input = evaluationSchema.parse({ run: values.run, orchestrators: values.orchestrators?.split(','), worker: values.worker, cases: values.cases?.flatMap(value => value.split(',')), sizes: values.sizes?.flatMap(value => value.split(',')), modes: values.modes?.flatMap(value => value.split(',')), max_tokens: Number(values['max-tokens']), ...(values['timeout-ms'] ? { timeout_ms: Number(values['timeout-ms']) } : {}), ...(values['compare-feature'] ? { compare_feature: values['compare-feature'] } : {}), ...(values.repeats ? { repeats: Number(values.repeats) } : {}) });
    const controller = new AbortController(), stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      const report = await postTool(`${url}/evaluate`, token, input, AbortSignal.any([controller.signal, AbortSignal.timeout(input.timeout_ms + 30000)]), 16 * 1024 * 1024) as { status: string; quality: { failed: number; notRun: number } };
      console.log(JSON.stringify(report, null, 2)); if (report.status !== 'ok' || report.quality.failed || report.quality.notRun) process.exitCode = 1;
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
    return;
  }
  if (command === 'stop' || command === 'close') { if (!values.chat) throw new Error('--chat is required'); console.log(await post(`${url}/chats/${values.chat}/${command}`, token, {})); return; }
  if (command !== 'chat' && command !== 'spike') throw new Error(`Unknown command: ${command}`);
  const prompt = command === 'spike' ? 'Use native Write to create quotient-spike.txt containing exactly sandbox-ok, native Read to verify it, and Quotient MCP exec to verify its exact content with a shell command. Report the result. Do not use native shell, delegate, or change other files.' : values.prompt;
  if (!prompt) throw new Error('--prompt is required');
  const model = values.model ?? (command === 'spike' ? config.orchestrator.model : undefined);
  const mode = values['orchestrator-mode'];
  let id = values.chat;
  if (!id) {
    const chat = await post<{ id: string }>(`${url}/chats`, token, { ...(values.workspace ? { workspace: resolve(values.workspace) } : {}), ...(model ? { model } : {}), ...(mode ? { orchestrator_mode: mode } : {}) }); id = chat.id;
    console.error(`Chat ${id}`);
  } else {
    for (const change of [...(model ? [{ model }] : []), ...(mode ? [{ orchestrator_mode: mode }] : [])]) {
      const response = await fetch(`${url}/chats/${id}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(change), signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`Server ${response.status}: ${await response.text()}`);
      await response.body?.cancel();
    }
  }
  const response = await fetch(`${url}/chats/${id}/turns`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }) });
  if (!response.ok) throw new Error(`Server ${response.status}: ${await response.text()}`);
  if (!response.body) throw new Error('Missing event stream');
  let buffer = '', terminal = false;
  let runActivity: ReturnType<typeof orchestratorRunActivity> | undefined;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (!line) continue;
      const event = JSON.parse(line);
      if (event.type === 'text' && event.role === 'orchestrator') process.stdout.write(`${event.text}\n`);
      else if (event.type === 'error') console.error(event.message);
      else if (event.type === 'quota_note') console.error(event.text);
      else if (event.type === 'orchestrator_run') runActivity = event.activity;
      else if (event.type === 'orchestrator_summary') console.error(`Orchestrator summary\n${formatOrchestratorSummary(event.summary)}`);
      else if (event.type === 'worker_started' || event.type === 'worker_done') console.error(JSON.stringify(event));
      else if (event.type === 'done' && !event.role) {
        terminal = true;
        if (runActivity && ['interrupted', 'quota_hit'].includes(runActivity.status)) console.error(runActivity.text);
        console.error(`Status: ${event.status}; tokens: ${event.tokens}; delegations: ${event.delegations}`);
        if (event.status !== 'ok') process.exitCode = 1;
      }
    }
  }
  if (!terminal) throw new Error('Stream ended without prompt completion');
}
main().catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
