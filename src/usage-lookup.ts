import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killGroup } from './process.js';
import type { Config } from './config.js';
import type { SessionLaunch } from './sessions.js';
import type { Store } from './store.js';
import type { Quota } from './types.js';

export type UsageProvider = 'qoder' | 'kimi';
export type CreditPool = { total: number | null; used: number | null; remaining: number | null };
export type SubscriptionUsage = {
  provider: UsageProvider;
  account?: string;
  planExpiresAt?: number;
  observedAt: number;
  status: 'ok' | 'login_required' | 'unavailable';
  detail?: string;
  windows: Quota[];
  credits: Record<string, CreditPool>;
};
export const qoderAccountWindow = 'account_credits';
/** Pools any Qoder model can spend. */
export const qoderCreditPools: ReadonlySet<string> = new Set(['plan', 'add_on', 'organization']);
export const qoderQuotaMaxAgeMs = 180_000;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function number(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function reset(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : null;
}
function window(provider: UsageProvider, name: string, percent: number | null, resetsAt: number | null, now: number): Quota {
  const expired = resetsAt !== null && resetsAt <= now;
  return { subscription: provider, window: name, percent: expired ? null : percent, resetsAt, limited: !expired && percent !== null && percent >= 100, source: expired ? 'expired' : 'native_usage' };
}
function unavailable(provider: UsageProvider, detail: string, status: SubscriptionUsage['status'] = 'unavailable'): SubscriptionUsage {
  return { provider, observedAt: Date.now(), status, detail, windows: [], credits: {} };
}
export function terminalText(text: string): string {
  return text.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[78]/g, '').replace(/\r/g, '');
}
export function qoderUsage(text: string, now = Date.now()): SubscriptionUsage {
  const plain = terminalText(text);
  const credits: SubscriptionUsage['credits'] = {};
  const windows: Quota[] = [];
  const expiresAt = reset(/Plan (?:Expires At|Expiration Date):\s*([^\n]+)/.exec(plain)?.[1]?.trim());
  for (const [label, name] of [['Plan Credits Used', 'plan'], ['Add-on Credits Used', 'add_on'], ['Org Resource Package', 'organization']] as const) {
    const match = new RegExp(`${label}:\\s*([\\d,]+(?:\\.\\d+)?)\\s*/\\s*([\\d,]+(?:\\.\\d+)?)`).exec(plain);
    if (!match) continue;
    const used = number(match[1].replaceAll(',', '')), total = number(match[2].replaceAll(',', ''));
    if (used === null || total === null) continue;
    credits[name] = { used, total, remaining: Math.max(0, total - used) };
    windows.push(window('qoder', name, total > 0 ? Math.min(100, used / total * 100) : null, null, now));
  }
  return { provider: 'qoder', observedAt: now, status: windows.length ? 'ok' : 'unavailable', ...(!windows.length ? { detail: 'Native usage view did not report credit pools' } : {}), ...(expiresAt !== null ? { planExpiresAt: expiresAt } : {}), windows, credits };
}

export function qoderAccountUsage(value: unknown, now = Date.now()): SubscriptionUsage {
  const data = record(value);
  const credits: SubscriptionUsage['credits'] = {};
  const windows: Quota[] = [];
  const dedicated = Array.isArray(data.dedicatedResourcePackages) ? data.dedicatedResourcePackages : [];
  const pools: [string, unknown, string][] = [
    ['plan', data.userQuota, 'total'],
    ['add_on', data.addOnQuota, 'total'],
    ['organization', data.orgResourcePackage, 'cap'],
    ...dedicated.map((pool, index): [string, unknown, string] => [`dedicated_${index + 1}`, pool, 'total']),
  ];
  for (const [name, value, totalField] of pools) {
    const pool = record(value);
    if (pool.available === false) continue;
    const total = number(pool[totalField]), used = number(pool.used), remaining = number(pool.remaining);
    const percent = total === 0 ? null : number(pool.percentage) ?? (total && used !== null ? used / total * 100 : null);
    if (total === null && used === null && remaining === null && percent === null) continue;
    credits[name] = { total, used, remaining };
    windows.push(window('qoder', name, percent === null ? null : Math.min(100, percent), null, now));
  }
  const percent = number(data.totalUsagePercentage);
  if (percent !== null || typeof data.isQuotaExceeded === 'boolean') {
    const overall = window('qoder', qoderAccountWindow, percent === null ? null : Math.min(100, percent), null, now);
    if (typeof data.isQuotaExceeded === 'boolean') overall.limited = data.isQuotaExceeded;
    windows.unshift(overall);
  }
  const expiresAt = number(data.expiresAt);
  return { provider: 'qoder', observedAt: now, status: windows.length ? 'ok' : 'unavailable',
    ...(expiresAt && expiresAt <= 8.64e15 ? { planExpiresAt: expiresAt } : {}), windows, credits };
}
export function kimiUsage(value: unknown, now = Date.now()): SubscriptionUsage {
  const envelope = record(value), data = record(envelope.data);
  if (envelope.code !== 0 || data.kind !== 'ok') return unavailable('kimi', 'Native CLI could not retrieve subscription usage');
  const quota = record(data.quota), usages = record(quota.usages);
  const windows: Quota[] = [];
  for (const [key, name] of [['limit5h', 'five_hour'], ['limit7d', 'seven_day'], ['monthTotal', 'month_total'], ['monthCode', 'month_code']] as const) {
    if (!(key in usages)) continue;
    const entry = record(usages[key]), ratio = number(entry.usedRatio);
    windows.push(window('kimi', name, ratio === null ? null : ratio * 100, reset(entry.resetAt), now));
  }
  const extra = record(quota.extraUsage), credits: SubscriptionUsage['credits'] = {};
  const remaining = number(extra.balanceCents), total = number(extra.totalCents);
  if (remaining !== null || total !== null) credits.booster_wallet_cents = { remaining, total, used: null };
  const monthlyUsed = number(extra.monthlyUsedCents), monthlyTotal = number(extra.monthlyChargeLimitCents);
  if (extra.monthlyChargeLimitEnabled === true && (monthlyUsed !== null || monthlyTotal !== null)) credits.monthly_charge_cents = { used: monthlyUsed, total: monthlyTotal, remaining: null };
  return { provider: 'kimi', observedAt: now, status: windows.length || Object.keys(credits).length ? 'ok' : 'unavailable', windows, credits };
}
export function kimiReady(value: unknown): { origin: URL; token: string } {
  const data = record(value);
  if (typeof data.origin !== 'string' || typeof data.token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(data.token)) throw new Error('Invalid native ready message');
  const origin = new URL(data.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port || Number(origin.port) < 1 || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Invalid native loopback origin');
  return { origin, token: data.token };
}

function nativeEnv(qoder: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TERM: 'xterm-256color', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC', NO_BROWSER: '1' };
  for (const key of ['PATH', 'HOME', 'SHELL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) if (process.env[key]) env[key] = process.env[key];
  if (qoder && process.env.QODER_PERSONAL_ACCESS_TOKEN) env.QODER_PERSONAL_ACCESS_TOKEN = process.env.QODER_PERSONAL_ACCESS_TOKEN;
  return env;
}
async function session<T>(command: string, args: string[], cwd: string, signal: AbortSignal, read: (text: string, send: (input: string) => void) => Promise<T | undefined>, env = nativeEnv(false), initialInput?: string): Promise<T> {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  let bytes = 0, text = '', busy = false, ptyPid: number | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true; signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value!);
      };
      const abort = () => finish(new Error('Native usage lookup timed out or stopped'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      child.once('error', () => finish(new Error('Native CLI is unavailable')));
      child.once('close', () => finish(new Error('Native CLI exited without usage')));
      child.stdin.on('error', () => {});
      child.stderr.on('data', chunk => { bytes += chunk.length; if (bytes > 512 * 1024) finish(new Error('Native output limit exceeded')); });
      const inspect = async () => {
        if (busy || settled) return;
        busy = true;
        try {
          while (!settled) {
            const version = text.length;
            const value = await read(text, input => { if (!settled) child.stdin.write(input); });
            if (value !== undefined) { finish(undefined, value); break; }
            if (text.length === version) break;
          }
        } catch { finish(new Error('Native usage response is unavailable')); }
        finally { busy = false; }
      };
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 512 * 1024) return finish(new Error('Native output limit exceeded'));
        text += chunk.toString();
        if (command === 'script' && !ptyPid) {
          const match = /QUOTIENT_PTY_PID=(\d+)\r?\n/.exec(text);
          if (match) ptyPid = Number(match[1]);
        }
        void inspect();
      });
      if (initialInput !== undefined && !settled) child.stdin.write(initialInput);
    });
  } finally {
    child.stdin.destroy();
    killGroup(ptyPid, 'SIGTERM');
    killGroup(child.pid, 'SIGTERM');
    const timer = setTimeout(() => { killGroup(ptyPid, 'SIGKILL'); killGroup(child.pid, 'SIGKILL'); }, 1500);
    await exit;
    clearTimeout(timer);
    killGroup(ptyPid, 'SIGKILL');
  }
}

export class UsageLookup {
  private cache = new Map<string, SubscriptionUsage>();
  private active = new Map<string, Promise<SubscriptionUsage>>();
  private controller = new AbortController();
  private refresh?: NodeJS.Timeout;
  constructor(private store: Store, private commands = { qoder: 'qodercli', kimi: 'kimi' }, private timeoutMs = 45000, private cacheMs = 30000,
    private config?: Pick<Config, 'accounts' | 'sessions' | 'models'>) {}
  lookup(provider: UsageProvider, account?: string): Promise<SubscriptionUsage> {
    if (provider !== 'qoder' && provider !== 'kimi') return Promise.reject(new Error('Unsupported usage provider'));
    const named = account && provider === 'qoder' ? this.config?.accounts.find(entry => entry.provider === provider && entry.id === account) : undefined;
    if (account && !named) return Promise.resolve(unavailable(provider, 'Unknown usage account'));
    const home = provider === 'qoder' ? named?.credential_home ?? (this.config?.sessions.qoder_entry ? this.config.sessions.credential_home : undefined) : undefined;
    const subscription = account ? `${provider}/${account}` : provider;
    if (this.controller.signal.aborted) return Promise.resolve(unavailable(provider, 'Usage lookup stopped'));
    const cached = this.cache.get(subscription);
    const now = Date.now();
    if (cached && now - cached.observedAt < this.cacheMs) return Promise.resolve({ ...cached, windows: cached.windows.map(q => q.resetsAt !== null && q.resetsAt <= now ? { ...q, percent: null, limited: false, source: 'expired' } : q) });
    const pending = this.active.get(subscription);
    if (pending) return pending;
    const task = this.run(provider, undefined, home).then(result => {
      if (account) {
        result.account = account;
        result.windows = result.windows.map(q => ({ ...q, subscription }));
      }
      if (!this.controller.signal.aborted) {
        if (result.status === 'ok') this.store.subscriptionUsage(result);
        this.cache.set(subscription, result);
      }
      return result;
    }).finally(() => this.active.delete(subscription));
    this.active.set(subscription, task);
    return task;
  }
  startQoderRefresh(): void {
    const config = this.config;
    if (this.refresh || this.controller.signal.aborted || !config?.sessions.qoder_entry) return;
    const refresh = () => {
      const accounts = new Set(config.models.filter(model => model.provider === 'qoder').map(model => model.account));
      for (const entry of config.accounts) if (entry.provider === 'qoder') accounts.add(entry.id);
      void Promise.allSettled([...accounts].map(account => this.lookup('qoder', account)));
    };
    refresh();
    this.refresh = setInterval(refresh, 60_000).unref();
  }
  async kimiReset(launch: SessionLaunch, signal: AbortSignal): Promise<number | undefined> {
    const result = await this.run('kimi', { launch, signal });
    const limited = result.windows.filter(window => window.limited);
    if (!limited.length || limited.some(window => window.resetsAt === null)) return undefined;
    return Math.max(...limited.map(window => window.resetsAt!));
  }
  private async run(provider: UsageProvider, recovery?: { launch: SessionLaunch; signal: AbortSignal }, qoderHome?: string): Promise<SubscriptionUsage> {
    const timeout = AbortSignal.timeout(recovery ? Math.min(this.timeoutMs, 8000) : this.timeoutMs);
    const signal = AbortSignal.any([this.controller.signal, timeout, ...(recovery ? [recovery.signal] : [])]);
    const cwd = await mkdtemp(join(tmpdir(), 'quotient-usage-'));
    try {
      if (provider === 'kimi') {
        let requested = false;
        const launch = recovery?.launch;
        const args = [...(launch?.args ?? []), 'web', '--json', '--host', '127.0.0.1', '--port', '0'];
        return await session(launch?.command ?? this.commands.kimi, args, launch?.cwd ?? cwd, signal, async text => {
          if (requested) return;
          const line = text.split('\n').find(line => line.startsWith('{') && line.endsWith('}'));
          if (!line) return;
          requested = true;
          const ready = kimiReady(JSON.parse(line));
          const response = await fetch(new URL('/api/v1/oauth/usage', ready.origin), { headers: { Authorization: `Bearer ${ready.token}` }, redirect: 'error', signal });
          if (response.status === 401) return unavailable(provider, 'Sign in using the official Kimi CLI', 'login_required');
          if (!response.ok || !response.body) return unavailable(provider, 'Native usage endpoint is unavailable');
          let data = '', bytes = 0;
          for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 65536) throw new Error('Response limit'); data += Buffer.from(chunk).toString(); }
          return kimiUsage(JSON.parse(data));
        }, launch?.env);
      }
      const env = nativeEnv(!qoderHome);
      if (qoderHome) {
        for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) delete env[key];
        env.HOME = qoderHome;
        env.QODER_CONFIG_DIR = join(qoderHome, '.qoder');
      }
      const status = await session(this.commands.qoder, ['status', '-o', 'json'], cwd, signal, async text => {
        try { const data = record(JSON.parse(text)); return typeof data.logged_in === 'boolean' ? data.logged_in : undefined; } catch { return; }
      }, env);
      if (!status) return unavailable(provider, 'Sign in using qodercli login', 'login_required');
      const args = ['--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true, general: { enableAutoUpdate: false }, security: { folderTrust: { enabled: false } } })];
      const control = await this.qoderControlUsage(args, cwd, signal, env).catch(() => undefined);
      if (control?.status === 'ok') return control;
      if (process.platform === 'win32') return unavailable(provider, 'Qoder usage lookup requires the Linux script PTY utility');
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      let sent = false;
      return await session('script', ['-q', '-e', '-c', `printf 'QUOTIENT_PTY_PID=%s\\n' "$$"; exec ${[this.commands.qoder, ...args].map(quote).join(' ')}`, '/dev/null'], cwd, signal, async (text, send) => {
        const plain = terminalText(text);
        if (!sent && plain.includes('Type your message')) { sent = true; send('/usage\r'); }
        if (!sent || !/Tab\/.*Esc back/.test(plain)) return;
        return qoderUsage(text);
      }, env);
    } catch {
      return unavailable(provider, signal.aborted ? 'Native usage lookup timed out or stopped' : 'Native CLI usage lookup failed; check installation and login');
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
  private qoderControlUsage(args: string[], cwd: string, signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<SubscriptionUsage> {
    const frame = (type: string, fields = {}) => JSON.stringify({
      type: 'control_request', request_id: type, request: { type: `daemon.${type}`, ...fields },
    }) + '\n';
    const auth = env.QODER_PERSONAL_ACCESS_TOKEN
      ? { type: 'accessToken', accessToken: env.QODER_PERSONAL_ACCESS_TOKEN }
      : { type: 'qodercli' };
    const initialize = frame('initialize', { daemon_protocol_version: 2, sdk_version: '1.0.63', capabilities: ['multi_session_v2'], auth });
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(Math.min(this.timeoutMs, 20_000))]);
    let offset = 0;
    let requested = false;
    return session(this.commands.qoder, [...args, '--sdk'], cwd, bounded, async (text, send) => {
      for (let end = text.indexOf('\n', offset); end !== -1; end = text.indexOf('\n', offset)) {
        const line = text.slice(offset, end);
        offset = end + 1;
        if (!line.startsWith('{')) continue;
        const envelope = record(JSON.parse(line));
        if (envelope.type !== 'control_response') continue;
        const response = record(envelope.response);
        if (response.request_id === 'initialize' && !requested) {
          if (response.subtype !== 'success') throw new Error('Qoder control initialization failed');
          requested = true;
          send(frame('get_usage_info'));
        }
        if (requested && response.request_id === 'get_usage_info') {
          if (response.subtype !== 'success') throw new Error('Qoder control usage request failed');
          return qoderAccountUsage(record(response.response).usage);
        }
      }
    }, env, initialize);
  }
  async close(): Promise<void> { clearInterval(this.refresh); this.controller.abort(); await Promise.allSettled(this.active.values()); }
}
