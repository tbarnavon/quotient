import { createServer, type Server } from 'node:http';
import { chmod, chown, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { relative, isAbsolute, resolve, dirname, basename, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Config } from './config.js';
import { authorized, body, failure, HttpError, json, post, postTool } from './http.js';
import { killGroup } from './process.js';
import { boundedOutput, captureBytes } from './output.js';
import { gatewayControl, type GatewayControl } from './gateway.js';
import { GatewayOnDemand } from './gateway-on-demand.js';
import type { NetworkPolicy } from './network-rules.js';

/** Shared by image selection and the gateway. Only a whole, direct child of the scratch root
 * allocated for received work has a separate key. The last six characters come from mkdtemp. */
export async function projectKey(path: string, config: Config): Promise<string> {
  try {
    const rel = relative(await realpath(config.scratch_root), path);
    if (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
      return /^(remote-(?:copy|task)-[0-9a-f]{64})-[A-Za-z0-9]{6}$/.exec(rel)?.[1] ?? 'scratch';
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return path;
}

export async function workspace(path: string, roots: string[]): Promise<string> {
  const canonical = await realpath(path);
  if (!(await stat(canonical)).isDirectory()) throw new HttpError(400, 'Workspace is not a directory');
  for (const root of roots) {
    let base: string;
    try { base = await realpath(root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const rel = relative(base, canonical);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      if (canonical === '/' || canonical.includes(',') || canonical.includes('\n')) throw new HttpError(400, 'Unsafe workspace mount');
      return canonical;
    }
  }
  throw new HttpError(403, 'Workspace is outside configured roots');
}
export async function protectWorkspace(path: string, config: Config, stateDirectory = config.data_dir): Promise<void> {
  for (const configured of [config.data_dir, stateDirectory, config.sessions.home_root, config.sessions.credential_home, config.knowledge_dir, ...(config.gateway ? [config.gateway.directory] : []), ...(process.env.GH_CONFIG_DIR ? [process.env.GH_CONFIG_DIR] : []), ...config.accounts.map(a => a.credential_home)]) {
    let parent = resolve(configured), suffix: string[] = [], base: string;
    for (;;) {
      try { base = join(await realpath(parent), ...suffix); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        suffix.unshift(basename(parent)); parent = dirname(parent);
      }
    }
    const rel = relative(path, base), inverse = relative(base, path);
    if ((!rel.startsWith('..') && !isAbsolute(rel)) || (!inverse.startsWith('..') && !isAbsolute(inverse))) throw new HttpError(403, 'Workspace overlaps protected state, knowledge or credentials');
  }
}
/**
 * `blocked_domains` are hosts the gateway refused the sandbox since its last command. `sandbox_replaced` says that the
 * sandbox was removed with this command; the next one needs a new sandbox.
 */
export type CommandResult = { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; truncated: boolean; blocked_domains?: string[]; sandbox_replaced?: boolean };
export type DockerRunner = (args: string[], timeout: number, signal?: AbortSignal) => Promise<CommandResult>;
export const dockerRun: DockerRunner = async (args, timeout, signal) => {
  signal?.throwIfAborted();
  const child = spawn('docker', args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  // The core decides what a model sees; here only memory is bounded.
  const stdout = boundedOutput(), stderr = boundedOutput();
  let timedOut = false;
  child.stdout.on('data', d => stdout.push(d)); child.stderr.on('data', d => stderr.push(d));
  const stop = () => killGroup(child.pid, 'SIGKILL');
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<CommandResult>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', exitCode => resolve({ stdout: stdout.text(), stderr: stderr.text(), exitCode, timedOut, truncated: stdout.dropped() || stderr.dropped() }));
    });
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
};
export function installationId(config: Config, namespace = process.env.QUOTIENT_INSTALLATION): string {
  return createHash('sha256').update(JSON.stringify([namespace ?? null, config.data_dir])).digest('hex');
}
function containerName(installation: string, id: string): string { return `quotient-${id}-${installation.slice(0, 16)}`; }
/** The disk with a sandbox's `$HOME` and caches. It outlives its container, and only the same user can read what is in it. */
function homeVolume(installation: string, id: string, uid: number): string { return `${containerName(installation, id)}-home-${uid}`; }
/** `--mount` takes CSV: a field with a comma or a quote must be quoted, and spaces need nothing. */
function mountField(key: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('Unsafe mount path');
  return /[,"]/.test(value) ? `"${key}=${value.replaceAll('"', '""')}"` : `${key}=${value}`;
}
/** Docker Desktop on Windows may report the folder as `C:\\Users\\...`, which must not end up with mixed separators. */
function belowBind(bind: string, subpath: string): string {
  return /^[A-Za-z]:\\/.test(bind) ? `${bind.replace(/\\+$/, '')}\\${subpath.replaceAll('/', '\\')}` : `${bind.replace(/\/+$/, '')}/${subpath}`;
}
/** A Docker volume by name, or the host folder behind an opted-in bind mount, as `docker inspect` reports it. */
export type WorkspaceSource = string | { bind: string };
function workspaceMount(path: string, volumes?: ReadonlyMap<string, WorkspaceSource>): string {
  if (!volumes) return `type=bind,src=${path},dst=${path}`;
  // Prefer the deepest configured root when one root contains another.
  for (const [root, source] of volumes) {
    const subpath = relative(root, path);
    if (subpath === '..' || subpath.startsWith('../') || isAbsolute(subpath)) continue;
    if (typeof source !== 'string') return ['type=bind', mountField('src', subpath ? belowBind(source.bind, subpath) : source.bind), mountField('dst', path)].join(',');
    return `type=volume,src=${source},dst=${path},volume-nocopy${subpath ? `,volume-subpath=${subpath}` : ''}`;
  }
  throw new Error('Workspace is outside the configured Docker volumes');
}
/** Installed packages of a project, read-only in a copy of it. Only from a named volume, where Docker itself keeps the path inside; a bind mount gets none. */
function packageMounts(path: string, { project, folders }: { project: string; folders: readonly string[] }, volumes?: ReadonlyMap<string, WorkspaceSource>): string[] {
  for (const [root, source] of volumes ?? []) {
    const subpath = relative(root, project);
    if (subpath === '..' || subpath.startsWith('../') || isAbsolute(subpath)) continue;
    return typeof source !== 'string' ? [] : folders.flatMap(folder => ['--mount', ['type=volume', `src=${source}`, mountField('dst', join(path, folder)), 'volume-nocopy', mountField('volume-subpath', join(subpath, folder)), 'readonly'].join(',')]);
  }
  return [];
}
/** Those of the named package folders that exist; a link is none. */
async function packageFolders(project: string, folders: readonly string[]): Promise<string[]> {
  const good: string[] = [];
  for (const folder of folders) {
    const full = join(project, folder);
    if (basename(folder) !== 'node_modules' || isAbsolute(folder) || /[\r\n]/.test(folder) || relative(project, full) !== folder || folder.startsWith('..')) throw new HttpError(400, 'Unsafe package folder');
    if (await realpath(full).catch(() => '') === full && (await stat(full)).isDirectory()) good.push(folder);
  }
  return good;
}
const cache = '/var/cache/quotient', gatewayMount = '/run/quotient', proxyPort = 3128;
/** Points common tools at the forwarder and the gateway's CA, without touching project files. */
function networkEnv(): Record<string, string> {
  const home = `${cache}/home`, proxy = `http://127.0.0.1:${proxyPort}`, local = 'localhost,127.0.0.1,::1', ca = `${gatewayMount}/bundle.pem`;
  return {
    // Caches follow HOME onto the disk volume; /tmp is too small for them.
    HOME: home, TMPDIR: `${cache}/tmp`, NPM_CONFIG_PREFIX: `${home}/.local`, PYTHONUSERBASE: `${home}/.local`, XDG_CACHE_HOME: `${home}/.cache`, GEM_HOME: `${home}/.gem`,
    PATH: `${home}/.local/bin:${home}/.cargo/bin:${home}/go/bin:${home}/.gem/bin:/usr/local/bin:/usr/bin:/bin`,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: local, no_proxy: local,
    SSL_CERT_FILE: ca, CURL_CA_BUNDLE: ca, GIT_SSL_CAINFO: ca, PIP_CERT: ca, REQUESTS_CA_BUNDLE: ca, CARGO_HTTP_CAINFO: ca,
    NODE_EXTRA_CA_CERTS: `${gatewayMount}/ca.pem`, NODE_USE_ENV_PROXY: '1',
    // npm's audit and fund checks POST, which the gateway refuses.
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false', pnpm_config_store_dir: `${home}/.pnpm-store`,
    YARN_HTTP_PROXY: proxy, YARN_HTTPS_PROXY: proxy, YARN_HTTPS_CA_FILE_PATH: ca, YARN_ENABLE_TELEMETRY: '0',
    GOPROXY: 'https://proxy.golang.org', DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    // Sandbox uids have no passwd entry, so Java would not find HOME by itself.
    JAVA_TOOL_OPTIONS: [`-Duser.home=${home}`, ...['http', 'https'].flatMap(p => [`-D${p}.proxyHost=127.0.0.1`, `-D${p}.proxyPort=${proxyPort}`]), '-Dhttp.nonProxyHosts=localhost|127.*|[::1]',
      `-Djavax.net.ssl.trustStore=${gatewayMount}/truststore.p12`, '-Djavax.net.ssl.trustStorePassword=changeit', '-Djavax.net.ssl.trustStoreType=PKCS12'].join(' '),
  };
}
/** The gateway creates one folder per sandbox; only that folder is mounted, so a sandbox sees no other socket. */
export function gatewaySource(directory: string, id: string, volume?: string): string {
  if (volume) return `type=volume,src=${volume},dst=${gatewayMount},volume-nocopy,volume-subpath=${id},readonly`;
  if (/[,\n]/.test(directory)) throw new Error('Unsafe gateway directory');
  return `type=bind,src=${join(directory, id)},dst=${gatewayMount},readonly`;
}
/**
 * Git refuses repositories owned by another user, and every sandbox has a uid of its own. Trusting them is safe for the
 * mounted workspace: whatever a repository's hooks or settings run, runs as the sandbox user with no credentials, which
 * the command calling git could do anyway. Environment variables need no new sandbox image.
 */
function gitTrust(path: string): Record<string, string> {
  // The second entry covers repositories and worktrees inside the workspace.
  return { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: path, GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: `${path}/*` };
}
/** What one sandbox may use. The operator sets it in Settings, apart for workers and the chat's own sandbox. */
export type SandboxResources = { cpus: number; memory_gb: number };
const defaultResources: SandboxResources = { cpus: 1, memory_gb: 1 };
/** `renew` replaces a running sandbox, so that it starts from the project's current image. */
export type SandboxOwner = { chatId: string; role: 'orchestrator' | 'worker'; uid: number; resources?: SandboxResources; renew?: boolean;
  /** The project a worker's copy was made of, and its package folders, which the copy gets read-only. */ project?: string; packages?: string[] };
export function containerArgs(config: Config, id: string, path: string, uid: number, installation = installationId(config), volumes?: ReadonlyMap<string, WorkspaceSource>, image = config.spawner.image, gateway?: string, { cpus, memory_gb }: SandboxResources = defaultResources, packages?: { project: string; folders: readonly string[] }): string[] {
  const env = gateway ? networkEnv() : { HOME: '/tmp/home', NPM_CONFIG_PREFIX: '/tmp/home/.local', PYTHONUSERBASE: '/tmp/home/.local', XDG_CACHE_HOME: '/tmp/home/.cache', PATH: '/tmp/home/.local/bin:/usr/local/bin:/usr/bin:/bin' };
  // --init reaps finished background processes. Left as zombies, they would use up the process limit.
  return ['run', '--detach', '--init', '--name', containerName(installation, id), '--label', 'quotient.managed=true', '--label', `quotient.installation=${installation}`,
    '--network', config.spawner.network, '--cpus', String(cpus), '--memory', `${memory_gb}g`, '--memory-swap', `${memory_gb}g`, '--pids-limit', String(128 * cpus),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--user', `${uid}:${config.spawner.gid}`, '--tmpfs', `/tmp:rw,nosuid,nodev,size=${256 * memory_gb}m`,
    '--mount', workspaceMount(path, volumes), ...(packages ? packageMounts(path, packages, volumes) : []), '--workdir', path,
    // Docker keeps a named volume, so the spawner deletes it some time after the sandbox. The labels let it find them again after a restart.
    ...(gateway ? ['--mount', gateway, '--mount', `type=volume,src=${homeVolume(installation, id, uid)},dst=${cache},volume-label=quotient.managed=true,volume-label=quotient.installation=${installation}`] : []),
    ...Object.entries({ ...env, ...gitTrust(path) }).flatMap(([name, value]) => ['--env', `${name}=${value}`]), image,
    ...(gateway ? ['sh', '-c', `while :; do node --v8-pool-size=1 ${gatewayMount}/forward.mjs; sleep 1; done`] : ['sleep', 'infinity'])];
}
/**
 * Every command carries its own mark in QUOTIENT_EXEC, and this adds a second one which `env -i` does not drop: an open
 * file without a name. Its children inherit both, in whatever process group.
 */
export const markExec = `{ f=/tmp/.quotient-exec-$QUOTIENT_EXEC; : >"$f" && exec 199<"$f"; rm -f "$f"; } 2>/dev/null`;
/**
 * Kills what a timed-out command left behind: every process with one of its two marks, and the children of those.
 * Processes of earlier commands carry other marks. Arguments: the mark, and for how many seconds the command may have
 * run. Exits 0 only after two looks in a row that found nothing and no process which may be the command's but keeps its
 * environment to itself. Mostly builtins, as the command may have used up the process limit.
 */
export const killExecScript = `mark="QUOTIENT_EXEC=$1" file="/tmp/.quotient-exec-$1"
# Fills fields with what follows the name in stat: state, parent, ... and the start time at 19.
look() {
  local stat=
  IFS= read -r -d '' stat 2>/dev/null <"$1/stat"
  [[ $stat ]] || return 1
  stat=\${stat##*') '}; set -f; fields=($stat); set +f
}
mine() {
  local key uid rest
  while read -r key uid rest; do [[ $key == Uid: ]] && { ((uid == UID)); return; }; done 2>/dev/null <"$1/status"
  return 1
}
look /proc/$$ || exit 1
since=$((fields[19] - ($2 + 1) * 100)) clean=0
for ((pass = 0; pass < 100 && clean < 2; pass++)); do
  unset parent ours; declare -A parent=() ours=()
  unknown=
  for dir in /proc/[0-9]*; do
    pid=\${dir#/proc/}
    ((pid == 1 || pid == $$)) && continue
    look "$dir" || continue
    [[ \${fields[0]} == [ZX] ]] && continue
    parent[$pid]=\${fields[1]}
    if [[ -e $dir/fd/199 && $(readlink "$dir/fd/199") == "$file"* ]]; then ours[$pid]=1; continue; fi
    { while IFS= read -r -d '' entry; do [[ $entry == "$mark" ]] && { ours[$pid]=1; break; }; done; :; } 2>/dev/null <"$dir/environ" && continue
    # Another user's process is not the command's, and neither is one that was there before it.
    ((fields[19] >= since)) && mine "$dir" && unknown=1
  done
  grown=1
  while ((grown)); do
    grown=0
    for pid in "\${!parent[@]}"; do
      [[ ! \${ours[$pid]} && \${ours[\${parent[$pid]}]} ]] && ours[$pid]=1 grown=1
    done
  done
  if ((\${#ours[@]})); then kill -KILL "\${!ours[@]}" 2>/dev/null; clean=0
  elif [[ $unknown ]]; then clean=0
  else ((++clean)); fi
  ((clean < 2)) && sleep 0.02
done
((clean >= 2))`;
/** A Debian package name. apt reads a trailing "-" as "remove this package", so it is refused. */
export const packageList = z.array(z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,98}[a-z0-9+.]$/, 'Use exact Debian package names')).min(1).max(50);
const installScript = `log=/var/tmp/quotient-install.log
export DEBIAN_FRONTEND=noninteractive
{ apt-get update && apt-get install -y --no-install-recommends -o APT::Cmd::Pattern-Only=true -- "$@" && apt-get clean; } > "$log" 2>&1 || { tail -c 4000 "$log" >&2; exit 1; }
rm -rf "$log" /var/lib/apt/lists/*`;
/** Installs run as root with network access, so they get no workspace, credentials or Docker socket. */
export function installArgs(name: string, image: string, packages: string[], installation: string): string[] {
  return ['run', '--name', name, '--label', 'quotient.managed=true', '--label', `quotient.installation=${installation}`,
    '--network', 'bridge', '--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '512',
    '--cap-drop', 'ALL', ...['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETGID', 'SETUID', 'SETFCAP'].flatMap(cap => ['--cap-add', cap]),
    '--security-opt', 'no-new-privileges', '--user', '0:0', '--workdir', '/', image, 'bash', '-c', installScript, 'quotient-install', ...packages];
}
export type InstallResult = { status: 'installed'; packages: string[] } | { status: 'installing' } | { status: 'failed'; error: string };
/** `pending` is an install that is running, or that failed and has not been reported yet. */
export type PackageStatus = { installed: string[]; pending?: string[] };
const samePackages = (a: string[], b: string[]) => a.length === b.length && a.every(name => b.includes(name));
/** Long enough for a test suite or a build, so nobody has to poll one in the background. */
export const maxExecMs = 10 * 60_000;
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), id: z.uuid(), chat_id: z.uuid(), role: z.enum(['orchestrator', 'worker']), workspace: z.string(), uid: z.number().int().min(200001).max(265535),
    resources: z.object({ cpus: z.number().int().min(1).max(64), memory_gb: z.number().int().min(1).max(256) }).strict().optional(), renew: z.boolean().optional(),
    project: z.string().optional(), packages: z.array(z.string().min(1).max(1024)).max(20).optional() }).strict(),
  z.object({ action: z.literal('exec'), id: z.uuid(), command: z.string().min(1).max(65536), timeout_ms: z.number().int().min(100).max(maxExecMs).default(30000) }).strict(),
  z.object({ action: z.literal('stop'), id: z.uuid() }).strict(),
  z.object({ action: z.literal('keep'), ids: z.array(z.uuid()).max(10000) }).strict(),
  z.object({ action: z.literal('packages'), workspace: z.string() }).strict(),
  z.object({ action: z.literal('network'), policy: z.object({ global: z.array(z.string().max(255)), projects: z.record(z.string(), z.array(z.string().max(255))) }).strict().optional() }).strict(),
  z.object({ action: z.literal('install'), workspace: z.string(), packages: packageList, wait_ms: z.number().int().min(0).max(120000) }).strict(),
]);
/** `home` is the volume it mounts, if any. */
type Container = { path: string; project: string; chatId: string; role: 'orchestrator' | 'worker'; uid: number; ready: boolean; network: boolean; home?: string };
/** The gateway beside this spawner. QUOTIENT_START_GATEWAY names the Compose project of a stack that only creates it. */
function stackGateway({ gateway }: Config, run: DockerRunner, installation: string, project = process.env.QUOTIENT_START_GATEWAY): GatewayControl | undefined {
  if (!gateway) return undefined;
  const control = gatewayControl(gateway.directory, 5000);
  return project ? new GatewayOnDemand(control, gateway.directory, project, run, id => containerName(installation, id)) : control;
}
/**
 * A local stack has no container that sets up its folders. Agents write in chats without a project, and in the projects
 * folder itself, never what it holds, where the stack runs with the user's own group (Linux).
 */
export async function shareFolders(config: Config, bindRoot: string, group = process.env.QUOTIENT_WORKSPACE_GID): Promise<void> {
  const { scratch_root, spawner: { gid } } = config;
  await mkdir(scratch_root, { recursive: true });
  await chown(scratch_root, -1, gid); await chmod(scratch_root, 0o2775);
  if (!group) return;
  try {
    const { mode } = await stat(bindRoot);
    // chmod last: changing the group drops the setgid bit.
    await chown(bindRoot, -1, gid); await chmod(bindRoot, (mode & 0o7777) | 0o2070);
  } catch (error) { console.error(`Agents may be unable to write in the projects folder: ${String(error)}`); }
}
export class DockerSpawner {
  private containers = new Map<string, Container>();
  /** Held only here and in the gateway: the core sends it again before each new sandbox. */
  private policy: NetworkPolicy = { global: [], projects: {} };
  private gatewayVolume?: string;
  private synced: Promise<unknown> = Promise.resolve();
  private resync?: NodeJS.Timeout;
  private busy = new Set<string>();
  /** How long a home stays after its sandbox, for a worker or chat that is called back. */
  homeMs = 24 * 60 * 60_000;
  /** Homes that no sandbox uses, each with the timer that deletes it. */
  private homes = new Map<string, NodeJS.Timeout>();
  private deletions = new Map<string, Promise<void>>();
  private workspaceVolumes?: ReadonlyMap<string, WorkspaceSource>;
  private installs = new Map<string, { packages: string[]; settled: boolean; done: Promise<InstallResult> }>();
  private closing = new AbortController();
  constructor(private config: Config, private run: DockerRunner = dockerRun, private installation = installationId(config),
    private volumeContainer = process.env.QUOTIENT_VOLUME_WORKSPACES === '1' ? hostname() : undefined,
    private gateway: GatewayControl | undefined = stackGateway(config, run, installation),
    private bindRoot = process.env.QUOTIENT_BIND_WORKSPACE || undefined) {}
  /** Sends the gateway everything it should know; false when there is none or it does not answer. */
  private syncGateway(): Promise<boolean> {
    const { gateway } = this;
    if (!gateway || (this.volumeContainer && !this.gatewayVolume)) return Promise.resolve(false);
    const next = this.synced.then(() => gateway.setState({ policy: this.policy, sandboxes: Object.fromEntries([...this.containers].map(([id, c]) => [id, c.project])) }))
      .then(() => true, () => false);
    this.synced = next;
    return next;
  }
  private isBelowBind(path: string): boolean {
    for (const [root, source] of this.workspaceVolumes ?? []) {
      const subpath = relative(root, path);
      if (subpath === '..' || subpath.startsWith('../') || isAbsolute(subpath)) continue;
      return typeof source !== 'string' && subpath !== '';
    }
    return false;
  }
  private async removeObject(args: string[]): Promise<void> {
    // A busy host can take long to remove a container, and Docker refuses a second removal while the first still runs.
    for (let attempt = 1; ; attempt++) {
      const result = await this.run(args, 20000);
      if (!result.timedOut && (result.exitCode === 0 || /^Error response from daemon: (No such container: |get \S+: no such volume)/m.test(result.stderr))) return;
      if (attempt === 3 || !(result.timedOut || /already in progress/.test(result.stderr))) throw new Error(`Sandbox cleanup failed: ${result.timedOut ? 'Docker did not answer in time' : result.stderr}`);
      await delay(500);
    }
  }
  /** Never deletes the home: that waits, in case the sandbox is needed again. */
  private async remove(id: string): Promise<void> {
    await this.removeObject(['rm', '-f', '-v', containerName(this.installation, id)]);
    const container = this.containers.get(id);
    this.containers.delete(id);
    if (container?.home) this.releaseHome(container.home);
    if (container?.network) await this.syncGateway();
  }
  /** Starts the time after which an unused home is deleted, or starts it again. */
  private releaseHome(name: string): void {
    clearTimeout(this.homes.get(name));
    this.homes.set(name, setTimeout(() => {
      this.homes.delete(name);
      const deletion = this.removeObject(['volume', 'rm', '-f', name])
        .catch(error => { console.error(`Could not remove a sandbox home, trying again later: ${String(error)}`); this.releaseHome(name); })
        .finally(() => { this.deletions.delete(name); });
      this.deletions.set(name, deletion);
    }, this.homeMs).unref());
  }
  private async claimHome(name: string): Promise<void> {
    await this.deletions.get(name);
    clearTimeout(this.homes.get(name)); this.homes.delete(name);
  }
  /** True when nothing of a timed-out command is left in the sandbox. */
  private async killExec(name: string, mark: string, ranMs: number): Promise<boolean> {
    try {
      // The command may have put its own tools into PATH.
      const result = await this.run(['exec', '--env', 'PATH=/usr/bin:/bin', name, '/usr/bin/timeout', '--signal=KILL', '5s', '/bin/bash', '-c', killExecScript, 'quotient-cleanup', mark, String(Math.ceil(ranMs / 1000))], 8000);
      if (result.exitCode === 0 && !result.timedOut) return true;
      console.error(`Could not stop a timed-out command: ${result.timedOut ? 'Docker did not answer in time' : result.stderr || `exit ${result.exitCode}`}`);
    } catch (error) { console.error(`Could not stop a timed-out command: ${String(error)}`); }
    return false;
  }
  /** A command can kill the main process, and the container with it. */
  private async stopped(name: string): Promise<boolean> {
    const result = await this.run(['exec', name, 'true'], 8000);
    return /^Error response from daemon: .*(is not running|No such container)/m.test(result.stderr);
  }
  private async image(name: string): Promise<{ id: string; labels: Record<string, string> } | undefined> {
    const result = await this.run(['image', 'inspect', '--format', '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}', name], 10000);
    if (result.exitCode !== 0 && /no such image/i.test(result.stderr)) return undefined;
    if (result.exitCode !== 0 || result.timedOut) throw new Error(`Cannot inspect sandbox image: ${result.stderr}`);
    const image = z.object({ id: z.string().min(1), labels: z.record(z.string(), z.string()).nullable() }).parse(JSON.parse(result.stdout));
    return { id: image.id, labels: image.labels ?? {} };
  }
  /** Docker refuses more CPUs than the host has, so a setting above that means all of them. */
  private async resources(requested: SandboxResources = defaultResources): Promise<SandboxResources> {
    if (requested.cpus === 1 && requested.memory_gb === 1) return requested;
    const result = await this.run(['info', '--format', '{"cpus":{{.NCPU}},"memory":{{.MemTotal}}}'], 10000);
    if (result.exitCode !== 0 || result.timedOut) throw new Error(`Cannot read the CPUs and memory of the Docker host: ${result.stderr}`);
    const host = z.object({ cpus: z.number().int().min(1), memory: z.number().positive() }).parse(JSON.parse(result.stdout));
    return { cpus: Math.min(requested.cpus, host.cpus), memory_gb: Math.min(requested.memory_gb, Math.max(1, Math.floor(host.memory / 1024 ** 3))) };
  }
  private async projectImage(path: string): Promise<string> {
    const key = await projectKey(path, this.config);
    return `quotient-project:${createHash('sha256').update(JSON.stringify([this.installation, key])).digest('hex').slice(0, 40)}`;
  }
  private async install(tag: string, requested: string[]): Promise<InstallResult> {
    const base = await this.image(this.config.spawner.image);
    if (!base) throw new Error(`Sandbox image ${this.config.spawner.image} is missing`);
    const current = await this.image(tag);
    const packages = [...new Set([...(current?.labels['quotient.packages'] ?? '').split(' ').filter(Boolean), ...requested])].sort();
    // An updated base image is picked up here by reinstalling the project's packages on top of it.
    const layered = current?.labels['quotient.base'] === base.id;
    if (layered && samePackages(packages, current!.labels['quotient.packages']!.split(' '))) return { status: 'installed', packages };
    const name = containerName(this.installation, randomUUID());
    try {
      const result = await this.run(installArgs(name, layered ? tag : this.config.spawner.image, layered ? requested : packages, this.installation), 900000, this.closing.signal);
      if (result.timedOut) return { status: 'failed', error: 'The installation exceeded 15 minutes' };
      if (result.exitCode !== 0) return { status: 'failed', error: result.stderr.slice(-4000) || `Installation exited with ${result.exitCode}` };
      const commit = await this.run(['commit', '--change', 'USER node', '--change', 'CMD ["sleep","infinity"]', '--change', `LABEL quotient.base="${base.id}"`, '--change', `LABEL quotient.packages="${packages.join(' ')}"`, name, tag], 300000, this.closing.signal);
      if (commit.exitCode !== 0 || commit.timedOut) return { status: 'failed', error: `Saving the sandbox image failed: ${commit.stderr.slice(-4000)}` };
      // Best effort: Docker keeps the replaced image while a sandbox still uses it.
      if (current && !layered) await this.run(['image', 'rm', current.id], 30000);
      return { status: 'installed', packages };
    } finally {
      const removed = await this.run(['rm', '-f', name], 30000);
      if (removed.exitCode !== 0 || removed.timedOut) console.error(`Install container cleanup failed: ${removed.stderr}`);
    }
  }
  private async packageAction(r: { action: 'packages'; workspace: string } | { action: 'install'; workspace: string; packages: string[]; wait_ms: number }): Promise<PackageStatus | InstallResult> {
    const path = await workspace(r.workspace, [...this.config.workspace_roots, this.config.scratch_root]);
    await protectWorkspace(path, this.config);
    const tag = await this.projectImage(path);
    if (r.action === 'packages') {
      const pending = this.installs.get(tag)?.packages;
      const installed = (await this.image(tag))?.labels['quotient.packages'] ?? '';
      return { installed: installed.split(' ').filter(Boolean), ...(pending ? { pending } : {}) };
    }
    this.closing.signal.throwIfAborted();
    let job = this.installs.get(tag);
    if (job && !samePackages(job.packages, r.packages)) {
      if (!job.settled) throw new HttpError(409, `This project is already installing: ${job.packages.join(' ')}. Try again when that finishes`);
      job = undefined;
    }
    if (!job) {
      // The install outlives this request: a long one is picked up by asking for the same packages again.
      const started = { packages: r.packages, settled: false, done: this.install(tag, r.packages).catch((error): InstallResult => ({ status: 'failed', error: String(error) })) };
      void started.done.then(result => {
        started.settled = true;
        if (result.status === 'installed' && this.installs.get(tag) === started) this.installs.delete(tag);
      });
      this.installs.set(tag, started); job = started;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([job.done, new Promise<InstallResult>(resolve => { timer = setTimeout(() => resolve({ status: 'installing' }), r.wait_ms); })]);
      if (result.status === 'failed' && this.installs.get(tag) === job) this.installs.delete(tag);
      return result;
    } finally { clearTimeout(timer); }
  }
  async action(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    const r = requestSchema.parse(raw);
    if (r.action === 'packages' || r.action === 'install') return await this.packageAction(r);
    if (r.action === 'network') {
      if (r.policy) this.policy = r.policy;
      return { available: await this.syncGateway() };
    }
    if (r.action === 'keep') {
      const prefixes = r.ids.map(id => `${containerName(this.installation, id)}-home-`);
      for (const name of [...this.homes.keys()]) if (prefixes.some(prefix => name.startsWith(prefix))) this.releaseHome(name);
      return { kept: true };
    }
    if (this.busy.has(r.id)) throw new HttpError(409, 'Sandbox operation already running');
    this.busy.add(r.id);
    try {
      if (r.action === 'create') {
        const path = await workspace(r.workspace, [...this.config.workspace_roots, this.config.scratch_root]);
        await protectWorkspace(path, this.config);
        if (this.volumeContainer && !this.workspaceVolumes) throw new Error('Workspace volumes have not been initialized');
        // Before the checks below: nothing may wait between them and claiming the slot, or two creations could both pass.
        const origin = r.project === undefined ? path : await workspace(r.project, [...this.config.workspace_roots, this.config.scratch_root]);
        const project = await projectKey(origin, this.config);
        const existing = this.containers.get(r.id);
        if (existing) {
          if (existing.path !== path || existing.chatId !== r.chat_id || existing.role !== r.role || existing.uid !== r.uid) throw new HttpError(409, 'Sandbox belongs to another conversation');
          if (existing.ready && !r.renew) return { id: r.id };
          existing.ready = false;
          await this.remove(r.id);
        }
        if ([...this.containers.values()].some(container => container.uid === r.uid)) throw new HttpError(409, 'Sandbox UID belongs to another conversation');
        // The core enforces the operator's worker limit from Settings; this is only the hard ceiling.
        const limit = r.role === 'worker' ? 10 : 1;
        if ([...this.containers.values()].filter(c => c.chatId === r.chat_id && c.role === r.role).length >= limit) throw new HttpError(409, 'Per-chat sandbox limit reached');
        const container: Container = { path, project, chatId: r.chat_id, role: r.role, uid: r.uid, ready: false, network: false };
        this.containers.set(r.id, container);
        try {
          const tag = await this.projectImage(origin);
          const image = await this.image(tag) ? tag : this.config.spawner.image;
          const packages = origin === path ? undefined : { project: origin, folders: await packageFolders(origin, r.packages ?? []) };
          const resources = await this.resources(r.resources);
          // Without a gateway that answers, the sandbox starts with no way out at all.
          container.network = await this.syncGateway();
          const mount = container.network ? gatewaySource(this.config.gateway?.directory ?? '', r.id, this.gatewayVolume) : undefined;
          if (mount) {
            const home = homeVolume(this.installation, r.id, r.uid);
            await this.claimHome(home);
            container.home = home;
          }
          // Docker follows links in a bind source on the host, and an agent working in a parent folder could put one there
          // after the checks above. A fresh file that only the checked folder holds shows the right one was mounted.
          const marker = this.isBelowBind(path) ? `.quotient-mount-${randomUUID()}` : undefined;
          if (marker) await writeFile(join(path, marker), '', { flag: 'wx' });
          try {
            const result = await this.run(containerArgs(this.config, r.id, path, r.uid, this.installation, this.workspaceVolumes, image, mount, resources, packages), 30000, signal);
            if (result.exitCode !== 0 || result.timedOut) throw new Error(`Sandbox create failed: ${result.stderr}`);
            if (marker) {
              const found = await this.run(['exec', containerName(this.installation, r.id), 'test', '-f', join(path, marker)], 10000, signal);
              if (found.exitCode !== 0 || found.timedOut) throw new Error('Sandbox create failed: agents cannot read the chat’s folder, or another folder was mounted');
            }
          } finally { if (marker) await rm(join(path, marker), { force: true }); }
          if (container.network) {
            // A new volume belongs to root unless the image has the folder; older project images do not.
            const writable = await this.run(['exec', '--user', '0:0', containerName(this.installation, r.id), 'chmod', '1777', cache], 10000, signal);
            if (writable.exitCode !== 0 || writable.timedOut) throw new Error(`Sandbox cache setup failed: ${writable.stderr}`);
          }
          signal?.throwIfAborted();
          container.ready = true;
          return { id: r.id };
        } catch (error) {
          await this.remove(r.id);
          throw error;
        }
      }
      const container = this.containers.get(r.id);
      if (!container) throw new HttpError(404, 'Unknown sandbox');
      if (r.action === 'stop') {
        container.ready = false;
        await this.remove(r.id);
        return { stopped: true };
      }
      if (!container.ready) throw new HttpError(409, 'Sandbox requires cleanup');
      // Also restores the socket of a sandbox after a gateway restart.
      if (container.network) await this.syncGateway();
      // The forwarder starts with the container; a first command must not get there before it listens.
      const setup = container.network ? `mkdir -p "$HOME" "$TMPDIR" && { for i in {1..30}; do (: <>/dev/tcp/127.0.0.1/${proxyPort}) 2>/dev/null && break; sleep 0.1; done; }` : 'mkdir -p "$HOME"';
      const name = containerName(this.installation, r.id), mark = randomUUID(), began = performance.now();
      const result = await this.run(['exec', '--workdir', container.path, '--env', `QUOTIENT_EXEC=${mark}`, name, 'timeout', '--signal=KILL', `${r.timeout_ms / 1000}s`, 'bash', '-c', `${markExec}; ${setup} && umask 0002 && exec bash -c "$1"`, 'quotient-exec', r.command], r.timeout_ms + 5000, signal);
      const ran = performance.now() - began;
      const blocked = container.network ? await this.gateway!.takeBlocked(r.id).catch(() => []) : [];
      // Only our own limit is a timeout: a command may exit 124 or 137 by itself, from an inner `timeout` or a kill.
      // Past the limit, GNU `timeout` ends with 137 after its KILL, and the Rust one of newer Ubuntu releases with 124.
      const timedOut = result.timedOut || ((result.exitCode === 137 || result.exitCode === 124) && ran >= r.timeout_ms);
      // After the CLI's own timeout or an abort, nothing is known about what still runs.
      let replace = result.timedOut || Boolean(signal?.aborted);
      if (!replace && timedOut) replace = !await this.killExec(name, mark, ran);
      else if (!replace && result.exitCode === 137) replace = await this.stopped(name);
      replace ||= Boolean(signal?.aborted);
      if (replace) {
        container.ready = false;
        // Keep the command's result. The sandbox stays refused until a later create or stop removes it.
        await this.remove(r.id).catch(error => console.error(String(error)));
      }
      return { ...result, timedOut, ...(replace ? { sandbox_replaced: true } : {}), ...(blocked.length ? { blocked_domains: [...new Set(blocked)].slice(0, 50) } : {}) };
    } finally { this.busy.delete(r.id); }
  }
  async recover(): Promise<void> {
    if (this.volumeContainer) {
      if (!/^[a-f0-9]{12,64}$/.test(this.volumeContainer)) throw new Error('Volume-backed spawner requires Docker’s default container hostname');
      const mounts = await this.run(['inspect', '--type', 'container', '--format', '{{json .Mounts}}', this.volumeContainer], 10000);
      if (mounts.exitCode !== 0 || mounts.timedOut || mounts.truncated) throw new Error('Cannot inspect the spawner’s workspace volume mounts');
      const entries = z.array(z.object({ Type: z.string(), Destination: z.string(), Name: z.string().optional(), Source: z.string().optional(), RW: z.boolean() })).parse(JSON.parse(mounts.stdout));
      const roots = [...new Set([this.config.scratch_root, ...this.config.workspace_roots])].sort((a, b) => b.length - a.length);
      const volumes = new Map<string, WorkspaceSource>();
      for (const root of roots) {
        const mount = entries.find(entry => entry.Destination === root);
        // Only a project root the operator names may be a folder of the host; scratch is always a volume.
        if (root === this.bindRoot && root !== this.config.scratch_root && mount?.Type === 'bind') {
          if (!mount.RW || !mount.Source || /[\r\n]/.test(mount.Source)) throw new Error(`Expected a writable bind mount at ${root}`);
          volumes.set(await realpath(root), { bind: mount.Source });
          continue;
        }
        if (mount?.Type !== 'volume' || !mount.RW || !mount.Name || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(mount.Name)) {
          throw new Error(`Expected a writable Docker volume at ${root}`);
        }
        volumes.set(await realpath(root), mount.Name);
      }
      if (new Set(volumes.values()).size !== roots.length) throw new Error('Workspace and scratch roots must use distinct Docker volumes');
      this.workspaceVolumes = volumes;
      const gateway = this.config.gateway && entries.find(entry => entry.Destination === this.config.gateway!.directory);
      if (gateway && gateway.Type === 'volume' && gateway.Name && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(gateway.Name)) this.gatewayVolume = gateway.Name;
      else if (this.config.gateway) console.error(`No Docker volume at ${this.config.gateway.directory}; sandboxes get no network`);
    }
    const result = await this.run(['ps', '-aq', '--filter', 'label=quotient.managed=true', '--filter', `label=quotient.installation=${this.installation}`], 10000);
    if (result.exitCode !== 0) throw new Error(`Docker unavailable: ${result.stderr}`);
    const ids = result.stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Invalid Docker container id');
    if (ids.length) {
      const removed = await this.run(['rm', '-f', '-v', ...ids], 30000);
      if (removed.exitCode !== 0 || removed.timedOut) throw new Error(`Sandbox recovery cleanup failed: ${removed.stderr}`);
    }
    // Their workers may still be at work and get a new sandbox, so the homes wait like those of stopped ones.
    const volumes = await this.run(['volume', 'ls', '-q', '--filter', 'label=quotient.managed=true', '--filter', `label=quotient.installation=${this.installation}`], 10000);
    if (volumes.exitCode !== 0 || volumes.timedOut) console.error(`Could not list old sandbox homes: ${volumes.timedOut ? 'Docker did not answer in time' : volumes.stderr}`);
    for (const name of volumes.stdout.trim().split(/\s+/)) if (/^quotient-[a-f0-9-]+-home-\d+$/.test(name)) this.releaseHome(name);
    if (this.gateway) {
      await this.syncGateway();
      // A restarted gateway gets its sockets and policy back without waiting for the next command.
      this.resync = setInterval(() => { void this.syncGateway(); }, 10000);
      this.resync.unref();
    }
  }
  async close(): Promise<void> {
    this.closing.abort(new Error('Spawner is shutting down'));
    clearInterval(this.resync);
    await Promise.all([...this.installs.values()].map(job => job.done));
    for (const [id, container] of this.containers) {
      container.ready = false;
      await this.remove(id);
    }
    // The next start finds the homes by their labels.
    for (const timer of this.homes.values()) clearTimeout(timer);
    this.homes.clear();
    await Promise.all(this.deletions.values());
  }
}
export interface Sandbox {
  create(id: string, path: string, owner: SandboxOwner, signal?: AbortSignal): Promise<void>;
  exec(id: string, command: string, timeout: number, signal?: AbortSignal): Promise<CommandResult>;
  /** Removes the sandbox. Its `$HOME` stays for a day, for the same id and uid. */
  stop(id: string): Promise<void>;
  /** Restarts that day for those of these that have no sandbox now. */
  keep?(ids: string[]): Promise<void>;
  packages?(path: string, signal?: AbortSignal): Promise<PackageStatus>;
  install?(path: string, packages: string[], signal?: AbortSignal): Promise<InstallResult>;
  /** Replaces the network policy when one is given, and says whether the gateway answers. */
  network?(policy?: NetworkPolicy, signal?: AbortSignal): Promise<{ available: boolean }>;
}
export class SpawnerClient implements Sandbox {
  constructor(private url: string, private token: string) {}
  /** A stopped command holds its sandbox until cleanup ends. The refused request had no effect, so wait and repeat it. */
  private async send<T>(request: object, signal?: AbortSignal, maxBytes?: number): Promise<T> {
    for (const deadline = Date.now() + 75000; ; await delay(250, undefined, { signal })) {
      // Not post: fetch gives up after 5 minutes without response headers, and a command may run longer.
      try { return await postTool(this.url, this.token, request, signal, maxBytes) as T; }
      catch (error) {
        if (!(error instanceof HttpError && error.status === 409 && error.message.includes('Sandbox operation already running')) || Date.now() > deadline) throw error;
      }
    }
  }
  async create(id: string, path: string, owner: SandboxOwner, signal?: AbortSignal): Promise<void> { await this.send({ action: 'create', id, workspace: path, chat_id: owner.chatId, role: owner.role, uid: owner.uid, ...(owner.resources ? { resources: owner.resources } : {}), ...(owner.renew ? { renew: true } : {}), ...(owner.project ? { project: owner.project, packages: owner.packages ?? [] } : {}) }, signal); }
  // Two captured streams can grow six times in JSON.
  exec(id: string, command: string, timeout: number, signal?: AbortSignal): Promise<CommandResult> { return this.send({ action: 'exec', id, command, timeout_ms: timeout }, signal, 13 * captureBytes); }
  packages(path: string, signal?: AbortSignal): Promise<PackageStatus> { return post(this.url, this.token, { action: 'packages', workspace: path }, signal); }
  install(path: string, packages: string[], signal?: AbortSignal): Promise<InstallResult> { return post(this.url, this.token, { action: 'install', workspace: path, packages, wait_ms: 120000 }, signal); }
  network(policy?: NetworkPolicy, signal?: AbortSignal): Promise<{ available: boolean }> { return post(this.url, this.token, { action: 'network', ...(policy ? { policy } : {}) }, signal ?? AbortSignal.timeout(20000)); }
  async keep(ids: string[]): Promise<void> { await post(this.url, this.token, { action: 'keep', ids }, AbortSignal.timeout(20000)); }
  async stop(id: string): Promise<void> {
    try { await this.send({ action: 'stop', id }, AbortSignal.timeout(90000)); }
    catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
  }
}
/** Waits until the spawner listens, whatever it answers. Below the time after which Compose calls the core unhealthy. */
export async function spawnerReady(url: string, limitMs = 30_000): Promise<boolean> {
  for (const deadline = Date.now() + limitMs; ; await delay(200)) {
    try { await (await fetch(url, { signal: AbortSignal.timeout(2000) })).body?.cancel(); return true; }
    catch { if (Date.now() > deadline) return false; }
  }
}
export function spawnerServer(spawner: DockerSpawner, token: string): Server {
  const server = createServer(async (req, res) => {
    try {
      if (!authorized(req, token)) throw new HttpError(401, 'Unauthorized');
      if (req.method !== 'POST' || req.url !== '/') throw new HttpError(404, 'Not found');
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) abort.abort(); });
      json(res, 200, await spawner.action(await body(req), abort.signal));
    } catch (e) { failure(res, e); }
  });
  server.requestTimeout = 150000;
  return server;
}

