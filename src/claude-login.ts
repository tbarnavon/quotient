import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './config.js';
import { lines } from './process.js';
import { claudeCredential, claudeLoginExpiry, sessionEnv, syncClaudeLogin } from './sessions.js';

/** The CLI renews a login itself in its last five minutes. Renewing well before that keeps sessions from ever racing. */
const renewBefore = 15 * 60_000;
const retryAfter = 60_000;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * A Claude refresh token works once. Chats, workers and probes each hold a copy of the same login, so
 * two of them renewing it on their own leaves one with a dead token and may end the login for all.
 * This is the one place that renews: early, once per login, and handed to every running session.
 */
export class ClaudeLogins {
  private readonly renewing = new Map<string, Promise<void>>();
  private readonly retryAt = new Map<string, number>();
  private readonly live = new Map<symbol, { home: string; credentialHome: string; uid: number; gid: number }>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  constructor(private readonly command = 'claude', private readonly timeoutMs = 30_000) {}

  /** Returns once the shared login is good for a while, or could not be renewed. Never throws. */
  fresh(credentialHome: string): Promise<void> {
    const pending = this.renewing.get(credentialHome);
    if (pending) return pending;
    const task = this.renew(credentialHome)
      .catch(error => {
        this.retryAt.set(credentialHome, Date.now() + retryAfter);
        console.error(`Could not renew the Claude login: ${message(error)}`);
      })
      .finally(() => this.renewing.delete(credentialHome));
    this.renewing.set(credentialHome, task);
    return task;
  }

  /** Keeps a running session's copy in step until the returned function is called. */
  track(home: string, credentialHome: string, uid: number, gid = uid): () => Promise<void> {
    const key = Symbol(home);
    this.live.set(key, { home, credentialHome, uid, gid });
    return async () => {
      this.live.delete(key);
      await syncClaudeLogin(home, credentialHome, uid, gid);
    };
  }

  start(config: Pick<Config, 'accounts' | 'sessions'>): void {
    const tick = () => void this.tick([config.sessions.credential_home, ...config.accounts.filter(a => a.provider === 'claude').map(a => a.credential_home)]);
    tick();
    this.timer ??= setInterval(tick, 30_000).unref();
  }
  async close(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all(this.renewing.values());
  }

  async tick(credentialHomes: string[]): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const home of new Set(credentialHomes)) {
        await this.fresh(home);
        await this.share(home);
      }
    } finally { this.ticking = false; }
  }

  private async share(credentialHome: string): Promise<void> {
    for (const session of this.live.values()) if (session.credentialHome === credentialHome) {
      await syncClaudeLogin(session.home, credentialHome, session.uid, session.gid)
        .catch(error => console.error(`Could not share the Claude login with a running session: ${message(error)}`));
    }
  }

  private async expiry(credentialHome: string): Promise<{ text: string; expiresAt: number } | undefined> {
    const text = await readFile(join(credentialHome, claudeCredential), 'utf8').catch(() => undefined);
    const expiresAt = text === undefined ? undefined : claudeLoginExpiry(text);
    return expiresAt === undefined ? undefined : { text: text!, expiresAt };
  }

  private async renew(credentialHome: string): Promise<void> {
    const due = (login?: { expiresAt: number }) => login !== undefined && login.expiresAt - Date.now() <= renewBefore;
    if (!due(await this.expiry(credentialHome)) || (this.retryAt.get(credentialHome) ?? 0) > Date.now()) return;
    // A running session may already have renewed it.
    await this.share(credentialHome);
    const login = await this.expiry(credentialHome);
    if (!login || !due(login)) return;
    const home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-renew-'));
    try {
      await mkdir(join(home, 'tmp'), { mode: 0o700 });
      await mkdir(join(home, '.claude'), { mode: 0o700 });
      // Marked as expired so the official CLI renews it now instead of waiting for its own margin.
      const copy = JSON.parse(login.text);
      copy.claudeAiOauth.expiresAt = 1;
      await writeFile(join(home, claudeCredential), JSON.stringify(copy), { mode: 0o600 });
      const input = JSON.stringify({ type: 'control_request', request_id: 'renew', request: { subtype: 'initialize' } }) + '\n';
      try {
        // The CLI renews and saves the login before it answers. Its input ends here, so it exits by itself.
        for await (const _ of lines(this.command, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
          '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--tools', '', '--settings', '{"disableAllHooks":true}'],
        { cwd: home, env: sessionEnv(home), signal: AbortSignal.timeout(this.timeoutMs) }, input));
      } finally {
        await syncClaudeLogin(home, credentialHome, process.getuid?.() ?? -1);
      }
      if (due(await this.expiry(credentialHome))) throw new Error('the Claude CLI did not renew it');
      this.retryAt.delete(credentialHome);
      await this.share(credentialHome);
    } finally { await rm(home, { recursive: true, force: true }); }
  }
}

export const claudeLogins = new ClaudeLogins();
