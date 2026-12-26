import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Config } from './config.js';
import { orchestratorSelection } from './types.js';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const bridgeConnectionSchema = z.object({ url: z.url().refine(value => { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash; }), token: z.string().min(32), configPath: z.string().refine(isAbsolute) }).strict();
function privateDirectory(path: string): void {
  let parent = path;
  for (;;) {
    try { if (realpathSync(parent) !== parent) throw new Error('Fork state must not contain symlinks'); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; parent = dirname(parent); }
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Fork state must be an owned directory');
  chmodSync(path, 0o700);
}
function readJson(path: string, privateFile: boolean): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd), max = privateFile ? 65536 : 2 * 1024 * 1024;
    if (!stat.isFile() || stat.size > max || (process.getuid && stat.uid !== process.getuid()) || (privateFile && (stat.mode & 0o077))) throw new Error('Unsafe fork configuration file');
    const bytes = Buffer.alloc(stat.size + 1); let offset = 0;
    while (offset < bytes.length) { const count = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) break; offset += count; }
    if (offset !== stat.size) throw new Error('Fork configuration changed while reading');
    return JSON.parse(bytes.subarray(0, offset).toString('utf8'));
  } finally { closeSync(fd); }
}
function writeJson(path: string, value: unknown): void {
  try { const stat = lstatSync(path); if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe fork configuration file'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const temporary = join(dirname(path), `.${basename(path)}-${randomUUID()}`);
  try { writeFileSync(temporary, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 }); renameSync(temporary, path); }
  finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
}
// T3 keeps "No project" threads in <home>/scratch, which only the client sees. When the core's
// scratch root is mounted here too, point that folder at it so the core can open those threads.
function shareScratch(home: string, scratchRoot: string): void {
  try { if (!statSync(scratchRoot).isDirectory()) return; } catch { return; }
  const local = join(home, 'scratch');
  let stat;
  try { stat = lstatSync(local); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (stat?.isSymbolicLink()) return;
  if (stat?.isDirectory()) {
    const entries = readdirSync(local);
    if (entries.some(entry => existsSync(join(scratchRoot, entry)))) return;
    for (const entry of entries) cpSync(join(local, entry), join(scratchRoot, entry), { recursive: true, preserveTimestamps: true });
    rmSync(local, { recursive: true });
  } else if (stat) return;
  symlinkSync(scratchRoot, local, 'dir');
}
export function configureFork(config: Config, configPath: string, url: string, token: string, home = join(projectRoot, '.quotient/t3')): string {
  home = resolve(home);
  const live = join(homedir(), '.t3'), inside = (a: string, b: string) => { const path = relative(a, b); return path === '' || (!path.startsWith('..') && !isAbsolute(path)); };
  if (inside(live, home) || inside(home, live)) throw new Error('The live T3 installation cannot be used as fork state');
  privateDirectory(home);
  const state = join(home, 'userdata'); privateDirectory(state);
  shareScratch(home, config.scratch_root);
  const connection = join(home, 'bridge.json');
  const settingsPath = join(state, 'settings.json');
  let previous: Record<string, unknown>;
  try { previous = z.record(z.string(), z.unknown()).parse(readJson(settingsPath, false)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; previous = {}; }
  const instances = z.record(z.string(), z.unknown()).parse(previous.providerInstances ?? {});
  const nativeDrivers = new Set(['quotientClaude', 'quotientCodex', 'quotientQoder', 'quotientKimi']);
  const nativeInstances = Object.fromEntries(Object.entries(instances).filter(([, value]) => {
    const instance = z.object({ driver: z.string() }).safeParse(value);
    return instance.success && nativeDrivers.has(instance.data.driver);
  }));
  const quotient = z.object({ driver: z.string() }).passthrough().safeParse(instances.quotient);
  if (instances.quotient !== undefined && !quotient.success) throw new Error('Malformed Quotient instance; refusing to replace its settings');
  if (quotient.success && !['acpRegistry', 'quotient'].includes(quotient.data.driver)) throw new Error('Unknown Quotient instance driver; refusing to replace its settings');
  delete previous.textGenerators;
  writeJson(connection, bridgeConnectionSchema.parse({ url, token, configPath: resolve(configPath) }));
  writeJson(settingsPath, {
      ...previous,
      providerInstances: {
        ...nativeInstances,
        quotient: { driver: 'quotient', displayName: 'Quotient', enabled: true, usageAccess: quotient.success && quotient.data.usageAccess === 'denied' ? 'denied' : 'allowed', config: {
          connectionFile: connection, nodePath: process.execPath, cliPath: join(projectRoot, 'dist/src/cli.js') },
        },
      },
      defaultModelSelection: { instanceId: 'quotient', model: orchestratorSelection },
      textGenerationModelSelection: { instanceId: 'quotient', model: config.orchestrator.model },
      mcpGatewayEnabled: false,
  });
  return home;
}
export function readBridgeConnection(path: string): z.infer<typeof bridgeConnectionSchema> { return bridgeConnectionSchema.parse(readJson(path, true)); }
export function forkEnvironment(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(QUOTIENT_TOKEN|QUOTIENT_SPAWNER_TOKEN|T3CODE_|VITE_|EXPO_PUBLIC_|OTEL_)/.test(key)) delete env[key];
  // The fork starts in the workspace root, which holds projects and is not one itself. Web mode would
  // otherwise add that folder as a project, with an empty thread, on startup.
  return { ...env, T3CODE_HOME: home, T3CODE_TELEMETRY_ENABLED: 'false', T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: '0', DO_NOT_TRACK: '1' };
}
/** `AuthAdministrativeClientScopes` of t3/packages/contracts/src/auth.ts: everything an environment's owner may do. */
export const ownerScopes = ['orchestration:read', 'orchestration:operate', 'settings:write', 'providers:manage', 'environment:maintain', 'preview:operate',
  'diagnostics:read', 'terminal:read', 'terminal:operate', 'source-control:write', 'filesystem:read', 'filesystem:write', 'relay:read', 'access:read', 'access:write', 'relay:write', 'relay:configure'];
export type PairRunner = (home: string, args: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
function forkExecutable(): string {
  const node = join(projectRoot, '.quotient/toolchain/node_modules/node/bin/node');
  return existsSync(node) ? node : process.execPath;
}
const runPair: PairRunner = (home, args) => new Promise(resolve => {
  execFile(forkExecutable(), [join(projectRoot, 't3/apps/server/dist/bin.mjs'), ...args], { env: forkEnvironment(home), timeout: 30000, killSignal: 'SIGKILL' },
    (error, stdout, stderr) => resolve({ stdout, stderr: stderr || (error?.message ?? ''), exitCode: error ? 1 : 0 }));
});
/**
 * A one-time pairing credential of the fork already running on `home`, made by its own `pair` command. It is returned,
 * never logged: errors repeat the command's output only with its token and pairing links removed.
 */
export async function localCredential(home: string, run: PairRunner = runPair, attempts = 10, wait = 1000): Promise<string> {
  const args = ['pair', '--base-dir', resolve(home), '--ttl', '2m', '--label', 'Quotient desktop', ...ownerScopes.flatMap(scope => ['--scope', scope])];
  for (let attempt = 1; ; attempt++) {
    const result = await run(resolve(home), args);
    if (result.exitCode === 0) {
      const credential = /^Token: (\S+)\r?$/m.exec(result.stdout)?.[1];
      if (!credential) throw new Error('The pairing command printed no token');
      return credential;
    }
    const output = `${result.stderr}\n${result.stdout}`.replace(/^.*(Token|token=|Pairing URL|App link).*$/gm, '').trim();
    // A server that has only just started may not have recorded where it listens yet.
    if (attempt >= attempts || !output.includes('No running Quotient server')) throw new Error(`Pairing failed: ${output.slice(-2000)}`);
    await delay(wait);
  }
}
/**
 * The fork's own `link-phone` for the server running on `home`, on this terminal: the invitation it
 * prints is a password, so this process never reads it. Only the running server changes anything.
 * Returns the command's exit code.
 */
export async function linkPhone(home: string, entry = join(projectRoot, 't3/apps/server/dist/bin.mjs')): Promise<number> {
  if (!existsSync(entry)) throw new Error('Build the fork first with npm run fork:build');
  const child = spawn(forkExecutable(), [entry, 'link-phone', '--base-dir', resolve(home)], { env: forkEnvironment(resolve(home)), stdio: 'inherit' });
  // Passed on, so the command cancels its invitation before this process ends.
  const forward = (signal: NodeJS.Signals) => { child.kill(signal === 'SIGHUP' ? 'SIGTERM' : signal); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, forward);
  try {
    return await new Promise<number>((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
  } finally { for (const signal of signals) process.off(signal, forward); }
}
export async function launchFork(home: string, args: string[], development: boolean, workspace: string): Promise<void> {
  const executable = forkExecutable();
  const entry = join(projectRoot, 't3', development ? 'scripts/dev-runner.ts' : 'apps/server/dist/bin.mjs');
  if (!existsSync(entry)) throw new Error('Build the fork first with npm run fork:build');
  // Agents run as other users in the same group; without this they could not edit projects T3 creates.
  if (process.getuid?.() === 0) process.umask(0o002);
  const child = spawn(executable, [entry, ...(development ? ['dev', '--home-dir', home, '--no-seed'] : ['--base-dir', home]), ...args.filter(arg => !development || arg !== '--no-browser')], {
    cwd: development ? join(projectRoot, 't3') : workspace, stdio: 'inherit', env: {
      ...forkEnvironment(home), PATH: `${dirname(executable)}:${process.env.PATH ?? ''}`,
      QUOTIENT_BRIDGE_NODE_PATH: executable, QUOTIENT_BRIDGE_CLI_PATH: join(projectRoot, 'dist/src/cli.js'),
    },
  });
  const stop = () => child.kill('SIGTERM'); process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Fork exited ${code}`))); });
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}
