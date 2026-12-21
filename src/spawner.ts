import { createServer, type Server } from 'node:http';
import { realpath, stat } from 'node:fs/promises';
import { relative, isAbsolute, resolve, dirname, basename, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import type { Config } from './config.js';
import { authorized, body, failure, HttpError, json, post } from './http.js';
import { killGroup } from './process.js';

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
  for (const configured of [config.data_dir, stateDirectory, config.sessions.home_root, config.sessions.credential_home, config.knowledge_dir, ...(process.env.GH_CONFIG_DIR ? [process.env.GH_CONFIG_DIR] : []), ...config.accounts.map(a => a.credential_home)]) {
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
export type CommandResult = { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; truncated: boolean };
export type DockerRunner = (args: string[], timeout: number, signal?: AbortSignal) => Promise<CommandResult>;
export const dockerRun: DockerRunner = async (args, timeout, signal) => {
  signal?.throwIfAborted();
  const child = spawn('docker', args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', bytes = 0, truncated = false, timedOut = false;
  const append = (data: Buffer, error: boolean) => {
    const left = Math.max(0, 256 * 1024 - bytes);
    bytes += data.length;
    if (bytes > 256 * 1024) truncated = true;
    if (error) stderr += data.subarray(0, left).toString(); else stdout += data.subarray(0, left).toString();
  };
  child.stdout.on('data', d => append(d, false)); child.stderr.on('data', d => append(d, true));
  const stop = () => killGroup(child.pid, 'SIGKILL');
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<CommandResult>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', exitCode => resolve({ stdout, stderr, exitCode, timedOut, truncated }));
    });
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
};
export function installationId(config: Config, namespace = process.env.QUOTIENT_INSTALLATION): string {
  return createHash('sha256').update(JSON.stringify([namespace ?? null, config.data_dir])).digest('hex');
}
function containerName(installation: string, id: string): string { return `quotient-${id}-${installation.slice(0, 16)}`; }
function workspaceMount(path: string, volumes?: ReadonlyMap<string, string>): string {
  if (!volumes) return `type=bind,src=${path},dst=${path}`;
  // Prefer the deepest configured root when one root contains another.
  for (const [root, name] of volumes) {
    const subpath = relative(root, path);
    if (subpath === '..' || subpath.startsWith('../') || isAbsolute(subpath)) continue;
    return `type=volume,src=${name},dst=${path},volume-nocopy${subpath ? `,volume-subpath=${subpath}` : ''}`;
  }
  throw new Error('Workspace is outside the configured Docker volumes');
}
export function containerArgs(config: Config, id: string, path: string, uid: number, installation = installationId(config), volumes?: ReadonlyMap<string, string>): string[] {
  return ['run', '--detach', '--name', containerName(installation, id), '--label', 'quotient.managed=true', '--label', `quotient.installation=${installation}`,
    '--network', config.spawner.network, '--cpus', '1', '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '128',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--user', `${uid}:${config.spawner.gid}`, '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--mount', workspaceMount(path, volumes), '--workdir', path,
    '--env', 'HOME=/tmp/home', '--env', 'NPM_CONFIG_PREFIX=/tmp/home/.local', '--env', 'PYTHONUSERBASE=/tmp/home/.local', '--env', 'XDG_CACHE_HOME=/tmp/home/.cache', '--env', 'PATH=/tmp/home/.local/bin:/usr/local/bin:/usr/bin:/bin', config.spawner.image, 'sleep', 'infinity'];
}
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), id: z.uuid(), chat_id: z.uuid(), role: z.enum(['orchestrator', 'worker']), workspace: z.string(), uid: z.number().int().min(200001).max(265535) }).strict(),
  z.object({ action: z.literal('exec'), id: z.uuid(), command: z.string().min(1).max(65536), timeout_ms: z.number().int().min(100).max(120000).default(30000) }).strict(),
  z.object({ action: z.literal('stop'), id: z.uuid() }).strict(),
]);
export class DockerSpawner {
  private containers = new Map<string, { path: string; chatId: string; role: 'orchestrator' | 'worker'; uid: number; ready: boolean }>();
  private busy = new Set<string>();
  private workspaceVolumes?: ReadonlyMap<string, string>;
  constructor(private config: Config, private run: DockerRunner = dockerRun, private installation = installationId(config),
    private volumeContainer = process.env.QUOTIENT_VOLUME_WORKSPACES === '1' ? hostname() : undefined) {}
  private async remove(id: string): Promise<void> {
    const result = await this.run(['rm', '-f', containerName(this.installation, id)], 10000);
    if (result.timedOut || (result.exitCode !== 0 && !/^Error response from daemon: No such container: /m.test(result.stderr))) {
      throw new Error(`Sandbox cleanup failed: ${result.stderr}`);
    }
    this.containers.delete(id);
  }
  async action(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    const r = requestSchema.parse(raw);
    if (this.busy.has(r.id)) throw new HttpError(409, 'Sandbox operation already running');
    this.busy.add(r.id);
    try {
      if (r.action === 'create') {
        const path = await workspace(r.workspace, [...this.config.workspace_roots, this.config.scratch_root]);
        await protectWorkspace(path, this.config);
        if (this.volumeContainer && !this.workspaceVolumes) throw new Error('Workspace volumes have not been initialized');
        const existing = this.containers.get(r.id);
        if (existing) {
          if (existing.path !== path || existing.chatId !== r.chat_id || existing.role !== r.role || existing.uid !== r.uid) throw new HttpError(409, 'Sandbox belongs to another conversation');
          if (existing.ready) return { id: r.id };
          await this.remove(r.id);
        }
        if ([...this.containers.values()].some(container => container.uid === r.uid)) throw new HttpError(409, 'Sandbox UID belongs to another conversation');
        // The core enforces the operator's worker limit from Settings; this is only the hard ceiling.
        const limit = r.role === 'worker' ? 10 : 1;
        if ([...this.containers.values()].filter(c => c.chatId === r.chat_id && c.role === r.role).length >= limit) throw new HttpError(409, 'Per-chat sandbox limit reached');
        const container = { path, chatId: r.chat_id, role: r.role, uid: r.uid, ready: false };
        this.containers.set(r.id, container);
        try {
          const result = await this.run(containerArgs(this.config, r.id, path, r.uid, this.installation, this.workspaceVolumes), 30000, signal);
          if (result.exitCode !== 0 || result.timedOut) throw new Error(`Sandbox create failed: ${result.stderr}`);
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
      const result = await this.run(['exec', '--workdir', container.path, containerName(this.installation, r.id), 'timeout', '--signal=KILL', `${r.timeout_ms / 1000}s`, 'bash', '-c', 'mkdir -p "$HOME" && umask 0002 && exec bash -c "$1"', 'quotient-exec', r.command], r.timeout_ms + 5000, signal);
      const timedOut = result.timedOut || result.exitCode === 124 || result.exitCode === 137;
      if (timedOut || signal?.aborted) {
        container.ready = false;
        await this.remove(r.id);
      }
      return { ...result, timedOut };
    } finally { this.busy.delete(r.id); }
  }
  async recover(): Promise<void> {
    if (this.volumeContainer) {
      if (!/^[a-f0-9]{12,64}$/.test(this.volumeContainer)) throw new Error('Volume-backed spawner requires Docker’s default container hostname');
      const mounts = await this.run(['inspect', '--type', 'container', '--format', '{{json .Mounts}}', this.volumeContainer], 10000);
      if (mounts.exitCode !== 0 || mounts.timedOut || mounts.truncated) throw new Error('Cannot inspect the spawner’s workspace volume mounts');
      const entries = z.array(z.object({ Type: z.string(), Destination: z.string(), Name: z.string().optional(), RW: z.boolean() })).parse(JSON.parse(mounts.stdout));
      const roots = [...new Set([this.config.scratch_root, ...this.config.workspace_roots])].sort((a, b) => b.length - a.length);
      const volumes = new Map<string, string>();
      for (const root of roots) {
        const mount = entries.find(entry => entry.Destination === root);
        if (mount?.Type !== 'volume' || !mount.RW || !mount.Name || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(mount.Name)) {
          throw new Error(`Expected a writable Docker volume at ${root}`);
        }
        volumes.set(await realpath(root), mount.Name);
      }
      if (new Set(volumes.values()).size !== roots.length) throw new Error('Workspace and scratch roots must use distinct Docker volumes');
      this.workspaceVolumes = volumes;
    }
    const result = await this.run(['ps', '-aq', '--filter', 'label=quotient.managed=true', '--filter', `label=quotient.installation=${this.installation}`], 10000);
    if (result.exitCode !== 0) throw new Error(`Docker unavailable: ${result.stderr}`);
    const ids = result.stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Invalid Docker container id');
    if (ids.length) {
      const removed = await this.run(['rm', '-f', ...ids], 30000);
      if (removed.exitCode !== 0 || removed.timedOut) throw new Error(`Sandbox recovery cleanup failed: ${removed.stderr}`);
    }
  }
  async close(): Promise<void> {
    for (const [id, container] of this.containers) {
      container.ready = false;
      await this.remove(id);
    }
  }
}
export interface Sandbox {
  create(id: string, path: string, owner: { chatId: string; role: 'orchestrator' | 'worker'; uid: number }, signal?: AbortSignal): Promise<void>;
  exec(id: string, command: string, timeout: number, signal?: AbortSignal): Promise<CommandResult>;
  stop(id: string): Promise<void>;
}
export class SpawnerClient implements Sandbox {
  constructor(private url: string, private token: string) {}
  async create(id: string, path: string, owner: { chatId: string; role: 'orchestrator' | 'worker'; uid: number }, signal?: AbortSignal): Promise<void> { await post(this.url, this.token, { action: 'create', id, workspace: path, chat_id: owner.chatId, role: owner.role, uid: owner.uid }, signal); }
  exec(id: string, command: string, timeout: number, signal?: AbortSignal): Promise<CommandResult> { return post(this.url, this.token, { action: 'exec', id, command, timeout_ms: timeout }, signal); }
  async stop(id: string): Promise<void> {
    try { await post(this.url, this.token, { action: 'stop', id }, AbortSignal.timeout(15000)); }
    catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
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

