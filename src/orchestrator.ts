import { createHash } from 'node:crypto';
import { GitHub } from './github.js';
import { realpath, mkdir, mkdtemp, chmod, chown, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Config, Model } from './config.js';
import { ModelCheatSheet, modelKeyOf, type ModelKey } from './cheat-sheet.js';
import { HttpError } from './http.js';
import { brief, instructions } from './prompts.js';
import type { RemoteEnvironments, RemoteRun, RemoteSpec } from './remote.js';
import { UserSettingsStore, NetworkStore } from './settings.js';
import { sessionIdentity } from './sessions.js';
import { MemoryStore } from './memory.js';
import { PromptingGuides } from './prompting.js';
import { saveAttachedFile } from './attached-files.js';
import { workspace, protectWorkspace, type Sandbox } from './spawner.js';
import { Store, QuotaNotes, type Chat, type RuntimeMode } from './store.js';
import { emptyUsage, orchestratorSelection, type OrchestratorMode, type Usage, type Event, type Provider, type TaskType, type GenerationOperation } from './types.js';
import { mergeImages, evaluationInstructions, type EvaluationTurn, type RemoteTurn, type TurnImages, type ResearchTurn, type Turn, type Context } from './orchestrator/types.js';
import { TurnLog } from './orchestrator/turn-log.js';
import { serverClosing } from './orchestrator/worker-records.js';
import { Approvals, Budgets } from './orchestrator/approvals.js';
import { Runtimes } from './orchestrator/runtimes.js';
import { ModelCatalog } from './orchestrator/catalog.js';
import { QuotaRouting } from './orchestrator/quota-room.js';
import { Workers } from './orchestrator/workers.js';
import { ModelCalls } from './orchestrator/model-call.js';
import { ImageGeneration } from './orchestrator/image-generation.js';
import { ProjectCopies } from './copies.js';
import { RemoteWorkers } from './orchestrator/remote-workers.js';
import { ModelResearch } from './orchestrator/research.js';
import { KnowledgeViews } from './orchestrator/knowledge-views.js';
import { Handoff } from './orchestrator/handoff.js';
import { IdleCompaction } from './orchestrator/idle-compaction.js';
import { TurnRunner } from './orchestrator/turn-runner.js';
import { allowedTools } from './orchestrator/tool-schemas.js';
import { ToolDispatcher } from './orchestrator/tools/dispatcher.js';

// The Orchestrator wires the collaborators in ./orchestrator/ together and is their public surface.
export { toolSchemas, researchOrchestratorTools, researchWorkerTools, workerTools, directTools, remoteTools, environmentTools, orchestratorTools, offerableTools } from './orchestrator/tool-schemas.js';
export { ownWorkBeforeDelegating } from './orchestrator/quota-room.js';
export type { EvaluationTurn, WorkerStatus } from './orchestrator/types.js';

export class Orchestrator {
  /** How long a wait for a worker or a run lasts before the model takes another look. */
  workerWaitMs = 240_000;
  /** Claude reaches the tools through Quotient's own client, which waits; its prompt cache lasts an hour. */
  claudeWaitMs = 50 * 60_000;
  imageMs = 10 * 60_000;
  /** How often a GitHub Actions run is looked at, and how long one that is not there yet is waited for. */
  runPollMs = 20_000;
  runFindMs = 90_000;
  /** How long a CLI that dropped its tool connection has to exit, so a crash is not taken for a cancellation. */
  crashGraceMs = 5000;
  /** Whether the orchestrator must keep a task list. Tests of other behaviour turn it off. */
  taskListRequired = true;
  /** A refused login is tried again after this long: it may have been renewed outside Quotient. */
  loginRetryMs = 10 * 60_000;
  github = new GitHub();
  /** False only when GitHub is certainly not signed in. Set by the server, which knows; absent means unknown. */
  githubSignedIn?: () => Promise<boolean>;
  remote?: RemoteEnvironments;
  /** Set by close(); nothing new starts after it. */
  closing = false;
  readonly cheatSheet: ModelCheatSheet;
  readonly prompting: PromptingGuides;
  readonly settings: UserSettingsStore;
  readonly network: NetworkStore;
  readonly memory: MemoryStore;
  readonly idleCompaction: IdleCompaction;
  /** Copies of projects that workers change, and their diffs. */
  readonly copies: ProjectCopies;
  private readonly turns = new Map<string, Turn>();
  private readonly contexts = new Map<string, Context>();
  private readonly notes = new Map<string, QuotaNotes>();
  private readonly log: TurnLog;
  private readonly approvals: Approvals;
  private readonly runtimes: Runtimes;
  private readonly models: ModelCatalog;
  private readonly quota: QuotaRouting;
  private readonly workers: Workers;
  private readonly calls: ModelCalls;
  private readonly images: ImageGeneration;
  private readonly remotes: RemoteWorkers;
  private readonly research: ModelResearch;
  private readonly views: KnowledgeViews;
  private readonly runner: TurnRunner;
  private readonly dispatcher: ToolDispatcher;

  constructor(readonly config: Config, readonly store: Store, private providers: Record<string, Provider>, private sandbox: Sandbox, public toolUrl = '') {
    this.settings = new UserSettingsStore(store, config);
    this.network = new NetworkStore(store, config);
    this.memory = new MemoryStore(store, config);
    this.cheatSheet = new ModelCheatSheet(store);
    this.prompting = new PromptingGuides(store, config.knowledge_dir);
    const research = this.cheatSheet.lastResearch();
    if (research?.status === 'running') this.cheatSheet.saveResearch({ ...research, status: 'interrupted', finishedAt: research.finishedAt ?? Date.now() });
    this.log = new TurnLog(store);
    this.approvals = new Approvals(config, store, this.log, this);
    const budgets = new Budgets(config, this.approvals, this.notes);
    this.runtimes = new Runtimes(config, sandbox, this.network, this.log);
    this.runtimes.keepHomes(() => [...this.turns.values()].flatMap(t => [t.chat.id, ...[...t.active].map(worker => worker.snapshot.id)]));
    this.models = new ModelCatalog(config, store, providers, this.cheatSheet, this.notes, this);
    this.quota = new QuotaRouting(config, store, this.models, this.turns);
    this.copies = new ProjectCopies(store.db, dirname(store.path), config, () => this.scratchRoot());
    void this.copies.start();
    // Workers make model calls, and model calls report to workers, so these two reach each other through the facade.
    this.workers = new Workers(config, this.log, this.runtimes, this.prompting,
      { call: (...args) => this.calls.call(...args) }, { follow: (...args) => this.remotes.follow(...args), fetchChanges: (...args) => this.remotes.fetchChanges(...args) }, this.copies);
    this.remotes = new RemoteWorkers(config, providers, this.log, this.approvals, budgets, this.workers, this.models, this.quota, this.cheatSheet, this, store);
    const allowed = (ctx: Context) => allowedTools(ctx, { images: () => this.images.models().length > 0, environments: turn => this.remotes.reachable(turn) });
    this.calls = new ModelCalls(config, store, providers, this.contexts, this.notes, this.log, this.runtimes, budgets, this.models,
      this.workers, this.remotes, this.memory, this.prompting, this.cheatSheet, allowed, this);
    this.images = new ImageGeneration(config, store, providers, this.cheatSheet, this.quota, this.approvals, budgets, this.workers, this.log, this);
    this.research = new ModelResearch(config, store, providers, this.models, this.quota, this.cheatSheet, this.prompting, this.turns, this);
    this.views = new KnowledgeViews(config, store, providers, this.models, this.quota, this.cheatSheet, this.prompting, this.research, this);
    const handovers = new Handoff(store, providers, this.contexts, this.log, budgets, this.models, this.quota, this.calls, allowed, this.turns, this);
    this.idleCompaction = new IdleCompaction(config, store, providers, this.models, this.quota, this.turns, handovers, this);
    this.runner = new TurnRunner(config, store, providers, sandbox, this.turns, this.notes, this.log, this.approvals, this.runtimes, this.models,
      this.quota, this.calls, this.remotes, handovers, this.idleCompaction, this);
    this.dispatcher = new ToolDispatcher({ config, store, providers, sandbox, host: this, log: this.log, approvals: this.approvals, budgets, runtimes: this.runtimes,
      models: this.models, quota: this.quota, workers: this.workers, images: this.images, remotes: this.remotes, cheatSheet: this.cheatSheet,
      prompting: this.prompting, memory: this.memory, reads: this.calls.reads }, this.contexts, allowed);
  }

  // Turns
  turn(chatId: string, prompt: string, sink: (event: Event) => void, signal?: AbortSignal, taskType: TaskType = 'general', operation?: GenerationOperation, evaluation?: EvaluationTurn, resume = false, research?: ResearchTurn, attached: TurnImages = { images: [], omitted: 0 }, remote?: RemoteTurn, excerpt?: string): Promise<string> {
    return this.runner.run(chatId, prompt, sink, signal, taskType, operation, evaluation, resume, research, attached, remote, excerpt);
  }
  /** Saves a file attached to a message where the chat's tools can read it, and returns its path. */
  async attachFile(chatId: string, name: string, data: AsyncIterable<Uint8Array>): Promise<string> {
    const chat = this.store.chat(chatId);
    if (!chat) throw new HttpError(404, 'Unknown chat');
    const canonical = await workspace(chat.workspace, [...this.config.workspace_roots, this.config.scratch_root]);
    if (canonical !== chat.workspace) throw new HttpError(403, 'Workspace identity changed');
    await protectWorkspace(canonical, this.config, dirname(this.store.path));
    return await saveAttachedFile(canonical, name, data, this.config.spawner.gid);
  }
  /** Queues a message for the running turn. The model reads it before its next tool call, or once it finishes answering. */
  steer(chatId: string, text: string, attached: TurnImages = { images: [], omitted: 0 }): void {
    const t = this.turns.get(chatId);
    if (!t?.steerable || t.status !== 'ok' || t.controller.signal.aborted) throw new HttpError(409, 'No running turn can take this message');
    t.steers.push({ text, attached });
    // Workers started from here on, and a resumed run, see it as part of the request.
    t.original += `\n\n[Sent later, while you were working]\n${text}`;
    t.attached = mergeImages([t.attached, attached]);
    for (const id of new Set([t.id, t.run?.rootId ?? t.id])) this.store.appendPrompt(id, `\n\n${text}`);
    t.onSteer?.();
  }

  // Tools
  tool(token: string, name: string, raw: unknown): Promise<unknown> { return this.dispatcher.tool(token, name, raw); }
  nativeTool(token: string, raw: unknown): Promise<unknown> { return this.dispatcher.nativeTool(token, raw); }
  hasContext(token: string): boolean { return this.dispatcher.hasContext(token); }
  providerToolNames(token: string, provider: string): string[] { return this.dispatcher.providerToolNames(token, provider); }
  cancelContext(token: string): void { this.dispatcher.cancelContext(token); }
  plainExec(token: string): boolean { return this.dispatcher.plainExec(token); }
  approve(chatId: string, id: string, allowed: boolean): void { this.approvals.approve(chatId, id, allowed); }

  // Models, accounts and logins
  model(id: string): Model { return this.models.model(id); }
  activeModelId(id: string): string { return this.models.activeModelId(id); }
  catalog() { return this.models.view(); }
  get orchestratorModel(): string { return this.models.orchestratorModel; }
  setOrchestratorModel(id: string): void { this.models.setOrchestratorModel(id); }
  get backupOrchestratorModel(): string | null { return this.models.backupOrchestratorModel; }
  setBackupOrchestratorModel(id: string | null): void { this.models.setBackupOrchestratorModel(id); }
  get backupSharesAccount(): boolean { return this.models.backupSharesAccount; }
  get emails(): Map<string, string> { return this.models.emails; }
  get qoderRates(): Map<string, number> { return this.models.qoderRates; }
  set qoderRates(rates: Map<string, number>) { this.models.qoderRates = rates; }
  get qoderRatesObservedAt(): number { return this.models.qoderRatesObservedAt; }
  set qoderRatesObservedAt(at: number) { this.models.qoderRatesObservedAt = at; }
  replaceClaudeDefaults(): void { this.models.replaceClaudeDefaults(); }
  nativeAccount(provider: Model['provider'], instance?: string): Config['accounts'][number] | undefined { return this.models.nativeAccount(provider, instance); }
  instanceModels(provider: Model['provider'], account?: string) { return this.models.instanceModels(provider, account); }
  signedIn(provider: Model['provider'], account?: string): void { this.models.signedIn(provider, account); }
  signedOut(provider: Model['provider'], account: string): void { this.models.signedOut(provider, account); }
  loggedIn(provider: Model['provider'], fresh = false, account?: string): Promise<boolean | null> { return this.models.loggedIn(provider, fresh, account); }
  refreshNativeLimits(provider: Model['provider'], account?: string): Promise<void> { return this.models.refreshNativeLimits(provider, account); }
  refreshCliVersion(provider: Model['provider']): Promise<void> { return this.models.refreshCliVersion(provider); }
  startNativeModelRefresh(): void { this.models.startNativeModelRefresh(); }
  invalidateNativeModelDiscovery(provider: Model['provider'], account?: string): void { this.models.invalidateNativeModelDiscovery(provider, account); }
  registerNativeProvider(provider: Model['provider'], requestedModel?: string, catalogWaitMs?: number, account?: string): Promise<void> {
    return this.models.registerNativeProvider(provider, requestedModel, catalogWaitMs, account);
  }
  // Tests look at these two directly.
  private blockingQuotas(model: Model) { return this.quota.blocking(model); }
  private catalogForPrompt(...args: Parameters<ModelCatalog['forPrompt']>) { return this.models.forPrompt(...args); }

  // Paired environments
  copyStore(address: string) { return this.copies.peerStore(address); }
  describeForRemote() { return this.remotes.describe(); }
  runRemote(spec: RemoteSpec, changed: () => void): Promise<RemoteRun> { return this.remotes.run(spec, changed); }

  // Cheat sheet, prompting guides and research
  cheatSheetView() { return this.views.cheatSheetView(); }
  applyCheatSheetAction(raw: unknown): Promise<unknown> { return this.views.applyCheatSheetAction(raw); }
  promptingView() { return this.views.promptingView(); }
  promptGuideVersions(raw: string) { return this.views.promptGuideVersions(raw); }
  applyPromptingAction(raw: unknown): unknown { return this.views.applyPromptingAction(raw); }
  startAutomaticModelResearch(): void { this.research.startAutomaticModelResearch(); }
  checkAutomaticModelResearch(): Promise<boolean> { return this.research.checkAutomaticModelResearch(); }
  startResearch(only?: ModelKey, automatic = false): Promise<{ started: boolean; models: number; chatId?: string }> { return this.research.startResearch(only, automatic); }

  // Network
  networkView() { return this.runtimes.networkView(); }
  updateNetwork(raw: unknown) { return this.runtimes.updateNetwork(raw); }

  // Chats
  async createChat(path?: string, modelId = orchestratorSelection, mode?: OrchestratorMode, scratchFolders = true, remoteKey?: string): Promise<Chat> {
    if (mode) this.models.checkOrchestratorMode(modelId, mode);
    const model = this.models.selectedModel(modelId);
    if (!this.providers[model.provider].capabilities.canOrchestrate) throw new HttpError(400, `Provider ${model.provider} cannot orchestrate with the enforced tool boundary`);
    const { canonical, kind } = await this.prepareChatWorkspace(path, scratchFolders, remoteKey);
    return this.store.createChat(canonical, modelId, kind, mode);
  }
  private async scratchRoot(): Promise<string> {
    const root = this.config.scratch_root;
    await mkdir(root, { recursive: true, mode: 0o711 });
    if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw new HttpError(403, 'Unsafe scratch root');
    await protectWorkspace(root, this.config, dirname(this.store.path));
    return root;
  }
  async prepareChatWorkspace(path?: string, scratchFolders = true, remoteKey?: string): Promise<{ canonical: string; kind: Chat['workspace_kind'] }> {
    let canonical: string, kind: Chat['workspace_kind'] = 'scratch';
    if (path) {
      // The client makes the folder of a "No project" chat itself. Only a folder inside the scratch
      // root counts: the root itself would show one chat the files of all the others.
      const scratch = await realpath(this.config.scratch_root).catch(() => null), target = await realpath(path);
      if (!scratchFolders && scratch !== null && (target === scratch || target.startsWith(scratch + '/'))) throw new HttpError(403, 'Workspace is outside configured roots');
      if (scratchFolders && scratch !== null && target !== scratch && target.startsWith(`${scratch}/`)) canonical = await workspace(target, [scratch]);
      else { canonical = await workspace(target, this.config.workspace_roots); kind = 'project'; }
    } else {
      if (remoteKey && !/^remote-(copy|task)-[0-9a-f]{64}$/.test(remoteKey)) throw new Error('Invalid remote workspace key');
      canonical = await mkdtemp(join(await this.scratchRoot(), remoteKey ? remoteKey + '-' : 'chat-'));
      await chmod(canonical, 0o770);
      if (process.getuid?.() === 0) await chown(canonical, 0, this.config.spawner.gid);
    }
    await protectWorkspace(canonical, this.config, dirname(this.store.path));
    return { canonical, kind };
  }
  evaluationRoutingFingerprint(modelId: string, workerModel: string, mode: EvaluationTurn['mode']): string {
    const models = this.config.models.filter(entry => this.providers[entry.provider]);
    const keys = models.map(modelKeyOf);
    const catalog = this.models.forPrompt({ orchestratorMode: 'efficient', chat: { workspace_kind: 'scratch' } }, 'orchestrator');
    const workers = this.models.maxWorkers('efficient');
    // Use configured limits so the remaining aggregate budget does not split otherwise comparable samples.
    const prompts = models.map(model => [
      model.id,
      this.providers[model.provider].capabilities.nativeFiles,
      instructions(catalog, 'worker', this.config.budget, workers, 'efficient',
        this.prompting.instructions('worker', modelKeyOf(model), keys), model.id),
    ]);
    const parent = instructions(catalog, 'orchestrator', this.config.budget, workers, 'efficient',
      this.prompting.instructions('orchestrator', modelKeyOf(this.models.model(modelId)), keys), modelId);
    return createHash('sha256').update(JSON.stringify([
      parent, prompts, evaluationInstructions({ mode, workerModel }), brief('', '', ''),
    ])).digest('hex');
  }
  async validateEvaluation(chatId: string, script: string, signal: AbortSignal) {
    const chat = this.store.chat(chatId); if (!chat) throw new HttpError(404, 'Unknown evaluation chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'Evaluation turn is still running');
    const path = await workspace(chat.workspace, [this.config.scratch_root]);
    await protectWorkspace(path, this.config, dirname(this.store.path));
    await this.runtimes.closures.get(chatId);
    const model = this.models.selectedModel(chat.model);
    const uid = this.store.sessionIdentity(sessionIdentity(chatId, model.provider, model.account), path, model.provider, model.account);
    if (this.runtimes.live.has(chatId) && this.runtimes.live.get(chatId) !== uid) await this.runtimes.close(chatId);
    this.runtimes.live.set(chatId, uid);
    await this.sandbox.create(chatId, path, { chatId, role: 'orchestrator', uid, resources: this.runtimes.resources('orchestrator') }, signal);
    return await this.sandbox.exec(chatId, `node --input-type=module -e '${script.replace(/'/g, "'\\''")}'`, 5000, signal);
  }
  async generate(path: string | undefined, modelId: string, prompt: string, operation: GenerationOperation, signal: AbortSignal) {
    signal.throwIfAborted();
    this.quota.routeAllowed(this.models.model(modelId));
    const chat = await this.createChat(path, modelId);
    let text = '', promptId: string | undefined, usage: Usage = emptyUsage();
    try {
      const status = await this.turn(chat.id, prompt, event => {
        if (event.type === 'start') promptId = event.promptId as string;
        if (event.type === 'text' && event.role === 'orchestrator' && typeof event.text === 'string') {
          if (Buffer.byteLength(text) + Buffer.byteLength(event.text) > 1024 * 1024) throw new Error('Auxiliary output exceeds its limit');
          text += event.text;
        }
        if (event.type === 'call_usage' && event.role === 'orchestrator') usage = event.usage as Usage;
      }, signal, operation === 'review' ? 'review' : 'analysis', operation);
      return { chatId: chat.id, promptId, status, text: status === 'ok' ? text : '', usage };
    } finally { await this.closeChatRuntime(chat.id); }
  }
  async closeChatRuntime(chatId: string): Promise<void> {
    if (!this.store.chat(chatId)) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'Stop the active turn before closing its runtime');
    await this.runtimes.close(chatId);
  }
  setMode(chatId: string, mode: RuntimeMode): void {
    if (!this.store.chat(chatId)) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'Cannot change permissions during a turn');
    this.store.setMode(chatId, mode);
  }
  setModel(chatId: string, model: string): void {
    const chat = this.store.chat(chatId);
    if (!chat) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'Cannot change model during a turn');
    const next = this.models.selectedModel(model);
    if (!this.providers[next.provider].capabilities.canOrchestrate) throw new HttpError(400, `Provider ${next.provider} cannot orchestrate with the enforced tool boundary`);
    // Choosing Orchestrator again keeps the session: the next message decides its account, and summarises before a move.
    const again = model === orchestratorSelection && chat.model === orchestratorSelection;
    this.store.setModel(chatId, model, !again && chat.session_key !== `${next.provider}/${next.account ?? 'default'}`);
  }
  setOrchestratorMode(chatId: string, mode: OrchestratorMode): void {
    const chat = this.store.chat(chatId);
    if (!chat) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'Cannot change orchestration mode during a turn');
    this.models.checkOrchestratorMode(chat.model, mode);
    this.store.setOrchestratorMode(chatId, mode);
  }
  stop(chatId: string): void {
    const turn = this.turns.get(chatId);
    if (turn) turn.controller.abort(new Error('Turn stopped'));
    else if (!this.idleCompaction.stop(chatId)) throw new HttpError(404, 'No active turn');
  }
  async close(): Promise<void> {
    this.closing = true;
    this.copies.close();
    this.research.stopTimer();
    this.models.stopRefresh();
    await this.idleCompaction.close();
    await this.research.settle();
    await this.models.settle();
    for (const t of this.turns.values()) {
      if (t.run && t.status === 'ok') t.status = 'interrupted';
      t.controller.abort(serverClosing);
    }
    while (this.turns.size) await new Promise<void>(resolve => setImmediate(resolve));
    this.runtimes.stopKeeping();
    for (const id of this.runtimes.live.keys()) await this.runtimes.close(id);
  }
}
