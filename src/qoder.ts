import { join } from 'node:path';
import { lines } from './process.js';
import type { SessionRuntime } from './sessions.js';
import { emptyUsage, type Provider, type ProviderEvent, type RunRequest } from './types.js';
import { claudeEvents, parseUsage } from './providers.js';
import { savedLogin } from './node-provider-sessions.js';
import { providerLimit } from './provider-limits.js';

export function qoderArgs(r: RunRequest): string[] {
  if (!r.isolatedHome) throw new Error('Qoder requires an isolated CLI session');
  if (r.sessionId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(r.sessionId)) throw new Error('Invalid Qoder session ID');
  return ['--config-dir', join(r.isolatedHome, '.qoder'), '--cwd', r.cwd,
    '--permission-mode', 'dont_ask', '--allowed-mcp-server-names', 'quotient',
    '--strict-mcp-config', '--mcp-config', join(r.isolatedHome, 'quotient-mcp.json'),
    '--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true, general: { enableAutoUpdate: false }, security: { folderTrust: { enabled: false } } }),
    '--system-prompt', r.instructions, '--model', r.model, '--input-format', 'stream-json', '--output-format', 'stream-json',
    ...(r.sessionId ? ['--resume', r.sessionId] : []), '--tools', 'WebSearch', 'WebFetch', '--print'];
}

export class QoderProvider implements Provider {
  readonly capabilities = { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true };
  constructor(private entry: string, private sessions: SessionRuntime | undefined, private home: (account?: string) => string) {}
  async auth(account?: string) { return await savedLogin(this.home, account, '.qoder/.auth/user', 'Qoder'); }

  async *run(r: RunRequest): AsyncGenerator<ProviderEvent> {
    if (!this.sessions) { yield { type: 'error', message: 'Isolated Qoder session runtime unavailable' }; return; }
    let done = false;
    let failed = false;
    const accounted = emptyUsage();
    const messages = new Set<string>();
    try {
      const launch = await this.sessions.prepare({ ...r, provider: 'qoder' }, this.entry, qoderArgs);
      const input = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: r.prompt }] } });
      for await (const line of lines(launch.command, launch.args, { cwd: launch.cwd ?? r.cwd, env: launch.env, signal: r.signal }, `${input}\n`)) {
        const event = JSON.parse(line);
        if (event.type === 'assistant' && typeof event.message?.id === 'string') {
          if (messages.has(event.message.id)) continue;
          messages.add(event.message.id);
        }
        if (event.type === 'result' && event.usage && typeof event.usage.input_tokens === 'number') {
          const total = parseUsage(event.usage);
          yield { type: 'usage', usage: { input: Math.max(0, total.input - accounted.input), output: Math.max(0, total.output - accounted.output), cacheRead: Math.max(0, total.cacheRead - accounted.cacheRead), cacheWrite: Math.max(0, total.cacheWrite - accounted.cacheWrite), estimated: false } };
        }
        for (const normalized of claudeEvents(event.type === 'result' ? { ...event, usage: undefined } : event)) {
          if (normalized.type === 'usage') {
            for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) accounted[key] += normalized.usage[key];
          }
          if (normalized.type === 'error') {
            failed = true;
            if (r.mcpToken) normalized.message = normalized.message.replaceAll(r.mcpToken, '[redacted]');
          }
          if (normalized.type === 'done') done = true;
          yield normalized;
        }
      }
      if (!done) yield { type: 'error', message: 'Qoder exited without a terminal result' };
    } catch (error) {
      if (r.signal.aborted) throw error;
      if (failed) return;
      const message = error instanceof Error ? error.message : String(error);
      yield { type: 'error', message: r.mcpToken ? message.replaceAll(r.mcpToken, '[redacted]') : message, ...providerLimit(message) };
    }
  }
}
