import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { z } from 'zod';
import type { Config } from './config.js';
import { HttpError } from './http.js';
import type { Chat } from './store.js';
import type { Event } from './types.js';

type Wire = Record<string, unknown>;
type LoadedChat = Chat & { prompts: { id: string; original_text: string }[]; events: { event: Event }[] };
class RpcError extends Error { constructor(readonly code: number, message: string) { super(message); } }
const sessionParams = z.object({ sessionId: z.uuid() });
const setupParams = z.object({ cwd: z.string().min(1), mcpServers: z.array(z.unknown()), additionalDirectories: z.array(z.string()).optional() });
const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().finite()]).optional(), method: z.string(), params: z.unknown().optional() });

export class AcpBridge {
  private initialized = false;
  private sessions = new Map<string, Chat>();
  private turns = new Map<string, AbortController>();
  private pending = new Set<Promise<void>>();
  constructor(private config: Config, private url: string, private token: string, private send: (message: Wire) => void) {}
  private update(sessionId: string, update: Wire): void { this.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
  private async request<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.url.replace(/\/$/, '')}${path}`, {
      method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal: signal ?? AbortSignal.timeout(15000),
    });
    let text = '';
    if (response.body) for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk; if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('API response exceeded 2 MiB');
    }
    if (!response.ok) throw new HttpError(response.status, text);
    return JSON.parse(text) as T;
  }
  private session(id: string): Chat { const chat = this.sessions.get(id); if (!chat) throw new RpcError(-32602, 'Session is not loaded'); return chat; }
  private modelState(model: string): Wire {
    const availableModels = this.config.models.filter(m => m.provider === 'claude').map(m => ({ modelId: m.id, name: m.id, description: 'Official Claude subscription through Quotient' }));
    return { models: { currentModelId: model, availableModels }, configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: availableModels.map(m => ({ value: m.modelId, name: m.name })) }] };
  }
  private async setup(params: unknown): Promise<z.infer<typeof setupParams>> {
    const data = setupParams.parse(params);
    if (data.additionalDirectories?.length) throw new RpcError(-32602, 'Additional workspace directories are not supported');
    return data;
  }
  async dispatch(raw: unknown): Promise<void> {
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) { this.send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } }); return; }
    const message = parsed.data;
    try {
      const result = await this.handle(message.method, message.params);
      if (message.id !== undefined) this.send({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      if (message.id !== undefined) this.send({ jsonrpc: '2.0', id: message.id, error: {
        code: error instanceof RpcError ? error.code : error instanceof z.ZodError ? -32602 : -32000,
        message: error instanceof z.ZodError ? 'Invalid method parameters' : error instanceof Error ? error.message : String(error),
      } });
    }
  }
  private async handle(method: string, params: unknown): Promise<Wire> {
    if (method === 'initialize') {
      const data = z.object({ protocolVersion: z.number().int().positive() }).parse(params);
      if (data.protocolVersion < 1) throw new RpcError(-32602, 'ACP v1 is required');
      this.initialized = true;
      return { protocolVersion: 1, agentInfo: { name: 'quotient', title: 'Quotient', version: '0.0.1' }, authMethods: [], agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false }, mcpCapabilities: { http: false, sse: false } } };
    }
    if (!this.initialized) throw new RpcError(-32600, 'Initialize before opening sessions');
    if (method === 'session/new') {
      const data = await this.setup(params);
      const chat = await this.request<Chat>('/chats', 'POST', { workspace: data.cwd, model: this.config.orchestrator.model });
      this.sessions.set(chat.id, chat);
      return { sessionId: chat.id, ...this.modelState(chat.model) };
    }
    if (method === 'session/load') {
      const { sessionId } = sessionParams.parse(params); const data = await this.setup(params);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Session already has an active turn');
      const chat = await this.request<LoadedChat>(`/chats/${sessionId}`);
      if (await realpath(data.cwd) !== chat.workspace) throw new RpcError(-32602, 'Session workspace does not match');
      this.sessions.set(chat.id, chat);
      let index = 0;
      for (const { event } of chat.events) {
        if (event.type === 'start') {
          const prompt = chat.prompts[index++];
          if (prompt) this.update(chat.id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt.original_text } });
        }
        if (event.type === 'text' && event.role === 'orchestrator') this.update(chat.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: event.text } });
      }
      return this.modelState(chat.model);
    }
    if (method === 'session/set_model' || method === 'session/set_config_option') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Cannot change model during a turn');
      let model: string;
      if (method === 'session/set_model') model = z.object({ modelId: z.string() }).parse(params).modelId;
      else {
        const data = z.object({ configId: z.literal('model'), value: z.string() }).parse(params); model = data.value;
      }
      if (!this.config.models.some(m => m.id === model && m.provider === 'claude')) throw new RpcError(-32602, 'Unsupported model');
      const chat = await this.request<Chat>(`/chats/${sessionId}`, 'PATCH', { model }); this.sessions.set(sessionId, chat);
      this.update(sessionId, { sessionUpdate: 'config_option_update', configOptions: this.modelState(model).configOptions });
      return method === 'session/set_model' ? {} : { configOptions: this.modelState(model).configOptions };
    }
    if (method === 'session/cancel') { const { sessionId } = sessionParams.parse(params); this.session(sessionId); this.turns.get(sessionId)?.abort(); return {}; }
    if (method === 'session/prompt') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      const data = z.object({ prompt: z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1) }).parse(params);
      const text = data.prompt.map(p => p.text).join('\n');
      if (!text.trim() || text.length > 65536) throw new RpcError(-32602, 'Prompt must contain 1–65536 characters of text; attachments are not supported');
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'One active prompt per session');
      const controller = new AbortController(); this.turns.set(sessionId, controller);
      try { return await this.prompt(sessionId, text, controller.signal); }
      finally { this.turns.delete(sessionId); }
    }
    throw new RpcError(-32601, `Method not supported: ${method}`);
  }
  private async prompt(id: string, prompt: string, signal: AbortSignal): Promise<Wire> {
    const workers = new Map<string, string>(), tools = new Map<string, string[]>();
    const toolUpdate = (toolCallId: string, status: string, text?: string) => this.update(id, { sessionUpdate: 'tool_call_update', toolCallId, status, ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}) });
    const settle = (status: string) => { for (const worker of workers.keys()) toolUpdate(worker, status); for (const calls of tools.values()) for (const call of calls) toolUpdate(call, status); workers.clear(); tools.clear(); };
    try {
      const response = await fetch(`${this.url.replace(/\/$/, '')}/chats/${id}/turns`, {
        method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.budget.timeout_ms + 30000)]),
      });
      if (!response.ok) {
        let detail = '';
        if (response.body) for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          detail = (detail + chunk).slice(0, 8192); if (detail.length === 8192) break;
        }
        throw new Error(`Quotient API ${response.status}: ${detail}`);
      }
      if (!response.body) throw new Error('Missing Quotient event stream');
      let buffer = '', bytes = 0, terminal: string | undefined, diagnostic = '';
      const event = (e: Event) => {
        if (e.type === 'text' && e.role === 'orchestrator') this.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: e.text } });
        if (e.type === 'quota_note') this.update(id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: e.text } });
        if (e.type === 'worker_started') { const worker = String(e.id); workers.set(worker, ''); this.update(id, { sessionUpdate: 'tool_call', toolCallId: worker, title: `Worker: ${e.model}`, kind: 'other', status: 'in_progress' }); }
        if (e.type === 'text' && e.role === 'worker' && typeof e.workerId === 'string' && workers.has(e.workerId)) {
          const text = (workers.get(e.workerId)! + e.text).slice(-32000); workers.set(e.workerId, text); toolUpdate(e.workerId, 'in_progress', text);
        }
        if (e.type === 'progress' && typeof e.workerId === 'string') toolUpdate(e.workerId, 'in_progress', `${e.step}\n${e.done}\nNext: ${e.next}`);
        if (e.type === 'worker_done') { toolUpdate(String(e.id), e.status === 'ok' ? 'completed' : 'failed', String(e.summary ?? e.error ?? e.status)); workers.delete(String(e.id)); }
        const scope = String(e.workerId ?? e.conversationId ?? 'orchestrator');
        if (e.type === 'tool') {
          const tool = randomUUID(); const calls = tools.get(scope) ?? []; calls.push(tool); tools.set(scope, calls);
          this.update(id, { sessionUpdate: 'tool_call', toolCallId: tool, title: `${e.role ?? 'orchestrator'}: ${e.name}`, kind: 'other', status: 'in_progress', rawInput: e.input });
        }
        if (e.type === 'tool_result') { const tool = tools.get(scope)?.shift(); if (tool) toolUpdate(tool, e.error ? 'failed' : 'completed'); }
        if (e.type === 'error' && e.role !== 'worker') diagnostic = String(e.message);
        if (e.type === 'done' && !e.role) terminal = String(e.status);
      };
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        bytes += Buffer.byteLength(chunk); if (bytes > 16 * 1024 * 1024) throw new Error('Turn stream exceeded 16 MiB');
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (line.length > 1024 * 1024) throw new Error('Event exceeded 1 MiB'); if (line.trim()) event(JSON.parse(line)); }
        if (buffer.length > 1024 * 1024) throw new Error('Event exceeded 1 MiB');
      }
      if (buffer.trim()) event(JSON.parse(buffer));
      if (!terminal) throw new Error('Quotient ended without top-level prompt completion');
      settle(terminal === 'ok' ? 'completed' : 'failed');
      if (terminal === 'cancelled') return { stopReason: 'cancelled' };
      if (terminal !== 'ok') throw new Error(diagnostic || `Quotient turn: ${terminal}`);
      return { stopReason: 'end_turn' };
    } catch (error) {
      settle('failed');
      if (signal.aborted) {
        await this.request(`/chats/${id}/stop`, 'POST', {}).catch(error => { if (!(error instanceof HttpError && error.status === 404)) throw error; });
        return { stopReason: 'cancelled' };
      }
      throw error;
    }
  }
  async run(input: NodeJS.ReadableStream): Promise<void> {
    input.setEncoding('utf8'); let buffer = '';
    try {
      for await (const chunk of input) {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
          if (line.length > 1024 * 1024) throw new Error('ACP input exceeded 1 MiB');
          if (!line.trim()) continue;
          let raw: unknown;
          try { raw = JSON.parse(line); } catch { this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); continue; }
          if (this.pending.size >= 64) throw new Error('Too many concurrent ACP requests');
          const task = this.dispatch(raw); this.pending.add(task);
          void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
        }
        if (buffer.length > 1024 * 1024) throw new Error('ACP input exceeded 1 MiB');
      }
      if (buffer.trim()) throw new Error('Unterminated ACP input');
    } finally { await this.close(); }
  }
  async close(): Promise<void> { for (const controller of this.turns.values()) controller.abort(); await Promise.all(this.pending); }
}
