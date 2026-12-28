import { z } from 'zod';
import { lines } from './process.js';
import { kimiSessionConfig, savedLogin } from './node-provider-sessions.js';
import { providerLimit } from './provider-limits.js';
import { isExecTool, toolResult, processFailure } from './providers.js';
import type { SessionLaunch, SessionRuntime } from './sessions.js';
import type { Provider, ProviderEvent, RunRequest, SessionRef } from './types.js';

const sessionIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const rpcMessage = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.number(), z.string(), z.null()]).optional(),
  method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});
const permission = z.object({
  toolCall: z.object({ title: z.string() }),
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});
const sessionUpdate = z.object({ sessionId: z.string(), update: z.object({
  sessionUpdate: z.string(), title: z.string().optional(), status: z.string().optional(), rawInput: z.unknown().optional(),
  // A message chunk carries one block; a tool call carries a list.
  toolCallId: z.string().optional(), rawOutput: z.unknown().optional(), content: z.unknown().optional(),
}) });
/** Kimi lists the thinking levels of the chosen model; one it does not list is refused. */
const thinkingOptions = z.object({ configOptions: z.array(z.object({ id: z.string(), options: z.array(z.unknown()).optional() })) });
const offersThinking = (result: unknown, effort: string): boolean => Boolean(thinkingOptions.safeParse(result).data?.configOptions
  .some(option => option.id === 'thinking' && option.options?.some(value => (value as { value?: unknown } | null)?.value === effort)));
const textBlock = z.object({ type: z.literal('text'), text: z.string() });
const toolContent = z.object({ content: textBlock });

export class KimiProvider implements Provider {
  readonly capabilities = { canOrchestrate: true, nativeFiles: false, nativeSubagents: false, compact: false, image: true, audio: false, embeddedContext: false, webSearch: true };
  constructor(private entry: string, private sessions: SessionRuntime | undefined, private home: (account?: string) => string,
    private quotaReset?: (launch: SessionLaunch, signal: AbortSignal) => Promise<number | undefined>) {}
  async auth(account?: string) { return await savedLogin(this.home, account, async home => (await kimiSessionConfig(home)).credential, 'Kimi'); }
  async hasSession(session: SessionRef): Promise<boolean> { return await this.sessions?.hasSession?.('kimi', session) ?? true; }

  async *run(r: RunRequest): AsyncGenerator<ProviderEvent> {
    if (!this.sessions) { yield { type: 'error', message: 'Isolated Kimi session runtime unavailable', unavailable: 'launch' }; return; }
    let send!: (line: string) => void;
    const request = (id: number, method: string, params: unknown) => send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const respond = (id: number | string | null, result: unknown) => send(JSON.stringify({ jsonrpc: '2.0', id, result }));
    let started = false;
    try {
      let id = r.sessionId === undefined ? undefined : sessionIdSchema.parse(r.sessionId);
      const launch = await this.sessions.prepare({ ...r, provider: 'kimi' }, this.entry, () => ['acp']);
      started = true;
      const mcpServers = [{ name: 'quotient', type: 'http', url: new URL('/kimi-tools', r.mcpUrl).href,
        headers: [{ name: 'Authorization', value: `Bearer ${r.mcpToken}` }] }];
      let phase = 1, acceptsImages = false;
      const execCalls = new Set<string>();
      let limited: Extract<ProviderEvent, { type: 'error' }> | undefined;
      for await (const line of lines(launch.command, launch.args, { cwd: launch.cwd ?? launch.home, env: launch.env, signal: r.signal }, write => {
        send = write;
        request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'quotient', version: '0.0.1' } });
      })) {
        const message = rpcMessage.parse(JSON.parse(line));
        if (message.method && message.id !== undefined) {
          if (message.method === 'session/request_permission') {
            const parsed = permission.safeParse(message.params);
            const allow = parsed.success && parsed.data.toolCall.title.startsWith('mcp__quotient__')
              ? parsed.data.options.find(option => option.kind === 'allow_once') : undefined;
            respond(message.id, { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } });
          } else send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Native client operation unavailable' } }));
          continue;
        }
        if (message.method === 'session/update' && phase === 5) {
          const parsed = sessionUpdate.safeParse(message.params);
          if (!parsed.success || parsed.data.sessionId !== id) continue;
          const update = parsed.data.update;
          const chunk = textBlock.safeParse(update.content);
          if (update.sessionUpdate === 'agent_message_chunk' && chunk.success && chunk.data.text) yield { type: 'text', text: chunk.data.text };
          if (update.sessionUpdate === 'tool_call' && update.title) {
            if (update.toolCallId && isExecTool(update.title)) execCalls.add(update.toolCallId);
            yield { type: 'tool', name: update.title, input: update.rawInput, ...(update.toolCallId ? { call: update.toolCallId } : {}) };
          }
          if (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) {
            const exec = execCalls.has(update.toolCallId ?? '');
            const content = (Array.isArray(update.content) ? update.content : []).flatMap(block => { const item = toolContent.safeParse(block); return item.success ? [item.data.content] : []; });
            const result = toolResult(update.toolCallId, update.status === 'failed', content.length ? content : update.rawOutput, exec);
            // Only a command's output is passed on.
            yield { type: 'tool_result', error: update.status === 'failed', ...(update.toolCallId ? { call: update.toolCallId } : {}), ...(result.type === 'tool_result' && result.exec ? { exec: result.exec } : {}) };
          }
          continue;
        }
        if (message.id !== phase || message.method) continue;
        if (message.error) {
          const detail = r.mcpToken ? message.error.message.replaceAll(r.mcpToken, '[redacted]') : message.error.message;
          const failure = { type: 'error', message: detail, ...providerLimit(detail, message.error.data), ...(phase < 5 ? { unavailable: 'launch' as const } : {}) } as const;
          if (phase === 5 && failure.rateLimited && failure.resetAt === undefined && this.quotaReset) {
            limited = failure;
            break;
          }
          yield failure;
          return;
        }
        phase++;
        if (message.id === 1) {
          if (z.object({ protocolVersion: z.literal(1) }).safeParse(message.result).success === false) throw new Error('Unsupported Kimi ACP protocol');
          acceptsImages = z.object({ agentCapabilities: z.object({ promptCapabilities: z.object({ image: z.literal(true) }) }) }).safeParse(message.result).success;
          request(2, id ? 'session/resume' : 'session/new', { cwd: launch.cwd ?? launch.home, mcpServers, ...(id ? { sessionId: id } : {}) });
        } else if (message.id === 2) {
          id ??= z.object({ sessionId: sessionIdSchema }).parse(message.result).sessionId;
          yield { type: 'session', id };
          request(3, 'session/set_config_option', { sessionId: id, configId: 'model', value: launch.model ?? r.model });
        } else if (message.id === 3) {
          // Nothing waits for this answer: the level was just listed as offered.
          if (r.effort && offersThinking(message.result, r.effort)) request(100, 'session/set_config_option', { sessionId: id, configId: 'thinking', value: r.effort });
          request(4, 'session/set_mode', { sessionId: id, modeId: 'default' });
        } else if (message.id === 4) {
          const images = acceptsImages ? r.images ?? [] : [];
          const text = `${r.instructionsHeld ? '' : `${r.instructions}\n\n`}${r.prompt}${r.images?.length && !acceptsImages ? '\n\n[Quotient: this Kimi version does not accept images, so none were delivered. Say so instead of guessing their content.]' : ''}`;
          request(5, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text }, ...images.map(image => ({ type: 'image', ...image }))] });
        } else if (message.id === 5) {
          const { stopReason } = z.object({ stopReason: z.string() }).parse(message.result);
          if (stopReason !== 'end_turn') yield { type: 'error', message: `Kimi stopped with ${stopReason}` };
          yield { type: 'done' };
          return;
        }
      }
      if (limited && this.quotaReset) {
        const resetAt = await this.quotaReset({ ...launch, args: launch.args.slice(0, -1) }, r.signal).catch(() => undefined);
        r.signal.throwIfAborted();
        yield resetAt === undefined ? limited : { ...limited, resetAt };
        return;
      }
      yield { type: 'error', message: 'Kimi exited without a terminal result', unavailable: 'crash' };
    } catch (error) {
      if (r.signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      yield { type: 'error', message: r.mcpToken ? message.replaceAll(r.mcpToken, '[redacted]') : message, ...providerLimit(message), ...processFailure(error, started) };
    }
  }
}
