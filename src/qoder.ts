import { join } from 'node:path';
import { lines } from './process.js';
import type { SessionRuntime } from './sessions.js';
import { emptyUsage, totalUsage, type Provider, type ProviderEvent, type RunRequest, type SessionRef } from './types.js';
import { assistantBlock, claudeEvents, parseUsage, userMessage, processFailure } from './providers.js';
import { savedLogin } from './node-provider-sessions.js';
import { providerLimit } from './provider-limits.js';

// dont_ask refuses everything that is not allowed by name, even tools of a server marked as trusted.
// The CLI may reach MCP tools through mcp_list, mcp_get and mcp_call; quotient is the only server they can see.
const allowed = ['mcp__quotient__*', 'mcp_list', 'mcp_get', 'mcp_call', 'WebSearch', 'WebFetch'];

export function qoderArgs(r: RunRequest): string[] {
  if (!r.isolatedHome) throw new Error('Qoder requires an isolated CLI session');
  if (r.sessionId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(r.sessionId)) throw new Error('Invalid Qoder session ID');
  return ['--config-dir', join(r.isolatedHome, '.qoder'), '--cwd', r.cwd,
    '--permission-mode', 'dont_ask', ...allowed.flatMap(tool => ['--allowed-tools', tool]), '--allowed-mcp-server-names', 'quotient',
    '--strict-mcp-config', '--mcp-config', join(r.isolatedHome, 'quotient-mcp.json'),
    '--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true, general: { enableAutoUpdate: false }, security: { folderTrust: { enabled: false } } }),
    ...(r.effort ? ['--reasoning-effort', r.effort] : []),
    '--system-prompt', r.instructions, '--model', r.model, '--input-format', 'stream-json', '--output-format', 'stream-json',
    ...(r.sessionId ? ['--resume', r.sessionId] : []), '--tools', 'WebSearch', 'WebFetch', '--print'];
}

export class QoderProvider implements Provider {
  readonly capabilities = { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: true, audio: false, embeddedContext: false, webSearch: true };
  constructor(private entry: string, private sessions: SessionRuntime | undefined, private home: (account?: string) => string) {}
  async auth(account?: string) { return await savedLogin(this.home, account, '.qoder/.auth/user', 'Qoder'); }
  async hasSession(session: SessionRef): Promise<boolean> { return await this.sessions?.hasSession?.('qoder', session) ?? true; }

  async *run(r: RunRequest): AsyncGenerator<ProviderEvent> {
    if (!this.sessions) { yield { type: 'error', message: 'Isolated Qoder session runtime unavailable', unavailable: 'launch' }; return; }
    let done = false;
    let failed = false;
    let started = false;
    const accounted = emptyUsage(), credited = new Map<string, number>();
    const messages = new Set<string>(), execCalls = new Set<unknown>();
    try {
      const launch = await this.sessions.prepare({ ...r, provider: 'qoder' }, this.entry, qoderArgs);
      started = true;
      for await (const line of lines(launch.command, launch.args, { cwd: launch.cwd ?? r.cwd, env: launch.env, signal: r.signal }, userMessage(r))) {
        const parsed = JSON.parse(line);
        // Every block of a message repeats its request's credits. The result's total_credits covers the whole
        // session, including turns before a resume, so requests are added up instead.
        const request = parsed.type === 'assistant' ? parsed.message : undefined, spent = request?.usage?.credits;
        if (typeof request?.id === 'string' && typeof spent === 'number' && Number.isFinite(spent) && request.usage.billable !== false) {
          const more = spent - (credited.get(request.id) ?? 0);
          if (more > 0) { credited.set(request.id, spent); yield { type: 'credits', credits: more }; }
        }
        const event = assistantBlock(parsed, messages);
        if (!event) continue;
        if (event.type === 'result' && event.usage && typeof event.usage.input_tokens === 'number') {
          const total = parseUsage(event.usage);
          if (totalUsage(total) > 0) yield { type: 'usage', usage: { input: Math.max(0, total.input - accounted.input), output: Math.max(0, total.output - accounted.output), cacheRead: Math.max(0, total.cacheRead - accounted.cacheRead), cacheWrite: Math.max(0, total.cacheWrite - accounted.cacheWrite), estimated: false } };
        }
        for (const normalized of claudeEvents(event.type === 'result' ? { ...event, usage: undefined } : event, execCalls)) {
          if (normalized.type === 'usage') {
            // The CLI replaces token counts with zeros. Leave those calls to the core's estimate.
            if (totalUsage(normalized.usage) === 0) continue;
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
      if (!done) yield { type: 'error', message: 'Qoder exited without a terminal result', unavailable: 'crash' };
    } catch (error) {
      if (r.signal.aborted) throw error;
      if (failed) return;
      const message = error instanceof Error ? error.message : String(error);
      yield { type: 'error', message: r.mcpToken ? message.replaceAll(r.mcpToken, '[redacted]') : message, ...providerLimit(message), ...processFailure(error, started) };
    }
  }
}
