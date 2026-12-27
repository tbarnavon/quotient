import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { executionProvider, hasExplicitModelCost, modelSchema, type Config, type Model } from '../config.js';
import { claudeRelativeCost, cliVersion, nativeModelId } from '../model-discovery.js';
import { ModelCheatSheet, modelKeyOf, modelKeyString, type PromptCheatSheet } from '../cheat-sheet.js';
import { HttpError } from '../http.js';
import { loginEmail } from '../native-auth.js';
import { futureReset } from '../provider-limits.js';
import { Store, QuotaNotes, type Chat, type EvaluationCostFactor } from '../store.js';
import { orchestratorSelection, type OrchestratorMode, type Provider } from '../types.js';
import { taskCostFactors } from './measured-costs.js';
import { brokenProviderMs } from './provider-health.js';
import { subscriptionOf, quotaApplies, usesDiscoveredModels, qoderRefreshMs, type Lost, type Turn, type Host } from './types.js';

const nativeAccountList = z.array(z.object({ provider: executionProvider, instance: z.string(), account: z.string().nullable() }));
/** The model catalog: configured and discovered models, native accounts, logins and the orchestrator choice. */
export class ModelCatalog {
  constructor(private readonly config: Config, private readonly store: Store, private readonly providers: Record<string, Provider>,
    private readonly cheatSheet: ModelCheatSheet, private readonly notes: Map<string, QuotaNotes>, private readonly host: Host) {
    for (const { provider, account } of this.nativeAccounts()) {
      if (account && !config.accounts.some(entry => entry.id === account)) config.accounts.push({ id: account, provider, credential_home: this.accountHome(account) });
    }
    for (const model of modelSchema.array().parse(store.nativeModels())) {
      // Older versions saved placeholders with the model slug as their display name.
      // Keep references from existing chats, but require rediscovery to advertise them.
      if (usesDiscoveredModels(model.provider) && !model.account && model.name === model.model) {
        this.unverifiedNativeModels.set(model.id, model);
        continue;
      }
      // Saved models keep the estimate they were discovered with; use the current one.
      if (model.provider === 'claude') model.relative_cost = claudeRelativeCost(model.model);
      if (!config.models.some(entry => entry.id === model.id)) config.models.push(model);
    }
    const savedRates = z.object({
      observedAt: z.number(),
      rates: z.array(z.tuple([z.string().max(100), z.number().nonnegative()])).max(512),
    }).safeParse(store.qoderRateSnapshot());
    if (savedRates.success) {
      this.qoderRates = new Map(savedRates.data.rates);
      this.qoderRatesObservedAt = savedRates.data.observedAt;
    }
    this.replaceClaudeDefaults();
  }
  private readonly broken = new Map<string, number>();
  /** An account whose CLI could not use the tools is not suggested for a while. */
  markBroken(subscription: string): void { this.broken.set(subscription, Date.now() + brokenProviderMs); }
  clearBroken(subscription: string): void { this.broken.delete(subscription); }
  isBroken(subscription: string): boolean { return (this.broken.get(subscription) ?? 0) > Date.now(); }
  /** Subscriptions whose orchestrator login was refused, and when. */
  readonly refusedLogins = new Map<string, number>();
  nativeAccounts() { return nativeAccountList.parse(this.store.nativeAccounts()); }
  // Beside the core's own login, on the volume that keeps it.
  accountHome(id: string): string { return join(this.config.sessions.credential_home, '.quotient-accounts', id); }
  /** The login of one provider entry in the app: the first entry has the core's own, every other gets one of its own. */
  nativeAccount(provider: Model['provider'], instance?: string): Config['accounts'][number] | undefined {
    if (!instance) return undefined;
    const known = this.nativeAccounts();
    let entry = known.find(item => item.provider === provider && item.instance === instance);
    if (!entry) {
      const own = `${instance.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40)}-${createHash('sha256').update(JSON.stringify([provider, instance])).digest('hex').slice(0, 6)}`;
      entry = { provider, instance, account: known.some(item => item.provider === provider && item.account === null) ? own : null };
      this.store.saveNativeAccounts([...known, entry]);
      if (entry.account) this.config.accounts.push({ id: entry.account, provider, credential_home: this.accountHome(entry.account) });
    }
    return entry.account === null ? undefined : this.config.accounts.find(item => item.id === entry.account && item.provider === provider);
  }
  /** What an app entry offers: the models of its own login, or of the core's own and of accounts from the configuration file. */
  instanceModels(provider: Model['provider'], account?: string) {
    const others = new Set(this.nativeAccounts().map(item => item.account).filter(id => id !== null && id !== account));
    return { account: account ?? null, models: this.config.models.filter(model => model.provider === provider &&
      (account ? model.account === account : !model.account || !others.has(model.account))).map(model => model.id) };
  }
  /** An app entry signed out: its login is gone, so its models are too. Signing in again brings the same ones back. */
  signedOut(provider: Model['provider'], account: string): void {
    this.invalidateNativeModelDiscovery(provider, account);
    this.nativeLimits.delete(`${provider}/${account}`);
    this.emails.delete(`${provider}/${account}`);
    this.loginStatus.delete(`${provider}/${account}`);
    this.rejectedLogins.delete(`${provider}/${account}`);
    this.store.forgetQuotas(`${provider}/${account}`);
    const gone = (model: Model) => model.provider === provider && model.account === account;
    this.store.saveNativeModels(modelSchema.array().parse(this.store.nativeModels()).filter(model => !gone(model)));
    this.config.models.splice(0, this.config.models.length, ...this.config.models.filter(model => !gone(model)));
  }
  /** Whose login each subscription uses, for the app to show. */
  readonly emails = new Map<string, string>();
  readonly unverifiedNativeModels = new Map<string, Model>();
  readonly retiredClaudeIds = new Map<string, string>();

  replaceClaudeDefaults(): void {
    for (const family of ['opus', 'sonnet', 'haiku']) {
      const id = `claude-${family}`;
      // The newest version, not the one saved last: an older one can be discovered after it.
      const version = (model: Model) => {
        const [, major = 0, minor = 0] = /^claude-[a-z]+-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model.model) ?? [];
        return Number(major) * 100 + Number(minor);
      };
      const replacement = this.config.models.filter(model => model.provider === 'claude' && !model.account && model.model.startsWith(`${id}-`))
        .reduce<Model | undefined>((best, model) => best && version(best) > version(model) ? best : model, undefined);
      if (!replacement) continue;
      const index = this.config.models.findIndex(model =>
        model.id === id && model.provider === 'claude' && !model.account && model.model === family);
      if (index >= 0) this.config.models.splice(index, 1);
      if (index >= 0 || this.retiredClaudeIds.has(id)) this.retiredClaudeIds.set(id, replacement.id);
    }
  }

  activeModelId(id: string): string {
    return this.retiredClaudeIds.get(id) ?? id;
  }
  model(id: string): Model {
    const activeId = this.activeModelId(id);
    const model = this.config.models.find(m => m.id === activeId) ??
      this.unverifiedNativeModels.get(activeId);
    if (!model) throw new HttpError(400, 'Unknown model');
    if (!this.providers[model.provider]) throw new HttpError(400, `Provider ${model.provider} is unavailable`);
    return model;
  }
  /** How many workers a turn may run at once: Fast takes the configured number, Efficient up to three of them. */
  maxWorkers(mode: OrchestratorMode | undefined): number {
    const parallel = this.config.orchestrator.parallelism;
    if (mode === 'fast') return parallel.max_workers;
    return mode === 'efficient' && parallel.enabled ? Math.min(3, parallel.max_workers) : 1;
  }
  /** The catalog entries of one model on its different accounts, the given one included. */
  accountsOf(model: Model): Model[] {
    return this.config.models.filter(entry => entry.provider === model.provider && entry.model === model.model);
  }
  get fastAvailable(): boolean {
    const parallel = this.config.orchestrator.parallelism;
    return parallel.enabled && parallel.max_workers > 1;
  }
  get orchestratorModel(): string {
    const stored = this.store.orchestratorModel();
    const active = stored ? this.activeModelId(stored) : undefined;
    const model = this.config.models.find(candidate => candidate.id === active);
    return model && this.providers[model.provider]?.capabilities.canOrchestrate
      ? model.id
      : this.activeModelId(this.config.orchestrator.model);
  }
  setOrchestratorModel(id: string): void {
    const model = this.model(id);
    if (!this.providers[model.provider].capabilities.canOrchestrate) throw new HttpError(400, 'This model cannot run the Orchestrator');
    if (model.id === this.backupOrchestratorModel) throw new HttpError(400, 'This model is the backup orchestrator; choose another model or change the backup first');
    const changed = model.id !== this.orchestratorModel;
    this.store.setOrchestratorModel(id);
    // A chat that stayed on another account returns to the choice at its next message.
    if (changed) this.store.orchestratorModelChanged(Date.now());
  }
  /** Null means none: unset, gone from the catalog, or the same as the main model. */
  get backupOrchestratorModel(): string | null {
    const stored = this.store.backupOrchestratorModel() ?? this.config.orchestrator.backup_model;
    const active = stored ? this.activeModelId(stored) : undefined;
    const model = this.config.models.find(candidate => candidate.id === active);
    return model && model.id !== this.orchestratorModel && this.providers[model.provider]?.capabilities.canOrchestrate ? model.id : null;
  }
  setBackupOrchestratorModel(id: string | null): void {
    if (id === null) { this.store.setBackupOrchestratorModel(''); return; }
    const model = this.model(id);
    if (!this.providers[model.provider].capabilities.canOrchestrate) throw new HttpError(400, 'This model cannot run the Orchestrator');
    if (model.id === this.orchestratorModel) throw new HttpError(400, 'The backup orchestrator must differ from the orchestrator model');
    this.store.setBackupOrchestratorModel(model.id);
  }
  /** Both models using one provider account can fail together. */
  get backupSharesAccount(): boolean {
    const backup = this.backupOrchestratorModel;
    const main = this.config.models.find(model => model.id === this.orchestratorModel);
    return Boolean(backup && main && subscriptionOf(main) === subscriptionOf(this.model(backup)));
  }
  backupFor(main: Model): Model | undefined {
    const id = this.backupOrchestratorModel;
    const backup = id ? this.model(id) : this.store.backupOrchestratorModel() === undefined ? this.otherAccount(main) : undefined;
    if (!backup) return undefined;
    if (backup.id === main.id) return undefined;
    return this.config.orchestrator.parallelism.native_subagents && !this.providers[backup.provider].capabilities.nativeSubagents ? undefined : backup;
  }
  /** With no backup chosen, the same model on another signed-in account takes over; one that can run now comes first. */
  otherAccount(main: Model): Model | undefined {
    const candidates = this.config.models.filter(model => model.provider === main.provider && model.model === main.model && model.account !== main.account &&
      !this.knownSignedOut(model));
    return candidates.find(model => !this.knownUnavailable(model)) ?? candidates[0];
  }
  knownSignedOut(model: Model): boolean {
    return this.rejectedLogins.has(subscriptionOf(model)) || this.loginStatus.get(subscriptionOf(model))?.loggedIn === false;
  }
  /** What already shows that a model cannot run now: a quota reset still ahead, or a login refused moments ago. */
  knownUnavailable(model: Model): Lost | undefined {
    const subscription = subscriptionOf(model);
    const resetAt = Math.max(0, ...this.store.quotas().filter(q => q.subscription === subscription && q.limited && quotaApplies(model, q.window)
      && !(model.provider === 'qoder' && q.source === 'native_usage')).map(q => futureReset(q.resetsAt) ?? 0));
    if (resetAt) return { cause: 'quota', resetAt };
    const refused = this.refusedLogins.get(subscription);
    return refused !== undefined && Date.now() - refused < this.host.loginRetryMs ? { cause: 'login' } : undefined;
  }
  readonly discovered = new Map<string, { expiresAt: number; pending: boolean; refresh: Promise<void> }>();
  readonly nativeLimits = new Map<string, { expiresAt: number; refresh: Promise<void> }>();

  refreshNativeLimits(provider: Model['provider'], account?: string): Promise<void> {
    const key = subscriptionOf({ provider, account });
    const adapter = this.providers[provider];
    if (!adapter?.readLimits) return Promise.resolve();
    const previous = this.nativeLimits.get(key);
    if (previous && previous.expiresAt > Date.now()) return previous.refresh;
    const refresh: Promise<void> = adapter.readLimits(account).then(windows => {
      // A sign-in since then means this may be the last account's usage.
      if (this.nativeLimits.get(key)?.refresh !== refresh) return;
      for (const window of windows) this.store.quota(window);
    }).catch(error => console.error(`Could not read ${provider} usage limits: ${error instanceof Error ? error.message : String(error)}`));
    this.nativeLimits.set(key, { expiresAt: Date.now() + 120_000, refresh });
    return refresh;
  }
  private nativeModelRefresh?: NodeJS.Timeout;
  qoderRates = new Map<string, number>();
  qoderRatesObservedAt = 0;

  startNativeModelRefresh(): void {
    if (this.nativeModelRefresh) return;
    const refresh = () => {
      const providers = new Set(this.config.models.filter(model => !model.account).map(model => model.provider));
      for (const provider of providers) {
        void this.registerNativeProvider(provider).catch(() => undefined);
        void this.refreshCliVersion(provider);
      }
      for (const { provider, account } of this.nativeAccounts()) if (account) void this.registerNativeProvider(provider, undefined, undefined, account).catch(() => undefined);
    };
    refresh();
    // The catalog cache caps native requests at one per ten minutes.
    this.nativeModelRefresh = setInterval(refresh, 60_000).unref();
  }

  private readonly cliVersions = new Map<Model['provider'], { version?: string; expiresAt: number; refresh: Promise<void> }>();
  refreshCliVersion(provider: Model['provider']): Promise<void> {
    const previous = this.cliVersions.get(provider);
    if (previous && previous.expiresAt > Date.now()) return previous.refresh;
    const entry: { version?: string; expiresAt: number; refresh: Promise<void> } = { ...(previous?.version ? { version: previous.version } : {}), expiresAt: Date.now() + qoderRefreshMs, refresh: Promise.resolve() };
    entry.refresh = cliVersion(this.config, provider).then(version => { if (version) entry.version = version; }).catch(() => undefined);
    this.cliVersions.set(provider, entry);
    return entry.refresh;
  }
  cliVersionOf(provider: Model['provider']): string | null {
    return this.cliVersions.get(provider)?.version ?? null;
  }

  forgetRefusedLogin(provider: string): void {
    for (const key of this.refusedLogins.keys()) if (key === provider || key.startsWith(`${provider}/`)) this.refusedLogins.delete(key);
  }
  readonly signedInAt = new Map<string, number>();
  /** A new login, perhaps of another account: the limits seen so far were the last one's. */
  signedIn(provider: Model['provider'], account?: string): void {
    const key = subscriptionOf({ provider, account });
    this.signedInAt.set(key, Date.now());
    this.loginStatus.delete(key);
    this.rejectedLogins.delete(key);
    this.invalidateNativeModelDiscovery(provider, account);
    this.nativeLimits.delete(key);
    for (const quota of this.store.forgetQuotas(key)) {
      for (const note of this.notes.values()) note.update({ ...quota, percent: null, resetsAt: null, limited: false });
    }
  }
  invalidateNativeModelDiscovery(provider: Model['provider'], account?: string): void {
    const key = subscriptionOf({ provider, account });
    this.forgetRefusedLogin(key);
    this.discovered.delete(key);
    const oldLimits = this.nativeLimits.get(key);
    if (oldLimits) oldLimits.expiresAt = 0;
    if (provider === 'qoder' && !account) {
      this.qoderRates.clear();
      this.qoderRatesObservedAt = 0;
      this.store.saveQoderRateSnapshot(null);
    }
  }

  async registerNativeProvider(provider: Model['provider'], requestedModel?: string, catalogWaitMs?: number, account?: string): Promise<void> {
    const key = subscriptionOf({ provider, account });
    if (!this.providers[provider]?.capabilities.canOrchestrate) throw new HttpError(400, `${provider} requires its official Quotient adapter on the core server`);
    const email = await loginEmail(provider, account ? this.accountHome(account) : this.config.sessions.credential_home);
    if (email) this.emails.set(key, email); else this.emails.delete(key);
    // An entry that is not signed in has nothing to offer yet.
    if (account && await this.loggedIn(provider, false, account) === false) return;
    if (provider === 'claude' && requestedModel) {
      const versionId = this.retiredClaudeIds.get(`claude-${requestedModel}`);
      requestedModel = this.config.models.find(model => model.id === versionId)?.model ?? requestedModel;
    }
    if (requestedModel) {
      const known = this.config.models.some(model => model.provider === provider && model.model === requestedModel && model.account === account);
      if (!known && this.config.models.length >= 256) throw new HttpError(400, 'The model catalog is full');
      this.addNativeModel(provider, requestedModel, requestedModel, undefined, account);
    }
    const adapter = this.providers[provider];
    if (adapter.listModels) {
      let entry = this.discovered.get(key);
      if (!entry || entry.expiresAt <= Date.now()) {
        const probe = { expiresAt: Date.now() + 60_000, pending: true, refresh: Promise.resolve() };
        probe.refresh = adapter.listModels(account).then(models => {
          if (this.discovered.get(key) !== probe) return;
          if (models.length > 0) probe.expiresAt = Date.now() + qoderRefreshMs;
          if (provider === 'qoder' && !account && models.some(model => model.creditMultiplier !== undefined)) {
            const rates = new Map<string, number>();
            for (const { model, name, creditMultiplier } of models) {
              if (creditMultiplier === undefined || !Number.isFinite(creditMultiplier) || creditMultiplier < 0) continue;
              rates.set(model.toLowerCase(), creditMultiplier);
              rates.set(name.toLowerCase(), creditMultiplier);
            }
            this.qoderRates = rates;
            this.qoderRatesObservedAt = Date.now();
            this.store.saveQoderRateSnapshot({ observedAt: this.qoderRatesObservedAt, rates: Array.from(rates) });
          }
          for (const model of models) {
            if (this.config.models.length >= 256) break;
            if (nativeModelId.safeParse(model.model).success && model.name.length > 0 && model.name.length <= 100) {
              this.addNativeModel(provider, model.model, model.name, model.relative_cost, account);
            }
          }
          if (provider === 'claude') this.replaceClaudeDefaults();
        }).catch(() => undefined).finally(() => { probe.pending = false; });
        entry = probe;
        this.discovered.set(key, entry);
      }
      if (catalogWaitMs === undefined) await entry.refresh;
      else {
        let timeout: NodeJS.Timeout | undefined;
        try {
          await Promise.race([entry.refresh, new Promise<void>(resolve => {
            timeout = setTimeout(resolve, catalogWaitMs);
            timeout.unref();
          })]);
        } finally { clearTimeout(timeout); }
      }
    }
    if (account) return;
    const candidate = this.config.models.find(model => model.provider === provider &&
      (requestedModel === undefined || model.model === requestedModel) && !model.account);
    if (candidate || provider === 'codex' || provider === 'qoder') return;
    if (this.config.models.length >= 256) throw new HttpError(400, 'The model catalog is full');
    const defaults = { claude: 'opus', kimi: 'kimi-code/kimi-for-coding' };
    const model = defaults[provider];
    this.addNativeModel(provider, model, model);
  }

  addNativeModel(provider: Model['provider'], model: string, name: string, relative_cost = 1, account?: string): void {
    if (this.config.models.some(entry => entry.provider === provider && entry.model === model && entry.account === account)) return;
    const slug = model.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').slice(0, 64);
    const id = `${provider}-${slug}-${createHash('sha256').update(account ? JSON.stringify([account, model]) : model).digest('hex').slice(0, 10)}`;
    if (this.config.models.some(entry => entry.id === id)) throw new HttpError(409, 'A configured model already uses this ID');
    const added = modelSchema.parse({
      id, name: usesDiscoveredModels(provider) && name === model ? undefined : name, model, provider, relative_cost, ...(account ? { account } : {}),
    });
    const stored = modelSchema.array().parse(this.store.nativeModels());
    this.store.saveNativeModels([...stored.filter(entry => entry.id !== id), added]);
    this.config.models.push(added);
  }
  creditMultiplier(model: Model, lastKnown = false): number | undefined {
    const ratesCurrent = Date.now() - this.qoderRatesObservedAt < qoderRefreshMs * 2;
    return (ratesCurrent || lastKnown) && model.provider === 'qoder' && !model.account
      ? this.qoderRates.get(model.model.toLowerCase()) ?? this.qoderRates.get(model.name?.toLowerCase() ?? '')
      : undefined;
  }
  selectedModel(selection: string): Model {
    return this.model(selection === orchestratorSelection ? this.orchestratorModel : selection);
  }
  checkOrchestratorMode(selection: string, mode: OrchestratorMode): void {
    if (selection !== orchestratorSelection) throw new HttpError(400, 'Select Orchestrator before choosing an orchestration mode');
    if (mode === 'fast' && !this.fastAvailable) throw new HttpError(400, 'Fast requires parallelism and at least two workers');
  }
  view() {
    const orchestratorModel = this.orchestratorModel;
    const models = this.config.models.map(model => {
      const rate = this.creditMultiplier(model);
      return {
        ...model,
        ...(usesDiscoveredModels(model.provider) && !model.account && !model.name ? { name: model.model } : {}),
        ...(rate === undefined ? {} : { name: `${model.name ?? model.model} · ${rate}×`, credit_multiplier: rate }),
        can_orchestrate: this.providers[model.provider]?.capabilities.canOrchestrate ?? false,
        runtime_capabilities: this.providers[model.provider]?.capabilities,
      };
    });
    const pendingNativeModels = [...this.discovered].flatMap(([provider, probe]) => probe.pending ? [provider] : []);
    return { defaultModel: orchestratorSelection, orchestratorModel, backupOrchestratorModel: this.backupOrchestratorModel, backupSharesAccount: this.backupSharesAccount, pendingNativeModels,
      models: [{ id: orchestratorSelection, name: 'Orchestrator', provider: 'quotient', can_orchestrate: models.some(m => m.id === orchestratorModel && m.can_orchestrate), orchestrator_modes: this.fastAvailable ? ['efficient', 'fast'] : ['efficient'] }, ...models],
      quotas: this.store.quotas(), signedInAt: Object.fromEntries(this.signedInAt), emails: Object.fromEntries(this.emails), runtimeModes: ['supervised', 'auto-edits', 'full-access'],
      // The ACP bridge runs in the client container; it follows these instead of its own copy of the file.
      settings: { default_mode: this.config.permissions.default_mode, approval_timeout_ms: this.config.permissions.approval_timeout_ms, turn_timeout_ms: this.config.budget.timeout_ms },
      // The bridge sends what only a core that has it accepts.
      features: { handoff_excerpt: true } };
  }
  forPrompt(t: Pick<Turn, 'orchestratorMode' | 'research' | 'operation' | 'evaluation'> & { chat: Pick<Chat, 'workspace_kind'> & Partial<Pick<Chat, 'workspace' | 'id'>> }, role: 'orchestrator' | 'worker'): (Model & {
    credit_multiplier?: number; free?: boolean; cheat_sheet?: PromptCheatSheet; /** The entry of the same model that carries the cheat sheet. */ cheat_sheet_of?: string;
    relative_cost_basis?: 'configured' | 'measured' | NonNullable<EvaluationCostFactor['basis']>; relative_cost_cases?: number;
  })[] {
    const blocked = this.cheatSheet.blocked();
    const models = this.config.models.filter(candidate => this.providers[candidate.provider] && !blocked.has(modelKeyString(modelKeyOf(candidate))) &&
      this.loginStatus.get(subscriptionOf(candidate))?.loggedIn !== false)
      .map(model => {
        // The catalog is part of the system prompt, and any change to that makes the provider reprocess the whole
        // conversation. Rates that vanish when stale and return on refresh would do so twice.
        const rate = this.creditMultiplier(model, true), free = this.creditMultiplier(model) === 0;
        // A free offer can end, so only a current rate says free; an old rate of 0 is left out.
        return rate === undefined || (rate === 0 && !free) ? model : { ...model, credit_multiplier: rate, ...(free ? { free } : {}) };
      });
    if (role !== 'orchestrator' || !t.orchestratorMode || t.research || t.operation) return models;
    const context = this.cheatSheet.promptContext(models.map(modelKeyOf), t.chat.workspace_kind === 'project' ? t.chat.workspace ?? null : null);
    // Evaluations use the configured catalog, including when hashing the evaluation instructions.
    const factors = t.chat.id && !t.evaluation
      ? this.store.chatEvaluationCosts(t.chat.id, // An evaluation result wins over what ordinary tasks show.
        () => new Map([...taskCostFactors(this.store, this.config.models), ...this.cheatSheet.evaluationCostFactors(this.config.models)]))
      : undefined;
    // Accounts of one model share its cheat sheet, so only the first entry carries it.
    const sent = new Map<string, string>();
    return models.map(model => {
      const cost = factors && this.routingCost(model, factors);
      const key = modelKeyString(modelKeyOf(model)), first = sent.get(key);
      const cheatSheet: PromptCheatSheet | undefined = context.get(key);
      if (cheatSheet && !first) sent.set(key, model.id);
      return {
        ...model,
        ...(cost ? { relative_cost: cost.value, relative_cost_basis: cost.basis, relative_cost_cases: cost.cases } : {}),
        ...(cheatSheet ? first ? { cheat_sheet_of: first } : { cheat_sheet: cheatSheet } : {}),
      };
    });
  }
  routingCost(model: Model, factors: ReadonlyMap<string, EvaluationCostFactor>) {
    // Catalog entries can be copies; the marker belongs to the configured entry.
    const configured = this.config.models.find(entry => entry.id === model.id) ?? model;
    const evidence = hasExplicitModelCost(configured) ? undefined : factors.get(modelKeyString(model));
    return evidence
      ? { value: model.relative_cost * evidence.factor, basis: evidence.basis ?? 'measured' as const, cases: evidence.cases }
      : { value: model.relative_cost, basis: 'configured' as const, cases: 0 };
  }

  /** Providers whose last run failed on its login, until a run succeeds or the operator signs in again. */
  readonly rejectedLogins = new Set<string>();
  readonly loginStatus = new Map<string, { loggedIn: boolean | null; expiresAt: number; refresh: Promise<void> }>();
  /** Whether the provider's CLI accepts its saved login, cached for a minute; null when unknown. */
  async loggedIn(provider: Model['provider'], fresh = false, account?: string): Promise<boolean | null> {
    if (!this.providers[provider]) return null;
    const key = subscriptionOf({ provider, account });
    if (fresh) { this.loginStatus.delete(key); this.rejectedLogins.delete(key); this.forgetRefusedLogin(key); }
    // Qoder and Kimi have no status command, so a run the provider refused for its login also counts.
    if (this.rejectedLogins.has(key)) return false;
    let entry = this.loginStatus.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      const next: { loggedIn: boolean | null; expiresAt: number; refresh: Promise<void> } = { loggedIn: entry?.loggedIn ?? null, expiresAt: Date.now() + 60_000, refresh: Promise.resolve() };
      next.refresh = this.providers[provider].auth(account).then(status => { next.loggedIn = status.loggedIn; }).catch(() => { next.loggedIn = null; });
      this.loginStatus.set(key, next);
      entry = next;
    }
    await Promise.race([entry.refresh, new Promise<void>(resolve => setTimeout(resolve, 3_000).unref())]);
    return entry.loggedIn;
  }
  stopRefresh(): void { clearInterval(this.nativeModelRefresh); }
  /** Waits for what is still being read. */
  async settle(): Promise<void> {
    await Promise.all([...this.discovered.values()].map(entry => entry.refresh));
    await Promise.all([...this.nativeLimits.values()].map(entry => entry.refresh));
  }
}
