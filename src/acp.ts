import { planEntries, type Task } from './task-list.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { attachedFileMaxBytes } from './attached-files.js';
import type { Config } from './config.js';
import { HttpError } from './http.js';
import type { Chat } from './store.js';
import { emptyUsage, type ExecOutput, imageLimits, imageTypes, loginRejected, totalUsage, orchestratorModes, orchestratorSelection, type Event, type OrchestratorSummary, type PromptImage, type Usage } from './types.js';
import { formatOrchestratorSummary } from './orchestrator-summary.js';
import type { orchestratorRunActivity } from './orchestrator-run.js';
import { workerCard, type WorkerResume } from './orchestrator/worker-records.js';
import { approvalView, ownToolName, toolKind, toolTitle, workerStats, workerTitle, changesTitle } from './worker-view.js';
import type { ChangesView } from './changes.js';

// T3 sends up to 80 MiB of images as base64 on one line; promptParts() keeps what fits imageLimits.
const maxInputLine = 112 * 1024 * 1024;
type Wire = Record<string, unknown>;
type RunActivity = ReturnType<typeof orchestratorRunActivity>;
/** The core did not take the request, or gave no answer to it. */
class CoreUnavailable extends Error {}
/** A long chat holds many megabytes of text, and one that is refused here can never be resumed. */
const loadedChatMaxBytes = 256 * 1024 * 1024;
type LoadedChat = Chat & { prompts: { id: string; original_text: string }[]; events: { event: Event }[]; runs?: RunActivity[] };
class RpcError extends Error { constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); } }
const sessionParams = z.object({ sessionId: z.uuid() });
const setupParams = z.object({ cwd: z.string().min(1), mcpServers: z.array(z.unknown()), additionalDirectories: z.array(z.string()).optional() });
const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().finite()]).optional(), method: z.string(), params: z.unknown().optional() });
const catalogSchema = z.object({ defaultModel: z.string(), models: z.array(z.object({
  id: z.string(), name: z.string().optional(), provider: z.string(), account: z.string().optional(), can_orchestrate: z.boolean(),
  orchestrator_modes: z.array(z.enum(orchestratorModes)).optional(),
})).max(257), settings: z.object({
  default_mode: z.enum(['supervised', 'auto-edits', 'full-access']),
  approval_timeout_ms: z.number().int().positive(), turn_timeout_ms: z.number().int().positive(),
}).optional(), features: z.object({ handoff_excerpt: z.boolean().optional() }).optional() });
export const acpScope = z.enum(['orchestrator', 'claude', 'codex', 'qoder', 'kimi']);

const promptBlocks = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }), z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
  z.object({ type: z.literal('resource_link'), uri: z.string(), name: z.string() }),
])).min(1);
type AttachedFile = { path: string; name: string };
/** A worker as T3 shows it: a card in the chat, and its text and tools in a session of their own named by `card`. */
type WorkerView = { sequence: number; action: string; instruction?: string | undefined; report?: string | undefined; card: string; first: string; title: string; model: string; prompt: string; resume?: WorkerResume | undefined; tokens: number; steps: number; current: string; text: string; message: number; round: number; done: boolean; sentAt: number; timer?: NodeJS.Timeout | undefined };
const workerCardMs = 1500;
/** A progress report as its chat row shows it; the row of the tool call in the worker's own thread has the full text. */
function progressText(e: Event): string {
  const part = (value: unknown) => { const text = String(value ?? '').trim(); return text.length > 600 ? `${text.slice(0, 600).trimEnd()}…` : text; };
  const next = part(e.next);
  return [part(e.step), part(e.done), next && `Next: ${next}`].filter(Boolean).join('\n');
}
/** A prompt's text, its attached files and the images that fit the limits; `omitted` counts the other images. */
function promptParts(blocks: z.infer<typeof promptBlocks>): { text: string; images: PromptImage[]; omitted: number; files: AttachedFile[] } {
  const text = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  if (!text.trim() || text.length > 65536) throw new RpcError(-32602, 'Prompt must contain 1–65536 characters of text');
  const attached = blocks.flatMap(block => block.type === 'image' ? [block] : []), images: PromptImage[] = [];
  let size = 0;
  for (const { data, mimeType } of attached) {
    const type = imageTypes.find(value => value === mimeType);
    if (!type || !data || data.length > imageLimits.each || size + data.length > imageLimits.total || images.length === imageLimits.count) continue;
    size += data.length; images.push({ mimeType: type, data });
  }
  const files = blocks.flatMap(block => {
    if (block.type !== 'resource_link') return [];
    try { return [{ path: fileURLToPath(block.uri), name: block.name }]; }
    catch { throw new RpcError(-32602, 'Attached files must be local file links'); }
  });
  return { text, images, omitted: attached.length - images.length, files };
}

export class AcpBridge {
  private initialized = false;
  /** The client can show each worker in its own conversation. */
  private workerSessions = false;
  private notices = false;
  private catalog?: z.infer<typeof catalogSchema>;
  private sessions = new Map<string, Chat>();
  private turns = new Map<string, AbortController>();
  private pending = new Set<Promise<void>>();
  private responses = new Map<string, (response: unknown) => void>();
  private permissionIds = new Map<string, string>();
  private async permission(sessionId: string, event: Event, signal: AbortSignal): Promise<void> {
    const id = `quotient-approval-${randomUUID()}`;
    const response = await new Promise<unknown>(resolve => {
      const finish = (value: unknown) => { if (!this.responses.delete(id)) return; this.permissionIds.delete(String(event.id)); clearTimeout(timer); signal.removeEventListener('abort', abort); resolve(value); };
      const abort = () => finish(undefined);
      // The core decides how long a budget request waits, and reports when it is settled.
      const timer = event.kind === 'budget' ? undefined : setTimeout(abort, this.catalog?.settings?.approval_timeout_ms ?? this.config.permissions.approval_timeout_ms);
      this.responses.set(id, finish); this.permissionIds.set(String(event.id), id); signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      const view = approvalView(event.kind, event.detail);
      const owner = event.workerName ? `Worker · ${event.workerName} · ` : '';
      this.send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
        sessionId, toolCall: { toolCallId: String(event.id), title: owner + view.title, kind: view.kind, status: 'pending', rawInput: { command: owner + view.text }, content: [{ type: 'content', content: { type: 'text', text: view.content } }] },
        options: [{ optionId: 'approve', name: 'Approve once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      } });
    });
    const result = z.object({ outcome: z.object({ outcome: z.literal('selected'), optionId: z.enum(['approve', 'deny']) }) }).safeParse(response);
    if (!signal.aborted) await this.request(`/chats/${sessionId}/approvals/${event.id}`, 'POST', { allowed: result.success && result.data.outcome.optionId === 'approve' }).catch(error => { if (!(error instanceof HttpError && error.status === 404)) throw error; });
  }
  constructor(private config: Config, private url: string, private token: string, private send: (message: Wire) => void, private scope?: z.infer<typeof acpScope>) {}
  private update(sessionId: string, update: Wire): void { this.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
  /** Quotient's own note in the chat. A client without session notices gets a quoted line of its own instead. */
  private showNotice(sessionId: string, text: string): void {
    this.update(sessionId, this.notices ? { sessionUpdate: 'notice', severity: 'warning', title: text }
      : { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n\n> **Quotient:** ${text}\n\n` } });
  }
  private showOrchestratorSummary(sessionId: string, event: Event): void {
    if (typeof event.promptId !== 'string' || !event.summary) return;
    const text = formatOrchestratorSummary(event.summary as OrchestratorSummary);
    this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: `quotient-summary:${event.promptId}`,
      title: 'Orchestrator summary', kind: 'other', status: 'completed', rawOutput: text,
      content: [{ type: 'content', content: { type: 'text', text } }],
    });
  }
  private showOrchestratorRun(sessionId: string, run: RunActivity, initial: boolean): void {
    const { text } = run;
    this.update(sessionId, {
      sessionUpdate: initial ? 'tool_call' : 'tool_call_update', toolCallId: `quotient-run:${run.id}`,
      ...(initial ? { title: 'Orchestrator run', kind: 'other' } : {}),
      status: run.status === 'running' ? 'in_progress' : run.status === 'ok' ? 'completed' : 'failed',
      rawOutput: text, content: [{ type: 'content', content: { type: 'text', text } }],
    });
  }
  /** T3 names each file by a path only this client can open. Copies them into the workspace and names those paths instead. */
  private async deliverFiles(id: string, text: string, files: AttachedFile[], signal?: AbortSignal): Promise<string> {
    // Longest first: the text extracted from a document is stored under the document's own path plus a suffix.
    for (const { path, name } of [...files].sort((a, b) => b.path.length - a.path.length)) {
      try {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let data: Buffer;
        try {
          const stat = await file.stat();
          if (!stat.isFile()) throw new Error('it is not a regular file');
          if (stat.size > attachedFileMaxBytes) throw new Error(`it is larger than ${attachedFileMaxBytes / 1024 / 1024} MiB`);
          data = await file.readFile();
        } finally { await file.close(); }
        const limit = AbortSignal.timeout(120_000);
        const response = await fetch(`${this.url.replace(/\/$/, '')}/chats/${id}/files?${new URLSearchParams({ name })}`, {
          method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(data), signal: signal ? AbortSignal.any([signal, limit]) : limit, redirect: 'error',
        });
        const saved = await response.json() as { path?: string; error?: string };
        if (!response.ok || !saved.path) throw new Error(saved.error ?? `the core answered ${response.status}`);
        text = text.includes(path) ? text.replaceAll(path, () => saved.path!) : `${text}\n\n[Attached file "${name}" is saved at: ${saved.path}]`;
      } catch (error) {
        signal?.throwIfAborted();
        text += `\n\n[Quotient: the attached file "${name}" was not delivered: ${error instanceof Error ? error.message : String(error)}. Its saved path cannot be opened with your tools. Tell the user; do not guess its content.]`;
      }
    }
    return text;
  }
  private async request<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal, maxBytes = 2 * 1024 * 1024): Promise<T> {
    const response = await fetch(`${this.url.replace(/\/$/, '')}${path}`, {
      method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal: signal ?? AbortSignal.timeout(15000), redirect: 'error',
    }).catch((error: unknown) => {
      if ((error as Error).name === 'AbortError') throw error;
      throw new CoreUnavailable((error as Error).name === 'TimeoutError' ? `The Quotient core at ${this.url} did not answer in time`
        : `Cannot reach the Quotient core at ${this.url}; check that it is running`, { cause: error });
    });
    let text = '', bytes = 0;
    if (response.body) for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk; bytes += Buffer.byteLength(chunk); if (bytes > maxBytes) throw new Error('API response exceeded its size limit');
    }
    if (!response.ok) {
      let detail = text;
      try { const body = JSON.parse(text) as { error?: unknown }; if (typeof body.error === 'string') detail = body.error; } catch { /* plain text body */ }
      throw new HttpError(response.status, detail);
    }
    return JSON.parse(text) as T;
  }
  private session(id: string): Chat { const chat = this.sessions.get(id); if (!chat) throw new RpcError(-32602, 'Session is not loaded'); return chat; }
  // A core that has just started, or that resumes several chats at once, can take some seconds.
  private async refreshCatalog(): Promise<void> { this.catalog = catalogSchema.parse(await this.request('/models', 'GET', undefined, AbortSignal.timeout(15_000), 512 * 1024)); }
  /** T3 gives a session up for a new one when loading it fails, so a core that is only restarting gets some time. For reads only. */
  private async patiently<T>(read: () => Promise<T>): Promise<T> {
    for (const until = Date.now() + 20_000; ;) {
      try { return await read(); }
      catch (error) { if (!(error instanceof CoreUnavailable) || Date.now() >= until) throw error; }
      await delay(500);
    }
  }
  private availableModels() {
    return this.catalog!.models.filter(model => model.can_orchestrate &&
      (!this.scope || (this.scope === 'orchestrator' ? model.id === orchestratorSelection : model.provider === this.scope)));
  }
  private modelState(chat: Chat): Wire {
    const model = chat.model, mode = chat.runtime_mode ?? this.catalog?.settings?.default_mode ?? this.config.permissions.default_mode;
    const availableModels = this.availableModels().map(m => ({
      modelId: m.id, name: m.name ?? (m.account ? `${m.id} (${m.account})` : m.id),
      description: m.orchestrator_modes ? 'Let Quotient choose models for the task' : `Official ${m.provider} subscription${m.account ? ` (${m.account})` : ''} through Quotient`,
    }));
    const strategies = this.catalog!.models.find(m => m.id === model)?.orchestrator_modes;
    const availableModes = [{ id: 'supervised', name: 'Supervised', description: 'Ask before sandbox commands, file changes and GitHub changes' }, { id: 'auto-edits', name: 'Auto-edits', description: 'Allow workspace edits; ask before sandbox commands and GitHub changes' }, { id: 'full-access', name: 'Full access', description: 'Allow operations inside the restricted workspace and sandbox, and GitHub changes' }];
    return { models: { currentModelId: model, availableModels }, modes: { currentModeId: mode, availableModes }, configOptions: [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: availableModels.map(m => ({ value: m.modelId, name: m.name })) },
      { id: 'runtime-mode', name: 'Permissions', category: 'mode', type: 'select', currentValue: mode, options: availableModes.map(m => ({ value: m.id, name: m.name })) },
      ...(strategies ? [{ id: 'orchestrator-mode', name: 'Orchestration', type: 'select',
        currentValue: strategies.includes(chat.orchestrator_mode) ? chat.orchestrator_mode : 'efficient',
        options: strategies.map(value => ({ value, name: value === 'fast' ? 'Fast' : 'Efficient' })),
      }] : []),
    ] };
  }
  private async setup(params: unknown): Promise<z.infer<typeof setupParams>> {
    const data = setupParams.parse(params);
    if (data.additionalDirectories?.length) throw new RpcError(-32602, 'Additional workspace directories are not supported');
    return data;
  }
  async dispatch(raw: unknown): Promise<void> {
    const response = z.object({ jsonrpc: z.literal('2.0'), id: z.string(), result: z.unknown().optional(), error: z.unknown().optional() }).strict().safeParse(raw);
    if (response.success) { this.responses.get(response.data.id)?.(response.data.result); return; }
    const parsed = envelope.safeParse(raw);
    if (!parsed.success) { this.send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } }); return; }
    const message = parsed.data;
    try {
      const result = await this.handle(message.method, message.params);
      if (message.id !== undefined) this.send({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      if (message.id !== undefined) this.send({ jsonrpc: '2.0', id: message.id, error: {
        // -32000 is ACP's auth_required, kept for refused logins; clients hide its message behind "sign in".
        code: error instanceof RpcError ? error.code : error instanceof z.ZodError ? -32602 : -32603,
        message: error instanceof z.ZodError ? 'Invalid method parameters' : error instanceof Error ? error.message : String(error),
        ...(error instanceof RpcError && error.data !== undefined ? { data: error.data } : {}),
      } });
    }
  }
  private async handle(method: string, params: unknown): Promise<Wire> {
    if (method === 'initialize') {
      const data = z.object({ protocolVersion: z.number().int().positive(),
        clientCapabilities: z.object({ _meta: z.record(z.string(), z.unknown()).nullish(),
          session: z.object({ notices: z.object({}).nullish() }).nullish() }).nullish() }).parse(params);
      if (data.protocolVersion < 1) throw new RpcError(-32602, 'ACP v1 is required');
      await this.refreshCatalog();
      this.initialized = true;
      this.workerSessions = data.clientCapabilities?._meta?.['quotient/workerSessions'] === true;
      this.notices = Boolean(data.clientCapabilities?.session?.notices);
      return { protocolVersion: 1, agentInfo: { name: 'quotient', title: 'Quotient', version: '0.0.1' }, authMethods: [], agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: false }, mcpCapabilities: { http: false, sse: false } } };
    }
    if (!this.initialized) throw new RpcError(-32600, 'Initialize before opening sessions');
    if (method === 'session/new') {
      const data = await this.setup(params);
      await this.refreshCatalog();
      const model = this.scope ? this.availableModels()[0]?.id : this.catalog!.defaultModel;
      if (!model) throw new RpcError(-32602, 'No model is configured for this provider');
      const chat = await this.request<Chat>('/chats', 'POST', { workspace: await realpath(data.cwd).catch(() => data.cwd), model });
      this.sessions.set(chat.id, chat);
      return { sessionId: chat.id, ...this.modelState(chat) };
    }
    if (method === 'session/load') {
      const { sessionId } = sessionParams.parse(params); const data = await this.setup(params);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Session already has an active turn');
      await this.patiently(() => this.refreshCatalog());
      const chat = await this.patiently(() => this.request<LoadedChat>(`/chats/${sessionId}`, 'GET', undefined, AbortSignal.timeout(60_000), loadedChatMaxBytes));
      if (this.scope && this.scope !== 'orchestrator' && !this.availableModels().some(model => model.id === chat.model)) {
        throw new RpcError(-32602, 'Session belongs to a different provider or its model is unavailable');
      }
      if (await realpath(data.cwd) !== chat.workspace) throw new RpcError(-32602, 'Session workspace does not match');
      this.sessions.set(chat.id, chat);
      const runs = new Map((chat.runs ?? []).map(run => [run.id, run]));
      const prompts = new Map(chat.prompts.map(prompt => [prompt.id, prompt]));
      for (const { event } of chat.events) {
        if (event.type === 'start') {
          const prompt = prompts.get(String(event.promptId));
          if (prompt) this.update(chat.id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt.original_text } });
          const run = runs.get(String(event.promptId));
          if (run) { this.showOrchestratorRun(chat.id, run, true); runs.delete(run.id); }
        }
        if (event.type === 'text' && event.role === 'orchestrator') this.update(chat.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: event.text } });
        if (event.type === 'orchestrator_summary') this.showOrchestratorSummary(chat.id, event);
        if (event.type === 'cache_notice' || event.type === 'bug_report') this.showNotice(chat.id, String(event.text));
      }
      for (const run of runs.values()) this.showOrchestratorRun(chat.id, run, true);
      return this.modelState(chat);
    }
    if (method === 'session/set_mode' || (method === 'session/set_config_option' && z.object({ configId: z.literal('runtime-mode') }).safeParse(params).success)) {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Cannot change permissions during a turn');
      const mode = method === 'session/set_mode' ? z.object({ modeId: z.enum(['supervised', 'auto-edits', 'full-access']) }).parse(params).modeId : z.object({ value: z.enum(['supervised', 'auto-edits', 'full-access']) }).parse(params).value;
      const chat = await this.request<Chat>(`/chats/${sessionId}`, 'PATCH', { runtime_mode: mode }); this.sessions.set(sessionId, chat);
      this.update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: mode });
      const configOptions = this.modelState(chat).configOptions;
      this.update(sessionId, { sessionUpdate: 'config_option_update', configOptions });
      return method === 'session/set_mode' ? {} : { configOptions };
    }
    if (method === 'session/set_config_option' && z.object({ configId: z.literal('orchestrator-mode') }).safeParse(params).success) {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Cannot change orchestration during a turn');
      const mode = z.object({ value: z.enum(orchestratorModes) }).parse(params).value;
      await this.refreshCatalog();
      const selected = this.catalog!.models.find(m => m.id === this.session(sessionId).model);
      if (!selected?.orchestrator_modes?.includes(mode)) throw new RpcError(-32602, 'Unavailable orchestration mode');
      const chat = await this.request<Chat>(`/chats/${sessionId}`, 'PATCH', { orchestrator_mode: mode });
      this.sessions.set(sessionId, chat);
      const configOptions = this.modelState(chat).configOptions;
      this.update(sessionId, { sessionUpdate: 'config_option_update', configOptions });
      return { configOptions };
    }
    if (method === 'session/set_model' || method === 'session/set_config_option') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Cannot change model during a turn');
      let model: string;
      if (method === 'session/set_model') model = z.object({ modelId: z.string() }).parse(params).modelId;
      else {
        const data = z.object({ configId: z.literal('model'), value: z.string() }).parse(params); model = data.value;
      }
      await this.refreshCatalog();
      if (!this.availableModels().some(m => m.id === model) && !(this.scope === 'orchestrator' && model === this.session(sessionId).model)) {
        throw new RpcError(-32602, 'Model is unavailable for this provider');
      }
      const chat = await this.request<Chat>(`/chats/${sessionId}`, 'PATCH', { model }); this.sessions.set(sessionId, chat);
      const configOptions = this.modelState(chat).configOptions;
      this.update(sessionId, { sessionUpdate: 'config_option_update', configOptions });
      return method === 'session/set_model' ? {} : { configOptions };
    }
    if (method === 'session/cancel') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      const controller = this.turns.get(sessionId);
      if (controller) {
        await this.request(`/chats/${sessionId}/stop`, 'POST', {}).catch(error => {
          if (!(error instanceof HttpError && error.status === 404)) throw error;
          controller.abort();
        });
      }
      return {};
    }
    if (method === '_quotient/compact') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'Wait for the current turn to finish before compacting.');
      // Held like a turn, so session/cancel stops it and settings stay as they are.
      const controller = new AbortController(); this.turns.set(sessionId, controller);
      try {
        const result = await this.request<{ compacted: boolean; reason?: string }>(`/chats/${sessionId}/compact`, 'POST', {}, AbortSignal.any([controller.signal, AbortSignal.timeout(6 * 60_000)]));
        // The data shape of a failed turn, so T3 shows the reason as it is.
        if (!result.compacted) throw new RpcError(-32603, result.reason ?? 'Compaction failed.', { quotient: { status: 'failed' } });
        return {};
      } finally { this.turns.delete(sessionId); }
    }
    if (method === '_quotient/steer') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      const { text, images, omitted, files } = promptParts(z.object({ prompt: promptBlocks }).parse(params).prompt);
      const prompt = await this.deliverFiles(sessionId, text, files);
      await this.request(`/chats/${sessionId}/steer`, 'POST', { prompt, images, omitted_images: omitted }).catch((error: unknown) => {
        // T3 sends a message refused with this code as the next turn; 404 is a core without steering.
        throw error instanceof HttpError && [404, 409].includes(error.status) ? new RpcError(-32600, error.message) : error;
      });
      return {};
    }
    if (method === 'session/prompt') {
      const { sessionId } = sessionParams.parse(params); this.session(sessionId);
      const data = z.object({
        prompt: promptBlocks,
        _meta: z.object({ 'quotient/resumeRun': z.boolean().optional(), 'quotient/handoffExcerpt': z.string().max(65536).optional() }).optional(),
      }).parse(params);
      const { text, images, omitted, files } = promptParts(data.prompt);
      if (this.turns.has(sessionId)) throw new RpcError(-32602, 'One active prompt per session');
      const controller = new AbortController(); this.turns.set(sessionId, controller);
      try { return await this.prompt(sessionId, await this.deliverFiles(sessionId, text, files, controller.signal), controller.signal, data._meta?.['quotient/resumeRun'], images, omitted, data._meta?.['quotient/handoffExcerpt']); }
      finally { this.turns.delete(sessionId); }
    }
    throw new RpcError(-32601, `Method not supported: ${method}`);
  }
  private async prompt(id: string, prompt: string, signal: AbortSignal, resume?: boolean, images: PromptImage[] = [], omitted = 0, excerpt?: string): Promise<Wire> {
    const workers = new Map<string, string>(), tools = new Map<string, { row: string | undefined; call: unknown; session: string; exec: boolean; hidden?: { title: string; input: unknown }; /** The changes it decides on, and then what was decided. */ deciding?: string; changes?: ChangesView }[]>();
    const views = new Map<string, WorkerView>();
    const runs = new Set<string>();
    const mainUsage = new Map<string, { usage: Usage; actual: boolean }>();
    const permissionTasks = new Set<Promise<void>>();
    const toolUpdate = (toolCallId: string, status: string, text?: string) => this.update(id, { sessionUpdate: 'tool_call_update', toolCallId, status, ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}) });
    // T3 shows an ordinary tool's rawOutput, not its content.
    const rowUpdate = (session: string, toolCallId: string, status: string, reason?: string, changes?: unknown) => this.update(session, { sessionUpdate: 'tool_call_update', toolCallId, status, ...(changes ? { _meta: { 'quotient/changes': changes } } : {}), ...(reason ? { rawOutput: reason, content: [{ type: 'content', content: { type: 'text', text: reason } }] } : {}) });
    // A command's row also carries its exit code, where T3 reads it.
    const execUpdate = (session: string, toolCallId: string, failed: boolean, { output, exitCode }: ExecOutput) => this.update(session, { sessionUpdate: 'tool_call_update', toolCallId, status: failed ? 'failed' : 'completed',
      rawOutput: { output, ...(exitCode === undefined ? {} : { exitCode }) }, ...(output ? { content: [{ type: 'content', content: { type: 'text', text: output } }] } : {}) });
    // The worker card's text is replaced on every update, so the brief is kept at its top.
    const briefs = new Map<string, string>();
    const workerUpdate = (worker: string, status: string, text: string) => toolUpdate(worker, status, `${briefs.get(worker) ?? ''}${text}`);
    const card = (view: WorkerView, status: 'running' | 'completed' | 'failed' | 'cancelled', extra: { initial?: boolean; result?: string } = {}) => {
      clearTimeout(view.timer); view.timer = undefined; view.sentAt = Date.now(); view.done = status !== 'running';
      if (view.done) {
        view.sequence++;
        view.action = status === 'completed' ? 'finished' : status === 'cancelled' ? 'cancelled' : ['escalated', 'quota_hit'].includes(view.action) ? view.action : 'failed';
        view.instruction = undefined; view.report = undefined;
      }
      const stats = workerStats(view);
      this.update(id, {
        sessionUpdate: extra.initial ? 'tool_call' : 'tool_call_update', toolCallId: view.card,
        ...(extra.initial ? { title: view.title, kind: 'other' } : {}),
        status: status === 'running' ? 'in_progress' : status === 'completed' ? 'completed' : 'failed',
        _meta: { 'quotient/worker': { title: view.title, model: view.model, status,
          moment: { sequence: view.sequence, action: view.action, tokens: view.tokens || null, model: view.model,
            ...(view.instruction ? { instruction: view.instruction } : {}), ...(view.report ? { report: view.report } : {}) },
          progress: view.current ? `${stats} · ${view.current}` : stats,
          ...(extra.initial ? { prompt: view.prompt, ...(view.resume ? { resume: view.resume } : {}) } : {}), ...(extra.result === undefined ? {} : { result: extra.result }) } },
      });
    };
    const refreshCard = (view: WorkerView) => {
      if (view.done || view.timer) return;
      const wait = view.sentAt + workerCardMs - Date.now();
      if (wait <= 0) card(view, 'running'); else view.timer = setTimeout(() => card(view, 'running'), wait);
    };
    const closeTools = (scope: string, status: string, reason?: string) => {
      for (const { row, session } of tools.get(scope) ?? []) if (row) rowUpdate(session, row, status, reason);
      tools.delete(scope);
    };
    const settle = (status: string, reason?: string) => {
      for (const worker of workers.keys()) toolUpdate(worker, status);
      for (const scope of tools.keys()) closeTools(scope, status, reason);
      for (const view of views.values()) if (!view.done) card(view, status === 'completed' ? 'completed' : 'cancelled', { result: workerStats(view) });
      workers.clear(); tools.clear(); views.clear();
    };
    const unfinished = 'Did not finish: the turn ended first. This is not an error from the tool.';
    try {
      const response = await fetch(`${this.url.replace(/\/$/, '')}/chats/${id}/turns`, {
        method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, resume, ...(excerpt && this.catalog?.features?.handoff_excerpt ? { handoff_excerpt: excerpt } : {}), ...(images.length ? { images } : {}), ...(omitted ? { omitted_images: omitted } : {}) }),
        signal, redirect: 'error',
      });
      if (!response.ok) {
        let detail = '';
        if (response.body) for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          detail = (detail + chunk).slice(0, 8192); if (detail.length === 8192) break;
        }
        throw new Error(`Quotient API ${response.status}: ${detail}`);
      }
      if (!response.body) throw new Error('Missing Quotient event stream');
      let buffer = '', bytes = 0, terminal: string | undefined, diagnostic = '', resetAt: number | undefined;
      const event = (e: Event) => {
        const view = views.get(String(e.workerId ?? e.id)), remoteActivity = e.remoteActivity === true;
        if (remoteActivity && (e.role !== 'worker' || !['text', 'tool', 'tool_result'].includes(e.type)
          || (this.workerSessions ? !view || view.done : !workers.has(String(e.workerId))))) return;
        if (e.type === 'orchestrator_summary') this.showOrchestratorSummary(id, e);
        if (e.type === 'cache_notice' || e.type === 'bug_report') this.showNotice(id, String(e.text));
        if (e.type === 'orchestrator_run') {
          const run = e.activity as RunActivity;
          this.showOrchestratorRun(id, run, !runs.has(run.id)); runs.add(run.id);
        }
        if (e.type === 'approval_required') {
          const owner = views.get(String(e.workerId));
          const task = this.permission(id, owner ? { ...e, workerName: `${owner.model} · ${owner.title}` } : e, signal);
          permissionTasks.add(task);
          void task.then(() => permissionTasks.delete(task), () => { this.turns.get(id)?.abort(new Error('Permission delivery failed')); });
        }
        if (e.type === 'approval_resolved') this.responses.get(this.permissionIds.get(String(e.id)) ?? '')?.(undefined);
        if (e.type === 'call_usage' && e.role === 'orchestrator') mainUsage.set(String(e.conversationId), { usage: e.usage as Usage, actual: e.actual === true });
        if (e.type === 'text' && e.role === 'orchestrator') this.update(id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: e.text } });
        if (e.type === 'tasks') this.update(id, { sessionUpdate: 'plan', entries: planEntries(e.tasks as Task[]) });
        if (e.type === 'quota_note') this.update(id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: e.text } });
        if (view) {
          if (!view.done && (e.type === 'worker_message_queued' || e.type === 'worker_stop_requested')) {
            // Flush throttled usage into the previous row before opening another one.
            if (view.timer) card(view, 'running');
            view.sequence++;
            view.action = e.type === 'worker_stop_requested' ? 'stop' : e.kind === 'question' ? 'question' : 'redirect';
            view.instruction = typeof e.text === 'string' ? e.text : undefined; view.report = undefined;
            card(view, 'running');
          }
          if (e.type === 'worker_message_delivered' && view.done) {
            view.sequence = 0; view.action = e.kind === 'question' ? 'question' : 'redirect';
            // A client ignores further updates of a finished card, so follow-up work gets a new one.
            view.round++; view.card = `${view.first}:${view.round}`; view.prompt = String(e.text ?? ''); view.resume = undefined; view.current = ''; view.text = ''; view.message = 0;
            if (view.round === 2) view.title += ' · follow-up';
            card(view, 'running', { initial: true });
          }
          if (e.type === 'text' && e.role === 'worker') {
            if (!remoteActivity) view.text += e.text;
            this.update(view.card, { sessionUpdate: 'agent_message_chunk', messageId: `${view.card}:${view.message}`, content: { type: 'text', text: e.text } });
          }
          if (e.type === 'progress' && !view.done) {
            if (view.timer) card(view, 'running');
            // Each report gets a row of its own. The action stays, as an app without `report` knows no other.
            view.sequence++; view.instruction = undefined; view.report = progressText(e); view.current = String(e.step);
            card(view, 'running');
          }
          // A remote worker's total includes calls that could not be displayed.
          if (e.type === 'worker_steps' && typeof e.steps === 'number') { view.steps = e.steps; refreshCard(view); }
          if (e.type === 'usage_total' && typeof e.worker_tokens === 'number') { view.tokens = e.worker_tokens; refreshCard(view); }
          if (e.type === 'tool') { if (!remoteActivity) view.steps++; view.current = toolTitle(String(e.name), e.input); view.message++; view.text = ''; refreshCard(view); }
          if (e.type === 'worker_done') {
            const status = String(e.status), ok = status === 'ok';
            closeTools(String(e.id), ok ? 'completed' : 'failed', ok ? undefined : unfinished);
            if (typeof e.worker_tokens === 'number') view.tokens = e.worker_tokens;
            view.current = '';
            if (status === 'quota_hit') view.action = 'quota_hit';
            if (status.startsWith('escalated')) view.action = 'escalated';
            const report = view.action === 'escalated' ? String(e.summary || status) : ok ? view.text.trim() || String(e.summary ?? '') : String(e.error || e.summary || status);
            const stats = workerStats({ ...view, files: Array.isArray(e.changedFiles) ? e.changedFiles.length : 0 });
            card(view, ok ? 'completed' : ['cancelled', 'interrupted'].includes(status) ? 'cancelled' : 'failed', { result: `${stats}\n\n${report}`.trim() });
          }
        }
        if (e.type === 'worker_started' && this.workerSessions) {
          const worker = String(e.id), { task, context } = (e.brief ?? {}) as { task?: unknown; context?: unknown };
          // A resumed worker gets a new card: a client ignores further updates of the finished one. `resume` names the card whose thread it goes on in.
          const first = workerCard(worker, Number(e.resumed ?? 0));
          const started: WorkerView = { sequence: 0, action: 'started', card: first, first, title: `${workerTitle(e.title, task)}${e.resumed ? ' · resumed' : ''}`, model: String(e.model_name ?? e.model),
            prompt: `${String(task ?? '')}${context ? `\n\nContext\n${String(context)}` : ''}`, resume: e.resume as WorkerResume | undefined, tokens: 0, steps: 0, current: '', text: '', message: 0, round: 1, done: false, sentAt: 0 };
          views.set(worker, started); card(started, 'running', { initial: true });
        } else if (e.type === 'worker_started') {
          const worker = String(e.id); workers.set(worker, '');
          const brief = e.brief as { task?: unknown; context?: unknown } | undefined;
          const text = typeof brief?.task === 'string' ? `Brief\n${brief.task.slice(0, 4000)}${typeof brief.context === 'string' && brief.context ? `\n\nContext\n${brief.context.slice(0, 4000)}` : ''}\n\n---\n\n` : '';
          if (text) briefs.set(worker, text);
          this.update(id, { sessionUpdate: 'tool_call', toolCallId: worker, title: `Worker: ${String(e.model_name ?? e.model)}`, kind: 'other', status: 'in_progress', ...(brief ? { rawInput: brief } : {}), ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}) });
        }
        if (e.type === 'text' && e.role === 'worker' && typeof e.workerId === 'string' && workers.has(e.workerId)) {
          const text = (workers.get(e.workerId)! + e.text).slice(-32000); workers.set(e.workerId, text); workerUpdate(e.workerId, 'in_progress', text);
        }
        // An update for a worker that was not announced would open a row that nothing closes.
        if (e.type === 'progress' && !view && typeof e.workerId === 'string' && workers.has(e.workerId)) workerUpdate(e.workerId, 'in_progress', `${e.step}\n${e.done}\nNext: ${e.next}`);
        if (e.type === 'worker_done' && !view && workers.has(String(e.id))) {
          const worker = String(e.id), ok = e.status === 'ok';
          closeTools(worker, ok ? 'completed' : 'failed', ok ? undefined : unfinished);
          workerUpdate(worker, ok ? 'completed' : 'failed', String(e.summary ?? e.error ?? e.status));
          workers.delete(worker); briefs.delete(worker);
        }
        const scope = String(e.workerId ?? e.conversationId ?? 'orchestrator');
        if (e.type === 'tool') {
          const calls = tools.get(scope) ?? []; tools.set(scope, calls);
          // Waiting gets no row: the worker's own rows show progress. Nor do a started worker that has a card and the recording of the task.
          // All stay listed so results still match; the last two get a row if they fail.
          const own = ownToolName(String(e.name)), quiet = ['record_task', 'show_ui', 'update_tasks', 'report_bug'].includes(own) || (this.workerSessions && /(?:^|__)(?:start|start_remote|resume|ask|redirect|stop)_worker$/.test(String(e.name)));
          const tool = quiet || /(?:^|__)(?:wait_worker|get_worker_status)$/.test(String(e.name)) ? undefined : randomUUID();
          const named = toolTitle(String(e.name), e.input), title = e.role === 'worker' && !view ? `Worker: ${named}` : named, session = view?.card ?? id;
          calls.push({ row: tool, call: e.call, session, exec: own === 'exec', ...(!remoteActivity && (own === 'accept_changes' || own === 'deny_changes') ? { deciding: String((e.input as { change_id?: unknown } | undefined)?.change_id) } : {}), ...(quiet ? { hidden: { title, input: e.input } } : {}) });
          if (tool) this.update(session, { sessionUpdate: 'tool_call', toolCallId: tool, title, kind: toolKind(String(e.name), e.input), status: 'in_progress', rawInput: e.input });
        }
        // Before the card of the worker is finished, as a client ignores later updates of it.
        if (e.type === 'changes_proposed') {
          const changes = e.changes as ChangesView;
          this.update(view?.card ?? id, { sessionUpdate: 'tool_call', toolCallId: `quotient-changes:${changes.id}:${randomUUID().slice(0, 8)}`, title: changesTitle(changes.filesTotal), kind: 'other', status: 'completed', _meta: { 'quotient/changes': changes } });
        }
        // The row of the decision ends with what was decided.
        if (e.type === 'changes_decided') {
          const open = [...tools.values()].flat().filter(item => item.deciding !== undefined && !item.changes), changes = e.changes as ChangesView;
          const row = open.find(item => item.deciding === changes.id) ?? open[0]; if (row) row.changes = changes;
        }
        if (e.type === 'tool_result') {
          const calls = tools.get(scope) ?? [], match = calls.findIndex(item => item.call !== undefined && item.call === e.call);
          // A remote call may have fallen out of the log. Its result has no row in that case.
          const [tool] = match < 0 && remoteActivity ? [] : calls.splice(Math.max(0, match), 1);
          // A refused start has no card, so its row appears with the reason.
          if (tool?.hidden && e.error) {
            tool.row = randomUUID();
            this.update(tool.session, { sessionUpdate: 'tool_call', toolCallId: tool.row, title: tool.hidden.title, kind: 'other', status: 'in_progress', rawInput: tool.hidden.input });
          }
          const exec = tool?.exec ? e.exec as ExecOutput | undefined : undefined;
          if (tool?.row && exec) execUpdate(tool.session, tool.row, Boolean(e.error) || exec.failed, exec);
          else if (tool?.row) rowUpdate(tool.session, tool.row, e.error ? 'failed' : 'completed', typeof e.detail === 'string' ? e.detail : undefined, tool.changes);
        }
        if (e.type === 'error' && e.role !== 'worker') {
          diagnostic = String(e.message);
          if (e.rateLimited && typeof e.resetAt === 'number' && e.resetAt > Date.now() && e.resetAt <= 8.64e15) resetAt = e.resetAt;
        }
        if (e.type === 'done' && !e.role) terminal = String(e.status);
      };
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        bytes += Buffer.byteLength(chunk); if (bytes > 256 * 1024 * 1024) throw new Error('Turn stream exceeded 256 MiB');
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (line.length > 1024 * 1024) throw new Error('Event exceeded 1 MiB'); if (line.trim()) event(JSON.parse(line)); }
        if (buffer.length > 1024 * 1024) throw new Error('Event exceeded 1 MiB');
      }
      if (buffer.trim()) event(JSON.parse(buffer));
      if (!terminal) throw new Error('Quotient ended without top-level prompt completion');
      await Promise.all(permissionTasks);
      settle(terminal === 'ok' ? 'completed' : 'failed', terminal === 'ok' ? undefined : unfinished);
      if (terminal === 'cancelled') return { stopReason: 'cancelled' };
      // ACP's auth_required: T3 shows its sign-in guidance for exactly this case.
      if (terminal === 'error' && loginRejected.test(diagnostic)) throw new RpcError(-32000, diagnostic);
      if (terminal !== 'ok') throw new RpcError(-32603, diagnostic || `Quotient turn: ${terminal}`, { quotient: { status: terminal, ...(terminal === 'quota_hit' && resetAt !== undefined ? { resetAt: new Date(resetAt).toISOString() } : {}) } });
      const samples = [...mainUsage.values()];
      if (!samples.length || samples.some(sample => !sample.actual)) return { stopReason: 'end_turn' };
      const usage = samples.reduce((sum, sample) => ({ input: sum.input + sample.usage.input, output: sum.output + sample.usage.output, cacheRead: sum.cacheRead + sample.usage.cacheRead, cacheWrite: sum.cacheWrite + sample.usage.cacheWrite, estimated: false }), emptyUsage());
      return { stopReason: 'end_turn', usage: { totalTokens: totalUsage(usage), inputTokens: usage.input + usage.cacheRead + usage.cacheWrite, outputTokens: usage.output, cachedReadTokens: usage.cacheRead, cachedWriteTokens: usage.cacheWrite } };
    } catch (error) {
      settle('failed', unfinished);
      if (signal.aborted) return { stopReason: 'cancelled' };
      throw error;
    }
  }
  async run(input: NodeJS.ReadableStream): Promise<void> {
    input.setEncoding('utf8'); let parts: string[] = [], size = 0;
    try {
      for await (const data of input) {
        const chunk = String(data);
        let start = 0, index: number;
        while ((index = chunk.indexOf('\n', start)) !== -1) {
          const line = parts.join('') + chunk.slice(start, index); parts = []; size = 0; start = index + 1;
          if (line.length > maxInputLine) throw new Error('ACP input exceeded 112 MiB');
          if (!line.trim()) continue;
          let raw: unknown;
          try { raw = JSON.parse(line); } catch { this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); continue; }
          if (this.pending.size >= 64) throw new Error('Too many concurrent ACP requests');
          const task = this.dispatch(raw); this.pending.add(task);
          void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
        }
        parts.push(chunk.slice(start)); size += chunk.length - start;
        if (size > maxInputLine) throw new Error('ACP input exceeded 112 MiB');
      }
      if (parts.join('').trim()) throw new Error('Unterminated ACP input');
    } finally { await this.close(); }
  }
  async close(): Promise<void> { for (const controller of this.turns.values()) controller.abort(); await Promise.all(this.pending); }
}
