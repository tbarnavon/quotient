import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import { cliToolMs } from './http.js';
import type { SessionLaunch, SessionRuntime } from './sessions.js';
import { capture, lines, ProcessFailure } from './process.js';
import { HttpError } from './http.js';
import { clearGeneratedImages, readGeneratedImage } from './images.js';
import { providerLimit } from './provider-limits.js';
import { ownToolName } from './worker-view.js';
import { emptyUsage, type ExecOutput, type Provider, type ProviderEvent, type RunRequest, type SessionRef, type Usage, type Quota } from './types.js';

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
/**
 * Claude streams one assistant message as one event per content block (thinking, text, tool use),
 * each repeating the message's usage. Keep every block, drop exact repeats, count usage once.
 */
export function assistantBlock(event: Json, seen: Set<string>): Json | undefined {
  if (event.type !== 'assistant' || typeof event.message?.id !== 'string') return event;
  const id = event.message.id, block = `${id}\u0000${JSON.stringify(event.message.content ?? [])}`;
  if (seen.has(block)) return undefined;
  seen.add(block);
  if (!seen.has(id)) { seen.add(id); return event; }
  return { ...event, message: { ...event.message, usage: undefined } };
}
// T3 keeps only the last 8000 characters of a command's output, so head, marker and tail stay below that.
const outputHead = 2000, outputTail = 5800;
export function boundOutput(text: string): string {
  if (text.length <= outputHead + outputTail) return text;
  // Neither cut may split a surrogate pair.
  const head = text.slice(0, outputHead).replace(/[\uD800-\uDBFF]$/, ''), tail = text.slice(-outputTail).replace(/^[\uDC00-\uDFFF]/, '');
  return `${head}\n\n[… ${text.length - head.length - tail.length} characters not shown …]\n\n${tail}`;
}
export const isExecTool = (name: unknown): boolean => typeof name === 'string' && ownToolName(name) === 'exec';
/** An exec result for the chat; undefined for a failure that is not a command's result, such as a refused approval. */
function execOutput(text: string, error: boolean): ExecOutput | undefined {
  let r: Json = {};
  // Plain text starts with a line of the exit code and the other fields; a refusal is an error and has none.
  const plain = error ? null : /^exit (-?\d+|null)(, timed out)?(, truncated)?(?=, |\n|$)/.exec(text);
  if (plain) {
    const end = text.indexOf('\n');
    r = { stdout: end < 0 ? '' : text.slice(end + 1), stderr: '', exitCode: plain[1] === 'null' ? null : Number(plain[1]), timedOut: Boolean(plain[2]), truncated: Boolean(plain[3]) };
  } else try { r = JSON.parse(text) ?? {}; } catch { /* not the sandbox's JSON */ }
  if (typeof r.stdout !== 'string' || typeof r.stderr !== 'string' || typeof r.timedOut !== 'boolean') {
    if (error || !text) return undefined;
    // A CLI may replace a large result with its own note, which quotes the start of the JSON.
    return { output: text.includes('{"stdout":') || /^<persisted-output>[\s\S]*\bexit (?:\d+|null)\b/.test(text) ? 'The output was too large to show here. The model was told where to read it.' : boundOutput(text), failed: false };
  }
  const notes = [...(r.truncated ? ['[The sandbox cut this output off.]'] : []), ...(r.timedOut ? ['[Timed out]'] : [])];
  const output = [r.stdout, r.stderr].filter(Boolean).map(part => part.replace(/\n$/, '')).join('\n');
  return { output: [boundOutput(output), ...notes].filter(Boolean).join('\n'), ...(typeof r.exitCode === 'number' ? { exitCode: r.exitCode } : {}), failed: r.exitCode !== 0 || r.timedOut };
}
/** `call` pairs a result with its call, since parallel calls can finish in any order. `detail` says why it failed; `exec` is a command's output. */
export function toolResult(call: unknown, error: boolean, content?: unknown, exec = false): ProviderEvent {
  const text = (Array.isArray(content) ? content.map((part: Json) => typeof part?.text === 'string' ? part.text : '').join('\n') : typeof content === 'string' ? content : '').trim();
  const output = exec ? execOutput(text, error) : undefined;
  return { type: 'tool_result', error, ...(typeof call === 'string' ? { call } : {}), ...(output ? { exec: output } : error && text ? { detail: text.slice(0, 2000) } : {}) };
}
/** `execCalls` carries the IDs of exec calls from one line of a run to the next; their results name no tool. */
export function claudeEvents(e: Json, execCalls = new Set<unknown>()): ProviderEvent[] {
  if (e.type === 'system' && e.subtype === 'init') {
    const failed = Array.isArray(e.mcp_servers) && e.mcp_servers.some((server: Json) => server?.name === 'quotient' && server.status === 'failed');
    return [{ type: 'session', id: e.session_id }, ...(failed ? [{ type: 'tools_unavailable' } as const] : [])];
  }
  if (e.type === 'system' && e.subtype === 'compact_boundary') return [{ type: 'compacted' }];
  if (e.type === 'assistant') {
    const events: ProviderEvent[] = (e.message?.content ?? []).flatMap((b: Json): ProviderEvent[] => {
      if (b.type === 'text') return [{ type: 'text', text: b.text }];
      if (b.type === 'tool_use' && isExecTool(b.name) && typeof b.id === 'string') execCalls.add(b.id);
      if (b.type === 'tool_use') return [{ type: 'tool', name: b.name, input: b.input, ...(typeof b.id === 'string' ? { call: b.id } : {}) }];
      return [];
    });
    if (e.message?.usage) events.push({ type: 'usage', usage: parseUsage(e.message.usage), scope: 'request' });
    return events;
  }
  // Claude's own messages, such as a compaction summary, may hold plain text.
  if (e.type === 'user') return (Array.isArray(e.message?.content) ? e.message.content : []).filter((b: Json) => b.type === 'tool_result').map((b: Json) => toolResult(b.tool_use_id, Boolean(b.is_error), b.content, execCalls.has(b.tool_use_id)));
  if (e.type === 'rate_limit_event') {
    const q = e.rate_limit_info ?? {};
    const result: ProviderEvent[] = [{ type: 'quota', quota: quotaEvent(q.rateLimitType ?? 'unknown', q) }];
    for (const [window, data] of Object.entries(q.unifiedWindows ?? {})) result.push({ type: 'quota', quota: quotaEvent(window, data as Json) });
    return result;
  }
  if (e.type === 'result') {
    const result: ProviderEvent[] = [];
    if (e.usage) result.push({ type: 'usage', usage: parseUsage(e.usage) });
    if (e.is_error) {
      const message = Array.isArray(e.errors) ? e.errors.join('; ') : String(e.errors ?? e.result ?? e.subtype ?? 'Provider failed');
      result.push({ type: 'error', message, ...providerLimit(message, e) });
    }
    const models = Object.values(e.modelUsage ?? {}) as Json[];
    const sum = (key: string) => models.reduce((total, model) => total + tokens(model?.[key]), 0);
    result.push({ type: 'done', ...(models.length ? { totals: { input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens'), estimated: false } } : {}) });
    return result;
  }
  return [];
}
export function codexEvents(e: Json): ProviderEvent[] {
  if (e.type === 'thread.started') return [{ type: 'session', id: e.thread_id }];
  if (e.type === 'item.completed' && e.item?.type === 'agent_message') return [{ type: 'text', text: e.item.text }];
  // Its stream has no event for a compaction, only this warning after one.
  if (e.type === 'item.completed' && e.item?.type === 'error' && /multiple compactions/i.test(String(e.item.message))) return [{ type: 'compacted' }];
  if (e.type === 'item.started' && e.item?.type === 'mcp_tool_call') return [{ type: 'tool', name: e.item.tool, input: e.item.arguments, ...(typeof e.item.id === 'string' ? { call: e.item.id } : {}) }];
  if (e.type === 'item.completed' && e.item?.type === 'mcp_tool_call') return [toolResult(e.item.id, e.item.status === 'failed' || Boolean(e.item.error), e.item.error?.message ?? e.item.result?.content ?? e.item.result, isExecTool(e.item.tool))];
  if (e.type === 'turn.completed') {
    const usage: ProviderEvent[] = typeof e.usage?.input_tokens === 'number' && typeof e.usage?.output_tokens === 'number'
      ? [{ type: 'usage', usage: { ...emptyUsage(), input: Math.max(0, tokens(e.usage.input_tokens) - tokens(e.usage.cached_input_tokens)), cacheRead: tokens(e.usage.cached_input_tokens), output: tokens(e.usage.output_tokens) } }]
      : [];
    return [...usage, { type: 'done' }];
  }
  if (e.type === 'turn.failed' || e.type === 'error') {
    const message = e.error?.message ?? e.message ?? 'Codex failed';
    return [{ type: 'error', message, ...providerLimit(message, e.error ?? e) }];
  }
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
/** One line of stream-json input, which Claude and Qoder need for images. */
export function userMessage(r: RunRequest): string {
  const images = (r.images ?? []).map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } }));
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: r.prompt }, ...images] } })}\n`;
}
/** The summary a compaction puts in place of the conversation, which the stream reports as a message of Claude's own. */
export function compactSummary(e: Json): string | undefined {
  if (e.type !== 'user' || !(e.isSynthetic || e.isCompactSummary)) return undefined;
  const content = e.message?.content;
  const text = (typeof content === 'string' ? content : Array.isArray(content) ? content.map((part: Json) => part?.type === 'text' ? part.text : '').join('\n') : '').trim();
  return text && !text.startsWith('<local-command') ? text : undefined;
}
/** Older models without an effort level; the flag is left out for them. */
const noEffort = /claude-3|haiku-4|sonnet-4(?!-6)|opus-4(?!-[6-9])/;
export function claudeArgs(r: RunRequest): string[] {
  const mcp = JSON.stringify({ mcpServers: { quotient: { timeout: cliToolMs, command: process.execPath, args: [fileURLToPath(new URL('./mcp.js', import.meta.url))], env: { QUOTIENT_MCP_URL: r.mcpUrl, QUOTIENT_MCP_TOKEN: r.mcpToken, QUOTIENT_MCP_ROLE: r.role, ...(r.toolNames ? { QUOTIENT_MCP_TOOLS: r.toolNames.join(',') } : {}), ...(r.plainExec ? { QUOTIENT_MCP_PLAIN_EXEC: '1' } : {}) } } } });
  if (!r.isolatedHome) throw new Error('Native file tools require an isolated CLI session');
  const files = 'Read,Write,Edit,Glob,Grep,NotebookEdit';
  const web = 'WebFetch,WebSearch';
  const connection = Buffer.from(JSON.stringify({ url: new URL('/native-tools', r.mcpUrl).href, token: r.mcpToken, ...(r.repeatReads ? { reads: true } : {}) })).toString('base64');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const hook = (phase: string) => ({ matcher: 'Read|Write|Edit|Glob|Grep|NotebookEdit', hooks: [{ type: 'command', command: [process.execPath, fileURLToPath(new URL('./native-hook.js', import.meta.url)), connection, phase].map(quote).join(' '), timeout: cliToolMs / 1000 }] });
  // Any compaction, Claude's own too, ends what is known about earlier reads.
  const forget = { hooks: [{ ...hook('compact').hooks[0], timeout: 30 }] };
  // A compaction must change nothing: every tool is refused, while the model still sees the same ones.
  const refuse = { matcher: '', hooks: [{ type: 'command', command: "echo 'Tools are disabled while compacting' >&2; exit 2" }] };
  const hooks = r.compact ? { PreToolUse: [refuse] } : { PreToolUse: [hook('before')], PostToolUse: [hook('after')], PostToolUseFailure: [hook('after')], ...(r.repeatReads ? { PreCompact: [forget], PostCompact: [forget] } : {}) };
  return ['-p', ...(r.images?.length ? ['--input-format', 'stream-json'] : []), '--output-format', 'stream-json', '--verbose', '--model', r.model,
    '--restricted', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--tools', r.noTools ? '' : `${files},${web}`, '--disallowedTools', 'Bash,PowerShell,Agent,Task,Skill',
    '--strict-mcp-config', ...(r.noTools ? [] : ['--mcp-config', mcp]), ...(r.compact || r.noTools ? [] : ['--allowedTools', `${files},${web},mcp__quotient__*`]),
    '--setting-sources', '', '--settings', JSON.stringify({ hooks, permissions: { deny: ['Read(//sessions/**)', 'Read(//home/**)', 'Read(//data/**)', 'Read(//github/**)', 'Read(**/.credentials.json)', 'Write(**/.credentials.json)', 'Edit(**/.credentials.json)'] } }),
    // /compact is a slash command.
    ...(r.compact ? [] : ['--disable-slash-commands']), '--no-chrome', '--system-prompt-snapshot', r.freshPrompt ? 'off' : 'on', '--append-system-prompt', r.instructions,
    ...(r.effort && !noEffort.test(r.model) ? ['--effort', r.effort] : []),
    // The fork leaves the original session as it is until the summary is accepted.
    ...(r.sessionId ? ['--resume', r.sessionId, ...(r.compact ? ['--fork-session'] : [])] : [])];
}
/** Replaces Codex's own environment block. Sent with every message: older sessions still hold that block, and the date moves on. */
export function codexContext(r: Pick<RunRequest, 'cwd' | 'toolNames' | 'generateImage'>, now = new Date()): string {
  if (r.generateImage) return '';
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const access = r.toolNames && !r.toolNames.length ? ''
    : ' Files and commands are reached through Quotient’s MCP tools, such as its exec, and Quotient alone decides what they may do. A read-only sandbox or an approval policy of "never" that Codex mentions covers only Codex’s own built-in tools, never Quotient’s: do not report the workspace as read-only unless a Quotient tool refused the change.';
  return `\n\n[Quotient: The working directory is ${r.cwd}. Today is ${now.toLocaleDateString('sv-SE', { timeZone })} (${timeZone}).${access}]`;
}
export function codexArgs(r: RunRequest): string[] {
  if (!r.isolatedHome) throw new Error('Codex requires an isolated CLI session');
  if (r.sessionId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(r.sessionId)) throw new Error('Invalid Codex session ID');
  const configs = [
    'features.shell_tool=false', 'features.unified_exec=false', 'features.shell_snapshot=false',
    'features.multi_agent=false', 'features.multi_agent_v2=false', 'features.hooks=false',
    'features.apps=false', 'features.plugins=false', 'features.browser_use=false', 'features.goals=false',
    'features.code_mode=false', 'features.request_permissions_tool=false',
    // An image made in a normal session would stay in the CLI's home, where nobody finds it; generate_image collects it.
    `features.image_generation=${Boolean(r.generateImage)}`, `web_search="${r.generateImage ? 'disabled' : 'live'}"`,
    'approval_policy="never"', 'sandbox_mode="read-only"',
    // Those two cover Codex's own tools only, but Codex describes them to the model as the access of the whole session,
    // which then refuses to change files through Quotient. codexContext says what really applies.
    'include_permissions_instructions=false', 'include_environment_context=false',
    'forced_login_method="chatgpt"', 'cli_auth_credentials_store="file"', 'check_for_update_on_startup=false',
    // Codex itself caps this at 90% of the model's window.
    ...(r.autoCompactTokens ? [`model_auto_compact_token_limit=${r.autoCompactTokens}`] : []),
    ...(r.effort ? [`model_reasoning_effort="${r.effort}"`] : []),
    ...(r.generateImage ? [] : [`mcp_servers.quotient.url=${JSON.stringify(new URL('/codex-tools', r.mcpUrl).href)}`,
    'mcp_servers.quotient.bearer_token_env_var="QUOTIENT_MCP_TOKEN"',
    'mcp_servers.quotient.required=true', `mcp_servers.quotient.tool_timeout_sec=${cliToolMs / 1000}`,
    // Codex refuses tools it would ask about when approvals are off. Quotient checks and asks for its own tools.
    'mcp_servers.quotient.default_tools_approval_mode="approve"']),
  ];
  return ['exec', ...(r.sessionId ? ['resume'] : []), ...(r.imagePaths ?? []).map(path => `--image=${path}`), '--ignore-user-config', '--ignore-rules', '--strict-config', '--json', '--skip-git-repo-check', '--model', r.model, ...configs.flatMap(c => ['-c', c]), ...(r.sessionId ? [r.sessionId] : []), '-'];
}
/** A session that could not be prepared means the CLI cannot start; a refused workspace is not the CLI's fault. */
export function processFailure(error: unknown, started: boolean): { unavailable?: 'launch' | 'crash' } {
  if (error instanceof ProcessFailure) return { unavailable: error.kind };
  return started || error instanceof HttpError ? {} : { unavailable: 'launch' };
}
export class CliProvider implements Provider {
  get capabilities() { return { canOrchestrate: true, nativeFiles: this.name === 'claude', nativeSubagents: false, compact: false, image: true, audio: false, embeddedContext: false, webSearch: true, generatesImages: this.name === 'codex' }; }
  constructor(readonly name: 'claude' | 'codex', private command: string = name, private sessions?: SessionRuntime, private accounts: Config['accounts'] = [], private defaultHome?: string) {}
  async hasSession(session: SessionRef): Promise<boolean> { return await this.sessions?.hasSession?.(this.name, session) ?? true; }
  async auth(accountId?: string): Promise<{ loggedIn: boolean; detail: string; account?: string; plan?: string }> {
    const account = accountId ? this.accounts.find(a => a.id === accountId && a.provider === this.name) : undefined;
    if (accountId && !account) return { loggedIn: false, detail: 'Unknown provider account' };
    try {
      const env = providerEnv();
      const home = account?.credential_home ?? this.defaultHome;
      if (home) { env.HOME = home; env.CLAUDE_CONFIG_DIR = join(home, '.claude'); env.CODEX_HOME = join(home, '.codex'); }
      const out = await capture(this.command, this.name === 'claude' ? ['auth', 'status'] : ['-c', 'cli_auth_credentials_store="file"', 'login', 'status'], 10000, env);
      if (this.name === 'claude') {
        const status = JSON.parse(out);
        return { loggedIn: status.loggedIn === true, detail: 'Official Claude CLI login status', ...(accountId ? { account: accountId } : {}), ...(typeof status.subscriptionType === 'string' ? { plan: status.subscriptionType } : {}) };
      }
      return { loggedIn: /logged in using chatgpt/i.test(out), detail: 'Official Codex CLI ChatGPT login status', ...(accountId ? { account: accountId } : {}) };
    } catch (e) { return { loggedIn: false, detail: String(e) }; }
  }
  private threadTotals?: Promise<boolean>;
  /** Codex's `turn.completed` counts the whole thread in these versions. Unknown in others, so their counts are not placed. */
  private reportsThreadTotals(): Promise<boolean> {
    return this.threadTotals ??= capture(this.command, ['--version'], 10000, providerEnv()).then(out => {
      const minor = Number(/\b0\.(\d+)\.\d+/.exec(out)?.[1]);
      return minor >= 159 && minor <= 174;
      // A check that failed is asked again by the next run.
    }, () => { this.threadTotals = undefined; return false; });
  }
  async version(): Promise<string | undefined> {
    return await capture(this.command, ['--version'], 10000, providerEnv()).then(out => /\d+\.\d+\.\d+/.exec(out)?.[0], () => undefined);
  }
  async *run(r: RunRequest): AsyncGenerator<ProviderEvent> {
    if (!this.sessions) { yield { type: 'error', message: 'Isolated CLI session runtime unavailable; no same-user fallback', unavailable: 'launch' }; return; }
    const prompt = this.name === 'claude' ? (r.compact ? `/compact ${r.prompt}` : r.images?.length ? userMessage(r) : r.prompt) : `${r.instructionsHeld ? '' : `${r.instructions}\n\n`}${r.prompt}${codexContext(r)}`;
    let done = false;
    let boundary = false, summarised = false;
    let claudeResultFailed = false;
    let codexTurnFailed = false;
    let accounted = emptyUsage();
    const messages = new Set<string>(), execCalls = new Set<unknown>();
    let launch: SessionLaunch | undefined;
    // Asked now so the answer is ready by the time usage arrives.
    const threadTotals = this.name === 'codex' ? this.reportsThreadTotals() : undefined;
    try {
      launch = await this.sessions.prepare({ ...r, provider: this.name }, this.command, this.name === 'claude' ? claudeArgs : codexArgs);
      if (r.generateImage) await clearGeneratedImages(launch.home);
      for await (const line of lines(launch.command, launch.args, { cwd: r.cwd, env: launch.env, signal: r.signal }, prompt)) {
        let parsed: Json;
        try { parsed = JSON.parse(line); } catch { throw new Error('Provider emitted invalid JSON'); }
        const event = assistantBlock(parsed, messages);
        if (!event) continue;
        if (r.compact) {
          if (event.type === 'system' && event.subtype === 'compact_boundary') boundary = true;
          const summary = boundary && !summarised ? compactSummary(event) : undefined;
          if (summary) { summarised = true; yield { type: 'summary', text: summary }; }
        }
        for (const normalized of (this.name === 'claude' ? claudeEvents(event, execCalls) : codexEvents(event))) {
          if (normalized.type === 'usage' && this.name === 'claude') {
            const u = normalized.usage;
            const delta = event.type === 'result' ? {
              input: Math.max(0, u.input - accounted.input), output: Math.max(0, u.output - accounted.output),
              cacheRead: Math.max(0, u.cacheRead - accounted.cacheRead), cacheWrite: Math.max(0, u.cacheWrite - accounted.cacheWrite), estimated: false,
            } : u;
            accounted = { input: accounted.input + delta.input, output: accounted.output + delta.output, cacheRead: accounted.cacheRead + delta.cacheRead, cacheWrite: accounted.cacheWrite + delta.cacheWrite, estimated: false };
            yield { ...normalized, usage: delta };
          } else {
            if (this.name === 'codex' && event.type === 'turn.failed') codexTurnFailed = true;
            if (this.name === 'claude' && event.type === 'result' && normalized.type === 'error') claudeResultFailed = true;
            if (normalized.type === 'done' || codexTurnFailed) done = true;
            if (normalized.type === 'error' && r.mcpToken) normalized.message = normalized.message.replaceAll(r.mcpToken, '[redacted]');
            // An unanswered check counts as unknown: the run's events never wait for it.
            yield normalized.type === 'usage' && threadTotals && await Promise.race([threadTotals, delay(250, false)]) ? { ...normalized, scope: 'thread' } : normalized;
          }
        }
      }
      if (r.generateImage && done && !codexTurnFailed) {
        const data = await readGeneratedImage(launch.home);
        if (data) yield { type: 'image', data };
      }
      if (!done) yield { type: 'error', message: 'Provider exited without a terminal result', unavailable: 'crash' };
    } catch (e) {
      if (r.signal.aborted) throw e;
      if (codexTurnFailed || claudeResultFailed) return;
      const message = e instanceof Error ? e.message : String(e);
      yield { type: 'error', message: r.mcpToken ? message.replaceAll(r.mcpToken, '[redacted]') : message, ...providerLimit(message), ...processFailure(e, Boolean(launch)) };
    } finally {
      if (r.generateImage && launch) await clearGeneratedImages(launch.home).catch(() => undefined);
      await launch?.finish?.().catch(error => console.error(`Could not save the refreshed ${this.name} login: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
}
