import { createServer, type Server } from 'node:http';
import { realpath, stat } from 'node:fs/promises';
import { relative, isAbsolute, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { Config } from './config.js';
import { authorized, body, failure, HttpError, json, post } from './http.js';
import { killGroup } from './process.js';

export async function workspace(path: string, roots: string[]): Promise<string> {
  const canonical = await realpath(path);
  if (!(await stat(canonical)).isDirectory()) throw new HttpError(400, 'Workspace is not a directory');
  for (const root of roots) {
    const base = await realpath(root);
    const rel = relative(base, canonical);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      if (canonical === '/' || canonical.includes(',') || canonical.includes('\n')) throw new HttpError(400, 'Unsafe workspace mount');
      return canonical;
    }
  }
  throw new HttpError(403, 'Workspace is outside configured roots');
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
export function containerArgs(config: Config, id: string, path: string): string[] {
  return ['run', '--detach', '--name', `quotient-${id}`, '--label', 'quotient.managed=true',
    '--network', config.spawner.network, '--cpus', '1', '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '128',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--user', `${config.spawner.uid}:${config.spawner.gid}`, '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--mount', `type=bind,src=${path},dst=${path}`, '--workdir', path,
    '--env', 'HOME=/tmp/home', config.spawner.image, 'sleep', 'infinity'];
}
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), id: z.uuid(), chat_id: z.uuid(), role: z.enum(['orchestrator', 'worker']), workspace: z.string() }).strict(),
  z.object({ action: z.literal('exec'), id: z.uuid(), command: z.string().min(1).max(65536), timeout_ms: z.number().int().min(100).max(120000).default(30000) }).strict(),
  z.object({ action: z.literal('stop'), id: z.uuid() }).strict(),
]);
export class DockerSpawner {
  private containers = new Map<string, { path: string; chatId: string; role: 'orchestrator' | 'worker' }>();
  private busy = new Set<string>();
  constructor(private config: Config, private run: DockerRunner = dockerRun) {}
  async action(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    const r = requestSchema.parse(raw);
    if (this.busy.has(r.id)) throw new HttpError(409, 'Sandbox operation already running');
    this.busy.add(r.id);
    try {
      if (r.action === 'create') {
        const path = await workspace(r.workspace, this.config.workspace_roots);
        if (this.containers.has(r.id)) {
          const existing = this.containers.get(r.id)!;
          if (existing.path !== path || existing.chatId !== r.chat_id || existing.role !== r.role) throw new HttpError(409, 'Sandbox belongs to another conversation');
          return { id: r.id };
        }
        const limit = r.role === 'worker' && this.config.orchestrator.parallelism.enabled ? this.config.orchestrator.parallelism.max_workers : 1;
        if ([...this.containers.values()].filter(c => c.chatId === r.chat_id && c.role === r.role).length >= limit) throw new HttpError(409, 'Per-chat sandbox limit reached');
        this.containers.set(r.id, { path, chatId: r.chat_id, role: r.role });
        try {
          const result = await this.run(containerArgs(this.config, r.id, path), 30000, signal);
          if (result.exitCode !== 0 || result.timedOut) throw new Error(`Sandbox create failed: ${result.stderr}`);
          return { id: r.id };
        } catch (error) {
          const removed = await this.run(['rm', '-f', `quotient-${r.id}`], 10000);
          if (removed.exitCode === 0) this.containers.delete(r.id);
          throw error;
        }
      }
      if (!this.containers.has(r.id)) throw new HttpError(404, 'Unknown sandbox');
      if (r.action === 'stop') {
        const result = await this.run(['rm', '-f', `quotient-${r.id}`], 10000);
        if (result.exitCode !== 0) throw new Error(`Sandbox stop failed: ${result.stderr}`);
        this.containers.delete(r.id);
        return { stopped: true };
      }
      const result = await this.run(['exec', '--workdir', this.containers.get(r.id)!.path, `quotient-${r.id}`, 'timeout', '--signal=KILL', `${Math.ceil(r.timeout_ms / 1000)}s`, 'bash', '-lc', r.command], r.timeout_ms + 5000, signal);
      const timedOut = result.timedOut || result.exitCode === 124 || result.exitCode === 137;
      if (timedOut || signal?.aborted) {
        const removed = await this.run(['rm', '-f', `quotient-${r.id}`], 10000);
        if (removed.exitCode !== 0) throw new Error(`Timed-out sandbox cleanup failed: ${removed.stderr}`);
        this.containers.delete(r.id);
      }
      return { ...result, timedOut };
    } finally { this.busy.delete(r.id); }
  }
  async recover(): Promise<void> {
    const result = await this.run(['ps', '-aq', '--filter', 'label=quotient.managed=true'], 10000);
    if (result.exitCode !== 0) throw new Error(`Docker unavailable: ${result.stderr}`);
    const ids = result.stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error('Invalid Docker container id');
    if (ids.length) await this.run(['rm', '-f', ...ids], 30000);
  }
  async close(): Promise<void> {
    for (const id of this.containers.keys()) await this.run(['rm', '-f', `quotient-${id}`], 10000);
    this.containers.clear();
  }
}
export interface Sandbox {
  create(id: string, path: string, owner: { chatId: string; role: 'orchestrator' | 'worker' }, signal?: AbortSignal): Promise<void>;
  exec(id: string, command: string, timeout: number, signal?: AbortSignal): Promise<CommandResult>;
  stop(id: string): Promise<void>;
}
export class SpawnerClient implements Sandbox {
  constructor(private url: string, private token: string) {}
  async create(id: string, path: string, owner: { chatId: string; role: 'orchestrator' | 'worker' }, signal?: AbortSignal): Promise<void> { await post(this.url, this.token, { action: 'create', id, workspace: path, chat_id: owner.chatId, role: owner.role }, signal); }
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

