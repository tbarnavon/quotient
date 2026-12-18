import { fileURLToPath } from 'node:url';
import type { SessionRuntime } from './sessions.js';
import { capture, lines } from './process.js';
import { emptyUsage, type Provider, type ProviderEvent, type RunRequest, type Usage, type Quota } from './types.js';

type Json = Record<string, any>;
const tokens = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
export function parseUsage(u: Json): Usage {
  return { input: tokens(u.input_tokens), output: tokens(u.output_tokens), cacheRead: tokens(u.cache_read_input_tokens ?? u.cached_input_tokens), cacheWrite: tokens(u.cache_creation_input_tokens), estimated: false };
}
export function quotaEvent(window: string, info: Json): Quota {
  const n = info.utilization;
  const percent = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(100, n <= 1 ? n * 100 : n)) : null;
  const reset = info.resetsAt ?? info.resets_at;
  const resetsAt = typeof reset === 'number' && reset > 0 && Number.isFinite(reset) ? (reset < 1e12 ? reset * 1000 : reset) : null;
  return { subscription: 'claude', window, percent, resetsAt, limited: info.status === 'rejected', source: 'cli' };
}
export function claudeEvents(e: Json): ProviderEvent[] {
  if (e.type === 'system' && e.subtype === 'init') return [{ type: 'session', id: e.session_id }];
  if (e.type === 'assistant') {
    const events: ProviderEvent[] = (e.message?.content ?? []).flatMap((b: Json): ProviderEvent[] => {
      if (b.type === 'text') return [{ type: 'text', text: b.text }];
      if (b.type === 'tool_use') return [{ type: 'tool', name: b.name, input: b.input }];
      return [];
    });
    if (e.message?.usage) events.push({ type: 'usage', usage: parseUsage(e.message.usage) });
    return events;
  }
  if (e.type === 'user') return (e.message?.content ?? []).filter((b: Json) => b.type === 'tool_result').map((b: Json) => ({ type: 'tool_result', error: Boolean(b.is_error) }));
  if (e.type === 'rate_limit_event') {
    const q = e.rate_limit_info ?? {};
    const result: ProviderEvent[] = [{ type: 'quota', quota: quotaEvent(q.rateLimitType ?? 'unknown', q) }];
    for (const [window, data] of Object.entries(q.unifiedWindows ?? {})) result.push({ type: 'quota', quota: quotaEvent(window, data as Json) });
    return result;
  }
  if (e.type === 'result') {
    const result: ProviderEvent[] = [];
    if (e.usage) result.push({ type: 'usage', usage: parseUsage(e.usage) });
    if (e.is_error) result.push({ type: 'error', message: (e.errors ?? [e.result ?? e.subtype ?? 'Claude failed']).join('; '), rateLimited: /rate.?limit|quota/i.test(JSON.stringify(e)) });
    result.push({ type: 'done' });
    return result;
  }
  return [];
}
export function codexEvents(e: Json): ProviderEvent[] {
  if (e.type === 'thread.started') return [{ type: 'session', id: e.thread_id }];
  if (e.type === 'item.completed' && e.item?.type === 'agent_message') return [{ type: 'text', text: e.item.text }];
  if (e.type === 'item.started' && e.item?.type === 'mcp_tool_call') return [{ type: 'tool', name: e.item.tool, input: e.item.arguments }];
  if (e.type === 'item.completed' && e.item?.type === 'mcp_tool_call') return [{ type: 'tool_result', error: e.item.status === 'failed' || Boolean(e.item.error) }];
  if (e.type === 'turn.completed') return [{ type: 'usage', usage: { ...emptyUsage(), input: Math.max(0, tokens(e.usage?.input_tokens) - tokens(e.usage?.cached_input_tokens)), cacheRead: tokens(e.usage?.cached_input_tokens), output: tokens(e.usage?.output_tokens) } }, { type: 'done' }];
  if (e.type === 'turn.failed' || e.type === 'error') return [{ type: 'error', message: e.error?.message ?? e.message ?? 'Codex failed', rateLimited: /rate.?limit|quota/i.test(JSON.stringify(e)) }];
  return [];
}
export function providerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(QUOTIENT_|T3_|ANTHROPIC_|OPENAI_|AZURE_OPENAI_|AWS_|GOOGLE_|GEMINI_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN|CODEX_API_KEY|CHATGPT_API_KEY)/.test(key)) delete env[key];
  }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.CLAUDE_CODE_DISABLE_CLAUDEAI_MCP_SERVERS = '1';
  return env;
}
export function claudeArgs(r: RunRequest): string[] {
  const mcp = JSON.stringify({ mcpServers: { quotient: { command: process.execPath, args: [fileURLToPath(new URL('./mcp.js', import.meta.url))], env: { QUOTIENT_MCP_URL: r.mcpUrl, QUOTIENT_MCP_TOKEN: r.mcpToken, QUOTIENT_MCP_ROLE: r.role } } } });
  if (!r.isolatedHome) throw new Error('Native file tools require an isolated CLI session');
  const files = 'Read,Write,Edit,Glob,Grep,NotebookEdit';
  const connection = Buffer.from(JSON.stringify({ url: new URL('/native-tools', r.mcpUrl).href, token: r.mcpToken })).toString('base64');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const hook = (phase: string) => ({ matcher: 'Read|Write|Edit|Glob|Grep|NotebookEdit', hooks: [{ type: 'command', command: [process.execPath, fileURLToPath(new URL('./native-hook.js', import.meta.url)), connection, phase].map(quote).join(' '), timeout: 15 }] });
  return ['-p', '--output-format', 'stream-json', '--verbose', '--model', r.model,
    '--restricted', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--tools', files, '--disallowedTools', 'Bash,PowerShell,Agent,Task,WebFetch,WebSearch,Skill',
    '--strict-mcp-config', '--mcp-config', mcp, '--allowedTools', `${files},mcp__quotient__*`,
    '--setting-sources', '', '--settings', JSON.stringify({ hooks: { PreToolUse: [hook('before')], PostToolUse: [hook('after')], PostToolUseFailure: [hook('after')] }, permissions: { deny: ['Read(//sessions/**)', 'Read(//home/**)', 'Read(//data/**)', 'Read(**/.credentials.json)', 'Write(**/.credentials.json)', 'Edit(**/.credentials.json)'] } }),
    '--disable-slash-commands', '--no-chrome', '--system-prompt-snapshot', 'off', '--append-system-prompt', r.instructions,
    ...(r.sessionId ? ['--resume', r.sessionId] : [])];
}
export function codexArgs(r: RunRequest): string[] {
  const mcpPath = fileURLToPath(new URL('./mcp.js', import.meta.url));
  const configs = [
    'features.shell_tool=false', 'features.unified_exec=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
    'features.apps=false', 'features.browser_use=false', 'web_search="disabled"',
    'approval_policy="never"', 'sandbox_mode="read-only"',
    `mcp_servers.quotient.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.quotient.args=${JSON.stringify([mcpPath])}`,
    `mcp_servers.quotient.env={QUOTIENT_MCP_URL=${JSON.stringify(r.mcpUrl)},QUOTIENT_MCP_TOKEN=${JSON.stringify(r.mcpToken)},QUOTIENT_MCP_ROLE=${JSON.stringify(r.role)}}`,
  ];
  return ['exec', ...(r.sessionId ? ['resume', r.sessionId] : []), '--json', '--skip-git-repo-check', '--model', r.model, ...configs.flatMap(c => ['-c', c]), '-'];
}
export class CliProvider implements Provider {
  constructor(readonly name: 'claude' | 'codex', private command: string = name, private sessions?: SessionRuntime) {}
  async auth(): Promise<{ loggedIn: boolean; detail: string }> {
    try {
      const out = await capture(this.command, this.name === 'claude' ? ['auth', 'status'] : ['login', 'status']);
      if (this.name === 'claude') return { loggedIn: JSON.parse(out).loggedIn === true, detail: 'Official Claude CLI login status' };
      return { loggedIn: /logged in/i.test(out) && !/not logged in/i.test(out), detail: out };
    } catch (e) { return { loggedIn: false, detail: String(e) }; }
  }
  async *run(r: RunRequest): AsyncGenerator<ProviderEvent> {
    if (this.name !== 'claude') { yield { type: 'error', message: 'Codex execution is disabled until its native tools are isolated' }; return; }
    if (!this.sessions) { yield { type: 'error', message: 'Isolated CLI session runtime unavailable; no same-user fallback' }; return; }
    const prompt = this.name === 'claude' ? r.prompt : `${r.instructions}\n\n${r.prompt}`;
    let done = false;
    let accounted = emptyUsage();
    const messages = new Set<string>();
    try {
      const launch = await this.sessions.prepare(r, this.command, claudeArgs);
      for await (const line of lines(launch.command, launch.args, { cwd: r.cwd, env: launch.env, signal: r.signal }, prompt)) {
        let event: Json;
        try { event = JSON.parse(line); } catch { throw new Error('Provider emitted invalid JSON'); }
        if (event.type === 'assistant' && typeof event.message?.id === 'string') {
          if (messages.has(event.message.id)) continue;
          messages.add(event.message.id);
        }
        for (const normalized of (this.name === 'claude' ? claudeEvents(event) : codexEvents(event))) {
          if (normalized.type === 'usage' && this.name === 'claude') {
            const u = normalized.usage;
            const delta = event.type === 'result' ? {
              input: Math.max(0, u.input - accounted.input), output: Math.max(0, u.output - accounted.output),
              cacheRead: Math.max(0, u.cacheRead - accounted.cacheRead), cacheWrite: Math.max(0, u.cacheWrite - accounted.cacheWrite), estimated: false,
            } : u;
            accounted = { input: accounted.input + delta.input, output: accounted.output + delta.output, cacheRead: accounted.cacheRead + delta.cacheRead, cacheWrite: accounted.cacheWrite + delta.cacheWrite, estimated: false };
            yield { type: 'usage', usage: delta };
          } else {
            if (normalized.type === 'done') done = true;
            yield normalized;
          }
        }
      }
      if (!done) yield { type: 'error', message: 'Provider exited without a terminal result' };
    } catch (e) {
      if (r.signal.aborted) throw e;
      yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
    }
  }
}
export function providers(sessions?: SessionRuntime): Record<'claude' | 'codex', Provider> { return { claude: new CliProvider('claude', 'claude', sessions), codex: new CliProvider('codex') }; }
