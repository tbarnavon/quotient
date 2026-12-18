import { access, chmod, chown, copyFile, lstat, mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { Config } from './config.js';
import { capture } from './process.js';
import { workspace } from './spawner.js';
import type { Store } from './store.js';
import type { RunRequest } from './types.js';

export type SessionLaunch = { command: string; args: string[]; env: NodeJS.ProcessEnv; home: string };
export interface SessionRuntime { prepare(request: RunRequest, command: string, args: (request: RunRequest) => string[]): Promise<SessionLaunch> }

function within(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
export function sessionEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    TMPDIR: join(home, 'tmp'), XDG_CACHE_HOME: join(home, '.cache'), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_CLAUDEAI_MCP_SERVERS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1',
  };
}

export class LinuxSessions implements SessionRuntime {
  constructor(private config: Config, private store: Store) {}
  async check(): Promise<void> {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new Error('Isolated CLI sessions require the privileged Linux container runtime; no same-user fallback');
    const s = await lstat(this.config.sessions.launcher);
    if (!s.isFile() || s.uid !== 0 || (s.mode & 0o022) || (s.mode & 0o6000)) throw new Error('Session launcher must be root-owned, non-writable and not setuid/setgid');
    await access(this.config.sessions.launcher, constants.X_OK);
    await capture(this.config.sessions.launcher, ['--check']);
  }
  async prepare(r: RunRequest, command: string, args: (request: RunRequest) => string[]): Promise<SessionLaunch> {
    await this.check();
    if (!r.identity || !/^[a-f0-9-]{36}$/.test(r.identity)) throw new Error('Missing stable CLI session identity');
    const path = await workspace(r.cwd, this.config.workspace_roots);
    for (const protectedPath of [this.config.data_dir, this.config.sessions.home_root, this.config.sessions.credential_home]) {
      if (within(path, protectedPath) || within(protectedPath, path)) throw new Error('Workspace overlaps protected session or credential storage');
    }
    const uid = this.store.sessionIdentity(r.identity, path);
    const root = this.config.sessions.home_root;
    await mkdir(root, { recursive: true, mode: 0o711 });
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.uid !== 0 || (rootStat.mode & 0o022) || await realpath(root) !== root) throw new Error('Unsafe session home root');
    const bindingPath = join(root, `${uid}.binding`);
    const binding = JSON.stringify({ identity: r.identity, workspace: path });
    try { await writeFile(bindingPath, binding, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const bindingStat = await lstat(bindingPath);
    if (!bindingStat.isFile() || bindingStat.uid !== 0 || (bindingStat.mode & 0o077) || bindingStat.size > 8192 || await readFile(bindingPath, 'utf8') !== binding) throw new Error('Persisted CLI identity does not match its session home');
    const home = join(root, String(uid));
    await mkdir(home, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const homeStat = await lstat(home);
    if (!homeStat.isDirectory() || (homeStat.uid !== 0 && homeStat.uid !== uid) || (homeStat.mode & 0o077)) throw new Error('Unsafe session home');
    for (const dir of [home, join(home, '.claude'), join(home, 'tmp'), join(home, '.cache')]) {
      await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const s = await lstat(dir);
      if (!s.isDirectory() || (s.uid !== 0 && s.uid !== uid)) throw new Error('Unsafe session directory');
      await chown(dir, uid, uid); await chmod(dir, 0o700);
    }
    for (const name of ['.claude/.credentials.json', '.claude.json']) {
      const target = join(home, name);
      try {
        const s = await lstat(target);
        if (!s.isFile() || s.uid !== uid) throw new Error('Unsafe native CLI state');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const source = join(this.config.sessions.credential_home, name);
        const s = await lstat(source);
        if (!s.isFile() || s.size > 1024 * 1024 || (s.mode & 0o007)) throw new Error('Unsafe native CLI login state');
        await copyFile(source, target, constants.COPYFILE_EXCL);
        await chown(target, uid, uid); await chmod(target, 0o640);
      }
    }
    return { command: this.config.sessions.launcher, args: [String(uid), String(this.config.spawner.gid), path, home, '--', command, ...args({ ...r, cwd: path, isolatedHome: home })], env: sessionEnv(home), home };
  }
}
