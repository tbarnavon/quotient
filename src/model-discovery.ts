import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { claudeLogins } from './claude-login.js';
import type { Config, Model } from './config.js';
import { hasCodexLogin } from './native-auth.js';
import { kimiSessionConfig, nodeProviderEntry, providerPackages } from './node-provider-sessions.js';
import { capture, lines } from './process.js';
import { requireProviders } from './provider-install.js';
import { sessionEnv, syncClaudeLogin } from './sessions.js';
import type { Quota } from './types.js';

export const nativeModelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/);
export type DiscoveredModel = { model: string; name: string; relative_cost?: number; creditMultiplier?: number };
const named = z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/u);
const claudeModel = z.object({ resolvedModel: nativeModelId.optional(), value: nativeModelId, displayName: named });
const codexModel = z.object({ model: nativeModelId, displayName: named, hidden: z.boolean().optional() });
const qoderModel = z.object({
  value: nativeModelId, displayName: named, isEnabled: z.boolean().optional(),
  isFree: z.boolean().optional(), priceFactor: z.number().nonnegative().optional(),
  outerProvider: z.unknown().optional(),
});

export function qoderPricedModels(response: unknown): DiscoveredModel[] {
  const result = z.object({ models: z.array(z.unknown()).max(256) }).safeParse(response);
  if (!result.success) return [];
  return result.data.models.flatMap(entry => {
    const model = qoderModel.safeParse(entry);
    if (!model.success || model.data.isEnabled === false || model.data.outerProvider) return [];
    const rate = model.data.priceFactor ?? (model.data.isFree ? 0 : undefined);
    return [{ model: model.data.value, name: model.data.displayName, ...(rate === undefined ? {} : { creditMultiplier: rate }) }];
  });
}

/** API list prices of the current Claude family, relative to Sonnet (December 2026). */
export function claudeRelativeCost(model: string): number {
  return /(?:^|-)haiku(?:-|$)/.test(model) ? 0.1 : /(?:^|-)fable(?:-|$)/.test(model) ? 4 : /(?:^|-)opus(?:-|$)/.test(model) ? 2 : 1;
}
export function claudeModelChoices(response: unknown): DiscoveredModel[] {
  const values = z.object({ models: z.array(z.unknown()).max(256) }).safeParse(response);
  if (!values.success) return [];
  return values.data.models.flatMap(entry => {
    const result = claudeModel.safeParse(entry);
    if (!result.success || result.data.value === 'default') return [];
    const { value, resolvedModel, displayName } = result.data;
    const model = resolvedModel ?? value;
    const version = /^claude-[a-z]+-([0-9]+(?:-[0-9]+)?)(?:-|$)/.exec(model)?.[1]?.replaceAll('-', '.');
    const name = version && !displayName.includes(version) ? `${displayName} ${version}` : displayName;
    return [{ model, name, relative_cost: claudeRelativeCost(model) }];
  });
}

export function qoderModelChoices(output: string[]): DiscoveredModel[] {
  const header = output.findIndex(line => line.trim() === 'MODEL');
  if (header < 0) return [];
  return output.slice(header + 1).flatMap(line => {
    const id = nativeModelId.safeParse(line.trim());
    // Custom providers have a parenthesized ID. Only the built-in model names use our subscription.
    return id.success ? [{ model: id.data, name: id.data }] : [];
  });
}

const noHooks = '{"disableAllHooks":true}';
const emptyMcp = '{"mcpServers":{}}';

/** Probes run Claude on a throwaway copy of the login; a token it refreshed must not be lost. */
async function keepRefreshedClaudeLogin(home: string, credentialHome: string): Promise<void> {
  await syncClaudeLogin(home, credentialHome, process.getuid?.() ?? -1)
    .catch(error => console.error(`Could not save the refreshed Claude login: ${error instanceof Error ? error.message : String(error)}`));
}
async function copyState(source: string, home: string, names: string[]) {
  for (const name of names) {
    const path = join(source, name);
    try {
      const file = await lstat(path);
      if (!file.isFile() || (file.mode & 0o007) || file.size > 1024 * 1024 || await realpath(path) !== path) continue;
      const target = join(home, name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(path, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export async function discoverNativeModels(config: Config, provider: Model['provider'], credential_home = config.sessions.credential_home): Promise<DiscoveredModel[]> {
  const { codex_binary, qoder_entry } = config.sessions;
  if (provider === 'kimi') return (await kimiSessionConfig(credential_home)).models;
  requireProviders();
  if (provider === 'claude') await claudeLogins.fresh(credential_home);
  const home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-models-'));
  // Qoder authenticates the SDK daemon before fetching the live account catalog.
  const signal = AbortSignal.timeout(provider === 'qoder' ? 30_000 : 8_000);
  try {
    await mkdir(join(home, 'tmp'), { mode: 0o700 });
    const env = { ...sessionEnv(home), NO_COLOR: '1', DO_NOT_TRACK: '1', CODEX_HOME: join(home, '.codex'), QODER_CONFIG_DIR: join(home, '.qoder') };
    const options = { cwd: home, env, signal };
    if (provider === 'claude') {
      await copyState(credential_home, home, ['.claude/.credentials.json', '.claude.json']);
      const input = JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n';
      for await (const line of lines('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--strict-mcp-config', '--mcp-config', emptyMcp, '--setting-sources', '', '--tools', '', '--settings', noHooks], options, input)) {
        const frame = JSON.parse(line);
        if (frame.type === 'control_response' && frame.response?.request_id === 'models') return claudeModelChoices(frame.response.response);
      }
    } else if (provider === 'codex' && codex_binary) {
      const authFile = '.codex/auth.json';
      await copyState(credential_home, home, [authFile]);
      const auth = await readFile(join(home, authFile)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!auth || !hasCodexLogin(auth)) return [];
      let send!: (line: string) => void;
      for await (const line of lines(codex_binary, ['-c', 'cli_auth_credentials_store="file"', 'app-server'], options, write => {
        send = write;
        send(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'quotient', version: '0.0.1' } } }));
      })) {
        const frame = JSON.parse(line);
        if (frame.id === 1) {
          if (!frame.result) return [];
          send(JSON.stringify({ method: 'initialized' }));
          send(JSON.stringify({ id: 2, method: 'model/list', params: { limit: 100, includeHidden: false } }));
        }
        if (frame.id === 2) {
          const result = z.object({ data: z.array(z.unknown()).max(256) }).safeParse(frame.result);
          return result.success ? result.data.data.flatMap(entry => {
            const item = codexModel.safeParse(entry);
            return item.success && !item.data.hidden ? [{ model: item.data.model, name: item.data.displayName }] : [];
          }) : [];
        }
      }
    } else if (provider === 'qoder' && qoder_entry) {
      // Avoid starting the CLI's interactive login from a catalog refresh.
      await lstat(join(credential_home, '.qoder/.auth/user'));
      await copyState(credential_home, home, ['.qoder/.auth/user', '.qoder/.auth/machine_id']);
      const { entry } = await nodeProviderEntry('qoder', qoder_entry);
      const flags = ['--strict-mcp-config', '--mcp-config', emptyMcp, '--setting-sources', '', '--settings', noHooks];
      const frame = (type: string, fields: object) => JSON.stringify({
        type: 'control_request', request_id: type, request: { type: `daemon.${type}`, ...fields },
      });
      let send!: (line: string) => void;
      try {
        for await (const line of lines(process.execPath, [entry, ...flags, '--sdk'], options, write => {
          send = write;
          send(frame('initialize', { daemon_protocol_version: 2, sdk_version: '1.0.63',
            capabilities: ['multi_session_v2'], auth: { type: 'qodercli' } }));
        })) {
          if (!line.startsWith('{')) continue;
          const message = JSON.parse(line);
          if (message.type !== 'control_response') continue;
          const response = message.response;
          if (response?.subtype !== 'success') break;
          if (response.request_id === 'initialize') send(frame('get_models', { fetchStrategy: 'live' }));
          if (response.request_id === 'get_models') {
            const models = qoderPricedModels(response.response);
            if (models.length) return models;
            break;
          }
        }
      } catch {
        signal.throwIfAborted();
      }
      const output: string[] = [];
      for await (const line of lines(process.execPath, [entry, '--list-models', ...flags], options)) output.push(line);
      return qoderModelChoices(output);
    }
    return [];
  } finally {
    if (provider === 'claude') await keepRefreshedClaudeLogin(home, credential_home);
    await rm(home, { recursive: true, force: true });
  }
}

export function parseClaudeLimits(data: unknown, now = Date.now()): Quota[] {
  const snapshot = z.object({
    rate_limits_available: z.literal(true),
    rate_limits: z.record(z.string(), z.unknown()),
  }).safeParse(data);
  if (!snapshot.success) return [];
  const windows = z.object({
    utilization: z.number().min(0).nullish(),
    resets_at: z.iso.datetime({ offset: true }).nullish(),
  });
  return Object.entries(snapshot.data.rate_limits).flatMap(([name, value]) => {
    if (!/^five_hour$|^seven_day(?:_(?:opus|sonnet|haiku))?$/.test(name)) return [];
    const quota = windows.safeParse(value);
    if (!quota.success || quota.data.utilization == null) return [];
    const resetsAt = quota.data.resets_at ? Date.parse(quota.data.resets_at) : null;
    if (resetsAt !== null && resetsAt <= now) return [];
    return [{ subscription: 'claude', window: name, percent: Math.min(100, quota.data.utilization),
      resetsAt, limited: quota.data.utilization >= 100, source: 'native_usage' }];
  });
}

export function parseCodexLimits(data: unknown, now = Date.now()): Quota[] {
  const snapshot = z.object({
    rateLimits: z.object({ primary: z.unknown().optional(), secondary: z.unknown().optional() }),
  }).safeParse(data);
  if (!snapshot.success) return [];
  const windows = z.object({
    usedPercent: z.number().min(0), windowDurationMins: z.number().positive().nullish(),
    resetsAt: z.number().positive().max(8_640_000_000_000).nullish(),
  });
  return Object.entries(snapshot.data.rateLimits).flatMap(([name, value]) => {
    const quota = windows.safeParse(value);
    if (!quota.success) return [];
    const { resetsAt: seconds, windowDurationMins, usedPercent } = quota.data;
    const resetsAt = seconds ? seconds * 1000 : null;
    if (resetsAt !== null && resetsAt <= now) return [];
    const window = windowDurationMins === 300 ? 'five_hour' : windowDurationMins === 10_080 ? 'weekly' : name;
    return [{ subscription: 'codex', window, percent: Math.min(100, usedPercent), resetsAt,
      limited: usedPercent >= 100, source: 'native_usage' }];
  });
}

export async function discoverNativeLimits(config: Config, provider: 'claude' | 'codex', credential_home = config.sessions.credential_home): Promise<Quota[]> {
  const { codex_binary } = config.sessions;
  const credential = provider === 'claude' ? '.claude/.credentials.json' : '.codex/auth.json';
  if (!(await lstat(join(credential_home, credential)).catch(() => undefined))?.isFile()) return [];
  if (provider === 'claude') await claudeLogins.fresh(credential_home);
  const home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-limits-'));
  const signal = AbortSignal.timeout(10_000);
  const env = {
    ...sessionEnv(home), NO_COLOR: '1', DO_NOT_TRACK: '1', CODEX_HOME: join(home, '.codex'),
    // Claude includes its subscription meter in the traffic disabled for normal model probes.
    ...(provider === 'claude' ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined, DISABLE_TELEMETRY: '1' } : {}),
  };
  const options = { cwd: home, env, signal };
  try {
    await mkdir(join(home, 'tmp'), { mode: 0o700 });
    await copyState(credential_home, home, provider === 'claude' ? [credential, '.claude.json'] : [credential]);
    await lstat(join(home, credential));
    let send!: (line: string) => void;
    if (provider === 'claude') {
      const frame = (subtype: string, extra = {}) => JSON.stringify({
        type: 'control_request', request_id: subtype, request: { subtype, ...extra },
      });
      for await (const line of lines('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--strict-mcp-config', '--mcp-config', emptyMcp, '--setting-sources', '', '--tools', '', '--settings', noHooks], options, write => {
        send = write;
        send(frame('initialize'));
      })) {
        const response = JSON.parse(line).response;
        if (response?.subtype !== 'success') continue;
        if (response.request_id === 'initialize') send(frame('get_usage', { skip_behaviors: true }));
        if (response.request_id === 'get_usage') return parseClaudeLimits(response.response);
      }
    } else if (codex_binary) {
      for await (const line of lines(codex_binary, ['-c', 'cli_auth_credentials_store="file"', 'app-server'], options, write => {
        send = write;
        send(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'quotient', version: '0.0.1' } } }));
      })) {
        const frame = JSON.parse(line);
        if (frame.id === 1 && frame.result) {
          send(JSON.stringify({ method: 'initialized' }));
          send(JSON.stringify({ id: 2, method: 'account/rateLimits/read' }));
        }
        if (frame.id === 2) return parseCodexLimits(frame.result);
      }
    }
    return [];
  } finally {
    if (provider === 'claude') await keepRefreshedClaudeLogin(home, credential_home);
    await rm(home, { recursive: true, force: true });
  }
}

/** The installed CLI version, so cheat-sheet notes can tell when they were written for an older CLI. */
export async function cliVersion(config: Config, provider: Model['provider']): Promise<string | undefined> {
  if (provider === 'qoder' || provider === 'kimi') return providerPackages[provider].version;
  const command = provider === 'claude' ? 'claude' : config.sessions.codex_binary;
  if (!command) return undefined;
  const output = await capture(command, ['--version'], 8_000, { PATH: process.env.PATH ?? '', NO_COLOR: '1' }).catch(() => '');
  return /\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?/.exec(output)?.[0];
}
