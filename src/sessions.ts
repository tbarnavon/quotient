import { access, chmod, chown, copyFile, lstat, mkdir, open, readdir, realpath, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.js';
import { cliToolMs } from './http.js';
import { capture } from './process.js';
import { requireProviders } from './provider-install.js';
import { createHash, randomUUID } from 'node:crypto';
import { workspace, protectWorkspace } from './spawner.js';
import type { ClaudeLogins } from './claude-login.js';
import type { Store } from './store.js';
import type { RunRequest, SessionRef } from './types.js';
import { kimiSessionConfig, nodeProviderEntry } from './node-provider-sessions.js';

export type SessionLaunch = { command: string; args: string[]; env: NodeJS.ProcessEnv; home: string; cwd?: string; model?: string; finish?: () => Promise<void> };
export interface SessionRuntime {
  prepare(request: RunRequest, command: string, args: (request: RunRequest) => string[]): Promise<SessionLaunch>;
  hasSession?(provider: string, session: SessionRef): Promise<boolean>;
}

/** Where each CLI keeps a session in its home, and how the file or folder of one is named. */
const sessionStores: Record<string, { dir: string; holds: (name: string, id: string) => boolean }> = {
  claude: { dir: '.claude/projects', holds: (name, id) => name === `${id}.jsonl` },
  codex: { dir: '.codex/sessions', holds: (name, id) => name.endsWith(`${id}.jsonl`) },
  kimi: { dir: '.kimi-code/sessions', holds: (name, id) => name === id },
  qoder: { dir: '.qoder', holds: (name, id) => name.includes(id) },
};
/** False only when the whole store was searched and the session is not in it. */
export async function holdsSession(home: string, provider: string, sessionId: string): Promise<boolean> {
  const store = sessionStores[provider];
  if (!store) return true;
  const search = async (dir: string, depth: number): Promise<boolean> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
    if (entries.some(entry => store.holds(entry.name, sessionId))) return true;
    // Links are not directories here, so nothing outside the home is read.
    for (const entry of entries) if (depth && entry.isDirectory() && entry.name !== '.index-dirty' && await search(join(dir, entry.name), depth - 1)) return true;
    return false;
  };
  return await search(join(home, store.dir), 6);
}

export function sessionEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    TMPDIR: join(home, 'tmp'), XDG_CACHE_HOME: join(home, '.cache'), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_CLAUDEAI_MCP_SERVERS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1',
  };
}

/** Claude compacts about this far below the window it is given (400k compacts near 367k, 1M near 967k). */
const compactMargin = 33_000;
/** What a Claude run adds to the session environment. Claude caps the window at the model's own, so small models are safe. */
export function claudeRunEnv(r: Pick<RunRequest, 'cacheTtl' | 'role'>, autoCompactTokens: number): NodeJS.ProcessEnv {
  return {
    ...(autoCompactTokens ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(autoCompactTokens + compactMargin) } : {}),
    // The orchestrator waits for workers far longer than five minutes.
    ...(r.cacheTtl === '5m' && r.role !== 'orchestrator' ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' } : {}),
  };
}

export function sessionIdentity(identity: string, provider: string, account?: string): string {
  if (provider === 'claude' && !account) return identity;
  const hex = createHash('sha256').update(JSON.stringify([identity, provider, account ?? 'default'])).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function trustedExecutable(command: string): Promise<string> {
  const path = await realpath(command);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    const magic = Buffer.alloc(4);
    await file.read(magic, 0, magic.length, 0);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o6022) || !(stat.mode & 0o001) || magic.toString('hex') !== '7f454c46') {
      throw new Error('The session executable must be a root-owned native Linux binary');
    }
    return path;
  } finally { await file.close(); }
}

/** Newer Codex models run every tool through this program, which Codex starts from its own directory. */
export async function codexHelper(executable: string): Promise<string | undefined> {
  const helper = join(dirname(executable), 'codex-code-mode-host');
  try { await access(helper); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const trusted = await trustedExecutable(helper);
  if (trusted !== helper) throw new Error('The Codex helper must not be a link');
  return trusted;
}

async function writeSessionFile(path: string, value: string | Buffer, uid: number): Promise<void> {
  const temp = join(dirname(path), `.quotient-${randomUUID()}`);
  try {
    await writeFile(temp, value, { flag: 'wx', mode: 0o600 });
    await chown(temp, uid, uid);
    await rename(temp, path);
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function copyLoginFile(home: string, credentialHome: string, name: string, uid: number, claude: boolean): Promise<void> {
  const target = join(home, name);
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.uid !== uid || (!claude && (stat.mode & 0o077))) throw new Error('Unsafe native CLI state');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const source = join(credentialHome, name);
    const stat = await lstat(source);
    if (!stat.isFile() || stat.size > 1024 * 1024 || (stat.mode & (claude ? 0o007 : 0o077)) || (!claude && await realpath(source) !== source)) {
      throw new Error('Unsafe native CLI login state');
    }
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await chown(target, uid, uid); await chmod(target, claude ? 0o640 : 0o600);
  }
}

export const claudeCredential = '.claude/.credentials.json';
/** The access-token expiry of a well-formed Claude login, or undefined when the text is not one. */
export function claudeLoginExpiry(text: string): number | undefined {
  try {
    const oauth = JSON.parse(text)?.claudeAiOauth;
    return typeof oauth?.accessToken === 'string' && typeof oauth.refreshToken === 'string' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : undefined;
  } catch { return undefined; }
}
async function readLogin(path: string): Promise<{ text: string; uid: number; gid: number; mode: number } | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    return { text: await handle.readFile('utf8'), uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o777 };
  } finally { await handle.close(); }
}
async function replaceLogin(path: string, text: string, uid: number, gid: number, mode: number): Promise<void> {
  const temp = join(dirname(path), `.quotient-${randomUUID()}`);
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
    await chown(temp, uid, gid); await chmod(temp, mode);
    await rename(temp, path);
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
/**
 * Claude rotates its refresh token on every refresh, so copies of one login made per session go stale
 * as soon as any of them refreshes. Keep the shared login and the session copy in step: whichever
 * holds the later access-token expiry wins and is written over the other.
 */
export async function syncClaudeLogin(home: string, credentialHome: string, uid: number, gid = uid): Promise<void> {
  const sessionPath = join(home, claudeCredential), sharedPath = join(credentialHome, claudeCredential);
  const [session, shared] = await Promise.all([readLogin(sessionPath), readLogin(sharedPath)]);
  const sessionExpiry = session && session.uid === uid ? claudeLoginExpiry(session.text) : undefined;
  const sharedExpiry = shared ? claudeLoginExpiry(shared.text) : undefined;
  if (sessionExpiry !== undefined && shared && (sharedExpiry === undefined || sessionExpiry > sharedExpiry)) {
    await replaceLogin(sharedPath, session!.text, shared.uid, shared.gid, shared.mode & 0o770);
  } else if (sharedExpiry !== undefined && session?.text !== shared!.text && (sessionExpiry === undefined || sharedExpiry > sessionExpiry)) {
    await replaceLogin(sessionPath, shared!.text, uid, gid, 0o640);
  }
}

async function checkCodexLogin(path: string, uid: number): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 1024 * 1024) throw new Error('Unsafe Codex login file');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) throw new Error('Codex login file changed during startup');
    let mode: unknown;
    try { mode = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))?.auth_mode; }
    catch { throw new Error('Invalid Codex login file'); }
    if (mode !== 'chatgpt') throw new Error('Codex requires a ChatGPT subscription login saved by the official CLI');
  } finally { await file.close(); }
}

export class LinuxSessions implements SessionRuntime {
  constructor(private config: Config, private store: Store, private logins?: ClaudeLogins) {}
  async check(): Promise<void> {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new Error('Isolated CLI sessions require the privileged Linux container runtime; no same-user fallback');
    const s = await lstat(this.config.sessions.launcher);
    if (!s.isFile() || s.uid !== 0 || (s.mode & 0o022) || (s.mode & 0o6000)) throw new Error('Session launcher must be root-owned, non-writable and not setuid/setgid');
    await access(this.config.sessions.launcher, constants.X_OK);
    await capture(this.config.sessions.launcher, ['--check']);
  }
  async hasSession(provider: string, session: SessionRef): Promise<boolean> {
    const uid = this.store.sessionIdentity(session.identity, session.workspace, provider, session.account);
    return await holdsSession(join(this.config.sessions.home_root, String(uid)), provider, session.sessionId);
  }
  async prepare(r: RunRequest, command: string, args: (request: RunRequest) => string[]): Promise<SessionLaunch> {
    await this.check();
    requireProviders();
    if (!r.identity || !/^[a-f0-9-]{36}$/.test(r.identity)) throw new Error('Missing stable CLI session identity');
    const provider = r.provider ?? 'claude';
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'qoder' && provider !== 'kimi') throw new Error('No isolated session policy for this provider');
    const claude = provider === 'claude';
    const codex = provider === 'codex';
    const nodeCli = provider === 'kimi' || provider === 'qoder' ? await nodeProviderEntry(provider, command) : undefined;
    const executable = codex ? await trustedExecutable(command) : nodeCli ? await trustedExecutable(process.execPath) : command;
    const account = r.account ? this.config.accounts.find(a => a.id === r.account && a.provider === provider) : undefined;
    if (r.account && !account) throw new Error('Unknown provider account');
    const credentialHome = account?.credential_home ?? this.config.sessions.credential_home;
    const path = await workspace(r.cwd, [...this.config.workspace_roots, this.config.scratch_root]);
    await protectWorkspace(path, this.config, dirname(this.store.path));
    const uid = this.store.sessionIdentity(r.identity, path, provider, r.account);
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
    const vendorDirs = claude ? ['.claude'] : codex ? ['.codex'] : provider === 'qoder'
      ? ['.qoder', '.qoder/.auth'] : ['.kimi-code', '.kimi-code/credentials'];
    for (const dir of [home, ...vendorDirs.map(name => join(home, name)), join(home, 'tmp'), join(home, '.cache')]) {
      await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const s = await lstat(dir);
      if (!s.isDirectory() || (s.uid !== 0 && s.uid !== uid)) throw new Error('Unsafe session directory');
      await chown(dir, uid, uid); await chmod(dir, 0o700);
    }
    const kimi = provider === 'kimi' ? await kimiSessionConfig(credentialHome, r.model) : undefined;
    const loginFiles = kimi ? [kimi.credential, '.kimi-code/device_id'] : provider === 'qoder'
      ? ['.qoder/.auth/user', '.qoder/.auth/machine_id'] : codex ? ['.codex/auth.json'] : ['.claude/.credentials.json', '.claude.json'];
    if (claude) await this.logins?.fresh(credentialHome);
    for (const name of loginFiles) await copyLoginFile(home, credentialHome, name, uid, claude);
    if (claude) await syncClaudeLogin(home, credentialHome, uid);
    const env = { ...sessionEnv(home), ...(claude ? claudeRunEnv(r, this.config.compaction.auto_tokens) : {}) };
    let cwd = path;
    if (!claude) {
      cwd = join(root, `${uid}.cwd`);
      await mkdir(cwd, { mode: 0o555 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const directory = await lstat(cwd);
      if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o222)) throw new Error('Unsafe provider working directory');
    }
    if (codex) {
      await checkCodexLogin(join(home, '.codex/auth.json'), uid);
      env.CODEX_HOME = join(home, '.codex');
      env.QUOTIENT_MCP_TOKEN = r.mcpToken;
    }
    if (kimi) {
      env.KIMI_CODE_HOME = join(home, '.kimi-code');
      env.DO_NOT_TRACK = '1';
      await writeSessionFile(join(env.KIMI_CODE_HOME, 'config.toml'), kimi.contents, uid);
    }
    if (provider === 'qoder') {
      const mcp = { mcpServers: { quotient: { type: 'http', url: new URL('/qoder-tools', r.mcpUrl).href,
        headers: { Authorization: `Bearer ${r.mcpToken}` }, trust: true, timeout: cliToolMs } } };
      await writeSessionFile(join(home, 'quotient-mcp.json'), JSON.stringify(mcp), uid);
    }
    const imagePaths: string[] = [];
    if (codex) for (const image of r.images ?? []) {
      const file = join(home, 'tmp', `quotient-image-${randomUUID()}.${image.mimeType.slice('image/'.length)}`);
      imagePaths.push(file);
      await writeSessionFile(file, Buffer.from(image.data, 'base64'), uid);
    }
    const helper = codex ? await codexHelper(executable) : undefined;
    const launcherArgs = [String(uid), String(this.config.spawner.gid), cwd, home];
    const providerArgs = args({ ...r, cwd, isolatedHome: home, imagePaths, autoCompactTokens: this.config.compaction.auto_tokens });
    return { command: this.config.sessions.launcher, args: [...launcherArgs, ...(nodeCli
      ? ['--node-cli', executable, nodeCli.root, '--permission', '--allow-fs-read=*', `--allow-fs-write=${home}`, nodeCli.entry]
      : helper ? ['--with-helper', executable, helper] : [codex ? '--single-executable' : '--', executable]), ...providerArgs], env, home, cwd, model: kimi?.model,
      ...(claude ? { finish: this.logins?.track(home, credentialHome, uid) ?? (() => syncClaudeLogin(home, credentialHome, uid)) } : {}),
      ...(imagePaths.length ? { finish: async () => { for (const file of imagePaths) await unlink(file).catch(() => undefined); } } : {}) };
  }
}
