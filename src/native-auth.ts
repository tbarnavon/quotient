import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chown, lstat, mkdir, mkdtemp, open, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { executionProvider, type Config } from './config.js';
import { HttpError } from './http.js';
import { kimiSessionConfig, nodeProviderEntry } from './node-provider-sessions.js';
import { requireProviders } from './provider-install.js';
import { sessionEnv } from './sessions.js';

type Provider = z.infer<typeof executionProvider>;
/** The app's provider entry that asks. Each entry has its own login; without one it is the core's own. */
export const nativeInstance = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const instance = nativeInstance.optional();
export type LoginAccount = { id: string; credential_home: string };
export const nativeAuthRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), instance, owner: z.string().max(512) }).strict(),
  z.object({ action: z.literal('logout'), instance: nativeInstance, owner: z.string().max(512) }).strict(),
  z.object({ action: z.literal('start'), instance, owner: z.string().min(1).max(512) }).strict(),
  z.object({ action: z.literal('cancel'), instance, owner: z.string().min(1).max(512), flowId: z.uuid() }).strict(),
  z.object({ action: z.literal('complete'), instance, owner: z.string().min(1).max(512), flowId: z.uuid(), code: z.string().regex(/^[A-Za-z0-9._~#:/?=&+%-]{1,2048}$/) }).strict(),
]);

type Interaction = { type: 'browser'; id: string; url: string; requiresConsent: false; acceptsCallback?: true; callbackKind?: 'code' } |
  { type: 'deviceCode'; id: string; url: string; userCode: string };
type Phase = 'idle' | 'starting' | 'waiting' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
type Flow = {
  owner: string; id: string; phase: Phase; expiresAt: number;
  child?: ChildProcessWithoutNullStreams; interaction?: Interaction;
  message?: string; cancelled?: boolean; publishing?: boolean; task?: Promise<void>;
};
const roots = {
  claude: /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/,
  codex: /(?:^|\.)(?:openai\.com|chatgpt\.com)$/,
  qoder: /(?:^|\.)qoder\.com$/,
  kimi: /(?:^|\.)(?:kimi\.com|kimi\.ai|moonshot\.cn|moonshot\.ai)$/,
};
const labels = { claude: 'Claude Code', codex: 'ChatGPT', qoder: 'Qoder', kimi: 'Kimi Code' };
const active = (flow: Flow) => ['starting', 'waiting', 'verifying'].includes(flow.phase);
const pendingFor = 10 * 60_000;

const codexLogin = z.object({
  auth_mode: z.literal('chatgpt'),
  tokens: z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1) }),
});

export function hasCodexLogin(data: Buffer): boolean {
  try { return codexLogin.safeParse(JSON.parse(data.toString('utf8'))).success; }
  catch { return false; }
}

export function codexLoginFailure(output: string): string {
  if (/CODEX_HOME.*(?:does not exist|not a directory|permission denied)/i.test(output)) {
    return 'Quotient could not initialize the Codex sign-in directory on the core server.';
  }
  if (/device code login is not enabled/i.test(output)) {
    return 'Enable device code authorization in ChatGPT security settings or ask your workspace admin to enable it. Then start sign-in again.';
  }
  if (/device auth timed out/i.test(output)) return 'The ChatGPT device code expired. Start sign-in again for a new code.';
  if (/device code exchange failed/i.test(output)) return 'ChatGPT rejected the device code exchange. Start sign-in again and use the ChatGPT account that enabled device code authorization.';
  return 'Codex could not complete ChatGPT device sign-in. Check the browser confirmation and try again.';
}

export function signInInteraction(provider: Provider, id: string, output: string): Interaction | undefined {
  const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const match of clean.matchAll(/https:\/\/[^\s<>"'\x1b]+(?=[\s<>"'\x1b])/g)) {
    const raw = match[0].replace(/[),.]+$/, '');
    let url: URL;
    try { url = new URL(raw); } catch { continue; }
    if (!roots[provider].test(url.hostname) || url.username || url.password || url.port || raw.length > 16384) continue;
    if (provider === 'codex' || provider === 'kimi') {
      const code = provider === 'kimi'
        ? /enter code:\s*([A-Z0-9-]{4,32})(?=\s)/i.exec(clean)?.[1]
        : /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(clean.slice((match.index ?? 0) + raw.length))?.[1];
      if (code) return { type: 'deviceCode', id, url: raw, userCode: code };
    } else {
      return { type: 'browser', id, url: raw, requiresConsent: false,
        ...(provider === 'claude' ? { acceptsCallback: true, callbackKind: 'code' } : {}) };
    }
  }
}

async function loginFiles(provider: Provider, home: string): Promise<string[]> {
  switch (provider) {
    case 'claude': return ['.claude/.credentials.json', '.claude.json'];
    case 'codex': return ['.codex/auth.json'];
    case 'qoder': return ['.qoder/.auth/user', '.qoder/.auth/machine_id'];
    case 'kimi': return [(await kimiSessionConfig(home)).credential, '.kimi-code/device_id', '.kimi-code/config.toml'];
  }
}

async function privateLoginFile(home: string, name: string, staged = false) {
  const path = join(home, name);
  if (await realpath(path) !== path) throw new Error('Invalid credential path');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > 1024 * 1024 || (!staged && (stat.mode & 0o007))) throw new Error('Invalid credential file');
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw new Error('Credential file changed during login');
    return data.subarray(0, bytesRead);
  } finally { await file.close(); }
}

const claudeProfile = z.object({ oauthAccount: z.object({ emailAddress: z.email() }) });
const codexProfile = z.object({ tokens: z.object({ id_token: z.string() }) });
/** The email a saved login belongs to, or undefined when its files do not say (Qoder and Kimi). */
export async function loginEmail(provider: Provider, home: string): Promise<string | undefined> {
  try {
    if (provider === 'claude') return claudeProfile.parse(JSON.parse((await privateLoginFile(home, '.claude.json')).toString('utf8'))).oauthAccount.emailAddress;
    if (provider !== 'codex') return undefined;
    const { tokens } = codexProfile.parse(JSON.parse((await privateLoginFile(home, '.codex/auth.json')).toString('utf8')));
    return z.object({ email: z.email() }).parse(JSON.parse(Buffer.from(tokens.id_token.split('.')[1] ?? '', 'base64url').toString('utf8'))).email;
  } catch { return undefined; }
}

function stop(child?: ChildProcessWithoutNullStreams) {
  if (child?.pid === undefined) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
}

export class NativeAuth {
  private readonly flows = new Map<string, Flow>();

  /** verify asks the provider's own CLI whether it accepts the saved login; null when it cannot tell. */
  constructor(private readonly config: Config, private readonly verify?: (provider: Provider, fresh: boolean, account?: string) => Promise<boolean | null>,
    private readonly signedIn?: (provider: Provider, account?: string) => void) {}
  private readonly signedInAt = new Map<string, number>();
  private key(provider: Provider, account?: LoginAccount) { return account ? `${provider}/${account.id}` : provider; }
  private home(account?: LoginAccount) { return account?.credential_home ?? this.config.sessions.credential_home; }

  private available(provider: Provider) {
    const sessions = this.config.sessions;
    return process.platform === 'linux' && (provider === 'claude' || !!(
      provider === 'codex' ? sessions.codex_binary : provider === 'qoder' ? sessions.qoder_entry : sessions.kimi_entry
    ));
  }

  /** missing: no saved login; expired: a login file whose tokens the CLI no longer accepts. */
  private async login(provider: Provider, account?: LoginAccount): Promise<'ok' | 'missing' | 'expired'> {
    try {
      const home = this.home(account);
      const [credential] = await loginFiles(provider, home);
      const data = await privateLoginFile(home, credential!);
      if (provider === 'codex' && !hasCodexLogin(data)) return 'missing';
    } catch { return 'missing'; }
    // A login file can outlive its tokens; only the CLI knows whether it still works.
    const fresh = Date.now() - (this.signedInAt.get(this.key(provider, account)) ?? 0) < 120_000;
    return await this.verify?.(provider, fresh, account?.id).catch(() => null) === false ? 'expired' : 'ok';
  }

  private state(flow?: Flow) {
    return {
      phase: flow?.phase ?? 'idle', flowId: flow?.id ?? null,
      authorizationUrl: flow?.interaction?.url ?? null,
      expiresAt: flow && active(flow) ? new Date(flow.expiresAt).toISOString() : null,
      message: flow?.message ?? null, interaction: flow?.interaction ?? null,
    };
  }

  async handle(provider: Provider, input: z.infer<typeof nativeAuthRequest>, account?: LoginAccount) {
    if (!this.available(provider)) throw new HttpError(404, 'Native provider sign-in is unavailable');
    const key = this.key(provider, account);
    const current = this.flows.get(key);
    if (input.action === 'status') {
      const flow = current?.owner === input.owner ? current : undefined;
      if (flow && (active(flow) || flow.phase === 'failed')) return input.owner ? this.state(flow) : { ...this.state(flow), signedIn: false };
      const login = await this.login(provider, account);
      const expired = login === 'expired'
        ? { ...this.state(flow), phase: 'failed', message: `The saved ${labels[provider]} login stopped working. Sign in again.` }
        : undefined;
      return input.owner ? expired ?? this.state(flow) : { ...(expired ?? this.state()), signedIn: login === 'ok', ...(login === 'ok' ? { email: await loginEmail(provider, this.home(account)) } : {}) };
    }
    if (input.action === 'logout') {
      // The core's own login is also the Orchestrator's, so only the provider CLI on the server signs it out.
      if (!account) throw new HttpError(400, 'Sign out using the provider CLI on the core server');
      if (current && active(current)) throw new HttpError(409, 'A sign-in is in progress for this provider');
      await rm(account.credential_home, { recursive: true, force: true });
      this.flows.delete(key);
      return this.state();
    }
    if (input.action === 'start') {
      if (current && active(current)) {
        if (input.owner !== current.owner) throw new HttpError(409, 'A sign-in is already in progress for this provider');
        return this.state(current);
      }
      const flow: Flow = { owner: input.owner, id: randomUUID(), phase: 'starting', expiresAt: Date.now() + pendingFor };
      this.flows.set(key, flow);
      flow.task = this.run(provider, flow, account);
      return this.state(flow);
    }
    if (!current || current.id !== input.flowId || current.owner !== input.owner) throw new HttpError(404, 'Sign-in session is unavailable');
    if (input.action === 'cancel') {
      if (active(current) && !current.publishing) {
        current.cancelled = true;
        stop(current.child);
        await current.task;
      }
    } else {
      if (provider !== 'claude' || current.phase !== 'waiting' || !current.child || !current.interaction) throw new HttpError(400, 'This sign-in does not accept a code');
      current.phase = 'verifying';
      current.interaction = undefined;
      current.child.stdin.write(input.code + '\n');
    }
    return this.state(current);
  }

  private async run(provider: Provider, flow: Flow, account?: LoginAccount) {
    let home: string | undefined;
    let timedOut = false;
    let failure: string | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      stop(flow.child);
    }, pendingFor);
    timeout.unref();
    try {
      try { requireProviders(); } catch (error) { failure = (error as Error).message; throw error; }
      home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-login-'));
      const temp = join(home, 'tmp');
      await mkdir(temp, { mode: 0o700 });
      const codexHome = join(home, '.codex');
      if (provider === 'codex') await mkdir(codexHome, { mode: 0o700 });
      const identity = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};
      if (identity.uid !== undefined) {
        await chown(temp, identity.uid, identity.gid);
        if (provider === 'codex') await chown(codexHome, identity.uid, identity.gid);
        await chown(home, identity.uid, identity.gid);
      }
      const env = {
        ...sessionEnv(home), BROWSER: 'true', TERM: 'dumb', NO_COLOR: '1', DO_NOT_TRACK: '1',
        CLAUDE_CONFIG_DIR: undefined,
        CODEX_HOME: codexHome, QODER_CONFIG_DIR: join(home, '.qoder'), KIMI_CODE_HOME: join(home, '.kimi-code'),
      };
      const sessions = this.config.sessions;
      let command: string, args: string[];
      if (provider === 'claude') {
        command = 'claude'; args = ['auth', 'login', '--claudeai'];
      } else if (provider === 'codex') {
        command = sessions.codex_binary!; args = ['-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth'];
      } else {
        const { entry } = await nodeProviderEntry(provider, (provider === 'qoder' ? sessions.qoder_entry : sessions.kimi_entry)!);
        command = process.execPath; args = [entry, 'login'];
      }
      if (flow.cancelled) throw new Error('Cancelled');
      const child = spawn(command, args, { ...identity, env, cwd: home, detached: true, stdio: 'pipe' });
      flow.child = child;
      child.stdin.on('error', () => {});
      let output = '';
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', (data: string) => {
          if (flow.cancelled) return;
          output = (output + data).slice(-32768);
          if (flow.phase === 'verifying' || flow.interaction) return;
          const interaction = signInInteraction(provider, flow.id, output);
          if (interaction) {
            flow.interaction = interaction;
            flow.phase = 'waiting';
            output = '';
          }
        });
      }
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (code !== 0 || flow.cancelled) {
        if (provider === 'codex') failure = codexLoginFailure(timedOut ? 'device auth timed out' : output);
        throw new Error('Sign-in did not finish');
      }
      flow.phase = 'verifying';
      flow.publishing = true;
      flow.interaction = undefined;
      await this.publish(provider, home, account);
      flow.phase = 'succeeded';
      this.signedInAt.set(this.key(provider, account), Date.now());
      this.signedIn?.(provider, account?.id);
      flow.message = 'Signed in to ' + labels[provider] + '.';
    } catch (error) {
      flow.phase = flow.cancelled ? 'cancelled' : 'failed';
      // Publishing errors are Quotient's own file checks, so the reason is safe to show the operator.
      const reason = error instanceof Error ? error.message : String(error);
      if (flow.publishing) console.error(`${labels[provider]} sign-in could not be saved: ${reason}`);
      flow.message = flow.cancelled ? 'Sign-in cancelled.' : failure ?? (flow.publishing
        ? `${labels[provider]} authorized the browser request, but Quotient could not save the login in the core server credential volume (${reason}).`
        : `Could not finish ${labels[provider]} sign-in. Start again and finish authorization in the browser.`);
    } finally {
      clearTimeout(timeout);
      flow.interaction = undefined;
      flow.child = undefined;
      if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async publish(provider: Provider, temporary: string, account?: LoginAccount) {
    const home = this.home(account);
    if (account) await mkdir(home, { recursive: true, mode: 0o700 });
    if (await realpath(home) !== home) throw new Error('Invalid credential home');
    const names = await loginFiles(provider, temporary);
    const files = await Promise.all(names.map(async name => ({ name, data: await privateLoginFile(temporary, name, true) })));
    if (provider === 'codex' && !hasCodexLogin(files[0]!.data)) throw new Error('ChatGPT login required');
    const homeOwner = (await lstat(home)).uid;
    const staged: Array<{ source: string; target: string }> = [];
    try {
      for (const { name, data } of files) {
        const target = join(home, name);
        let directory = home;
        for (const part of relative(home, dirname(target)).split('/').filter(Boolean)) {
          directory = join(directory, part);
          await mkdir(directory, { mode: 0o700 }).catch(error => {
            if (error.code !== 'EEXIST') throw error;
          });
          const stat = await lstat(directory);
          const managedByCore = stat.uid === process.getuid?.();
          // A root core shares the credential home with its owner (the image's node user), whose own
          // CLI runs may have created these directories first.
          const ownedByOperator = stat.uid === homeOwner && process.getuid?.() === 0;
          if (!stat.isDirectory()) throw new Error(`${relative(home, directory)} is not a directory`);
          if (stat.mode & 0o022) throw new Error(`${relative(home, directory)} is writable by other users`);
          if (!managedByCore && !ownedByOperator) throw new Error(`${relative(home, directory)} belongs to uid ${stat.uid}, not the credential home owner`);
        }
        const source = join(dirname(target), '.quotient-' + randomUUID());
        await writeFile(source, data, { mode: 0o600, flag: 'wx' });
        staged.push({ source, target });
        if (process.getuid?.() === 0) {
          const owner = await lstat(dirname(target));
          await chown(source, owner.uid, owner.gid);
        }
      }
      // Publish credential last so a first sign-in cannot be observed before its supporting files.
      for (const { source, target } of staged.reverse()) await rename(source, target);
    } finally { await Promise.all(staged.map(file => unlink(file.source).catch(() => {}))); }
  }

  async close() {
    await Promise.all([...this.flows.values()].map(flow => {
      if (active(flow) && !flow.publishing) {
        flow.cancelled = true;
        stop(flow.child);
      }
      return flow.task;
    }));
  }
}
