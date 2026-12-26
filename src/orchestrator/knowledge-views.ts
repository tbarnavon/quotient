import type { Config, Model } from '../config.js';
import { evaluationSummary, cheatSheetAction, cheatSheetLimits, ModelCheatSheet, modelKeyOf, modelKeyString, type CheatSheetAction, type ModelKey } from '../cheat-sheet.js';
import { HttpError } from '../http.js';
import { PromptingGuides, promptingAction, promptingLimits, guideTarget, targetOf, lineDiff, instructionNames, type GuideTarget, type GuideRow } from '../prompting.js';
import { Store } from '../store.js';
import type { Provider } from '../types.js';
import type { Host } from './types.js';
import { ModelCatalog } from './catalog.js';
import { QuotaRouting } from './quota-room.js';
import { ModelResearch } from './research.js';

/** The cheat sheet and prompting guides as the app shows and edits them. */
export class KnowledgeViews {
  constructor(private readonly config: Config, private readonly store: Store, private readonly providers: Record<string, Provider>,
    private readonly models: ModelCatalog, private readonly quota: QuotaRouting, private readonly cheatSheet: ModelCheatSheet,
    private readonly prompting: PromptingGuides, private readonly research: ModelResearch, private readonly host: Host) {}
  async cheatSheetView() {
    const catalog = this.config.models;
    const researched = this.cheatSheet.researchedAt();
    const notes = this.cheatSheet.notes();
    const items = this.cheatSheet.items();
    const measured = this.cheatSheet.measured();
    const evaluations = this.cheatSheet.evaluations();
    const costFactors = this.cheatSheet.evaluationCostFactors(catalog);
    const routing = this.cheatSheet.routing();
    const blocked = this.cheatSheet.blocked();
    const projects = this.cheatSheet.projects();
    const missingProjects = new Set(projects.filter(project => project.missing).map(project => project.path));
    const cards = new Map<string, { key: ModelKey; models: Model[] }>();
    for (const model of catalog) {
      if (!this.providers[model.provider]) continue;
      const key = modelKeyOf(model);
      const card = cards.get(modelKeyString(key)) ?? { key, models: [] };
      card.models.push(model);
      cards.set(modelKeyString(key), card);
    }
    for (const key of [...notes, ...items].map(modelKeyOf)) {
      if (!cards.has(modelKeyString(key))) cards.set(modelKeyString(key), { key, models: [] });
    }
    const idToKey = new Map(this.config.models.map(model => [model.id, modelKeyString(modelKeyOf(model))]));
    const providers = [...new Set([...cards.values()].map(card => card.key.provider))] as Model['provider'][];
    await Promise.all(providers.filter(provider => this.providers[provider]).map(provider => this.models.refreshCliVersion(provider)));
    const login = new Map(await Promise.all(providers.filter(provider => this.providers[provider])
      .map(async provider => [provider, await this.models.loggedIn(provider)] as const)));
    const now = Date.now();
    // A provider whose CLI is signed out offers nothing to route to, so its cards stay hidden until sign-in.
    const models = [...cards.values()].filter(({ key }) => login.get(key.provider as Model['provider']) !== false).map(({ key, models }) => {
      const id = modelKeyString(key);
      const own = (entry: ModelKey) => entry.provider === key.provider && entry.model === key.model;
      const primary = models.find(model => !model.account) ?? models[0];
      const cost = primary && this.models.routingCost(primary, costFactors);
      const adapter = this.providers[key.provider]?.capabilities;
      const version = this.models.cliVersionOf(key.provider as Model['provider']);
      const modelItems = items.filter(own);
      const approved = (kind: string) => modelItems.find(item => item.kind === kind && item.status === 'approved');
      const vision = approved('vision');
      const context = approved('context_tokens');
      const at = researched.get(id) ?? null;
      const byTask = measured.filter(own).map(row => {
        const enough = Number(row.measuredRuns) >= cheatSheetLimits.measuredMinRuns;
        return {
          taskType: row.taskType, runs: Number(row.runs), measuredRuns: Number(row.measuredRuns), enoughData: enough,
          ok: Number(row.ok), escalated: Number(row.escalated), failed: Number(row.failed), rateLimited: Number(row.rateLimited),
          avgTokens: enough && row.avgTokens !== null ? Math.round(Number(row.avgTokens)) : null,
        };
      });
      return {
        provider: key.provider, model: key.model, name: primary?.name ?? key.model, offered: models.length > 0, blocked: blocked.has(id),
        catalogIds: models.map(model => model.id), accounts: models.map(model => model.account ?? 'default'),
        cliVersion: version, loggedIn: login.get(key.provider as Model['provider']) ?? null,
        canOrchestrate: adapter?.canOrchestrate ?? false,
        adapter: adapter ? { nativeFiles: adapter.nativeFiles, nativeSubagents: adapter.nativeSubagents, compact: adapter.compact, image: adapter.image, audio: adapter.audio, webSearch: adapter.webSearch } : null,
        cost: {
          relativeCost: cost?.value ?? null, creditMultiplier: (primary && this.models.creditMultiplier(primary)) ?? null,
          ...(cost ? { basis: cost.basis, cases: cost.cases } : {}),
        },
        vision: vision ? { value: vision.text === 'yes', source: vision.author } : null,
        contextTokens: context ? { value: Number(context.text), source: context.author } : primary?.context_tokens ? { value: primary.context_tokens, source: 'discovery' as const } : null,
        items: modelItems.map(item => ({ id: item.id, kind: item.kind, text: item.text, sourceUrl: item.source_url, label: item.label, author: item.author, status: item.status, createdAt: item.created_at, reviewedAt: item.reviewed_at })),
        notes: notes.filter(own).map(note => ({
          id: note.id, kind: note.kind, text: note.text, author: note.author, status: note.status, scope: note.scope,
          scopeMissing: note.scope !== null && missingProjects.has(note.scope), sourceChat: note.source_chat, sourcePrompt: note.source_prompt,
          cliVersion: note.cli_version, outdated: Boolean(note.cli_version && version && note.cli_version !== version),
          edited: Boolean(note.edited), createdAt: note.created_at, reviewedAt: note.reviewed_at,
        })),
        evaluation: evaluationSummary(evaluations.filter(row => idToKey.get(row.modelId) === id)),
        measured: { windowDays: cheatSheetLimits.measuredDays, minRuns: cheatSheetLimits.measuredMinRuns, byTask, rateLimitHits: byTask.reduce((sum, row) => sum + row.rateLimited, 0) },
        routing: routing.filter(entry => idToKey.get(entry.model) === id).slice(0, cheatSheetLimits.routingPerModel)
          .map(entry => ({ at: entry.at, promptId: entry.promptId, reason: entry.reason, status: entry.status })),
        researchedAt: at,
        researchDue: models.length > 0 && !blocked.has(id) && (at === null || now - at >= cheatSheetLimits.researchDueMs),
      };
    }).sort((a, b) => Number(b.offered) - Number(a.offered) || a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
    const last = this.research.running ?? this.cheatSheet.lastResearch();
    const orchestrator = this.config.models.find(model => model.id === this.models.orchestratorModel);
    const researchBlocked = orchestrator && this.quota.blocking(orchestrator).length ? `${orchestrator.provider} is above the quota switch threshold or rate-limited` : null;
    return {
      generatedAt: now, projects,
      pendingCount: models.filter(model => !model.blocked)
        .reduce((sum, model) => sum + [...model.items, ...model.notes].filter(entry => entry.status === 'pending').length, 0),
      prompting: { pendingCount: this.prompting.pendingCount(), dueGuides: this.prompting.dueProviders(this.research.guideProviders()).length },
      limits: { notesPerModel: cheatSheetLimits.notesPerModel, promptChars: cheatSheetLimits.promptChars, researchDueDays: cheatSheetLimits.researchDueMs / 86_400_000 },
      research: {
        dueModels: models.filter(model => model.researchDue).length, running: Boolean(this.research.running),
        automatic: this.config.auto_model_research,
        blockedReason: researchBlocked, lastRun: last ? { startedAt: last.startedAt, finishedAt: last.finishedAt ?? null, status: last.status, models: last.models.length, error: last.error ?? null } : null,
      },
      models,
    };
  }

  promptingView() {
    const now = Date.now();
    const toVersion = (row: GuideRow | undefined) => row ? {
      id: row.id, version: row.version!, text: row.text, author: row.author, reason: row.reason, sourceUrls: JSON.parse(row.source_urls) as string[],
      createdAt: row.created_at, reviewedAt: row.reviewed_at,
    } : null;
    const stats = this.prompting.stats();
    const statsFor = (kind: string, target: string) => stats.filter(entry => entry.targetKind === kind && entry.target === target)
      .sort((a, b) => b.version - a.version).map(({ targetKind: _kind, target: _target, ...rest }) => rest);
    const researched = this.prompting.researchedAt();
    const offered = new Map<string, { model: string; name: string; catalogIds: string[] }>();
    for (const model of this.config.models) {
      if (!this.providers[model.provider]) continue;
      const key = `${model.provider}/${model.model}`;
      const entry = offered.get(key) ?? { model: model.model, name: model.name ?? model.model, catalogIds: [] };
      entry.catalogIds.push(model.id);
      if (!model.account && model.name) entry.name = model.name;
      offered.set(key, entry);
    }
    const additions = new Map(this.prompting.allActive().filter(row => row.target_kind === 'model').map(row => [row.target, row]));
    const providers = [...new Set([...this.research.guideProviders(), ...[...additions.keys()].map(key => key.split('/')[0])])].map(provider => {
      const target: GuideTarget = { kind: 'provider', provider: provider as Model['provider'] };
      const keys = new Set([...offered.keys(), ...additions.keys()].filter(key => key.startsWith(`${provider}/`)));
      const at = researched.get(provider) ?? null;
      return {
        provider, offered: Boolean(this.providers[provider]), guide: toVersion(this.prompting.active(target)), hasDefault: this.prompting.defaultText(target) !== undefined,
        stats: statsFor('provider', provider), researchedAt: at, researchDue: Boolean(this.providers[provider]) && (at === null || now - at >= promptingLimits.researchDueMs),
        models: [...keys].sort().map(key => {
          const model = key.slice(provider.length + 1), entry = offered.get(key);
          return { model, name: entry?.name ?? model, catalogIds: entry?.catalogIds ?? [], offered: Boolean(entry), addition: toVersion(additions.get(key)), stats: statsFor('model', key) };
        }),
      };
    });
    const pending = this.prompting.pending().map(row => {
      const target = targetOf(row.target_kind, row.target), current = this.prompting.active(target);
      return {
        id: row.id, target, author: row.author, mode: row.mode, text: row.text, reason: row.reason, sourceUrls: JSON.parse(row.source_urls) as string[],
        sourceChat: row.source_chat, sourcePrompt: row.source_prompt, sourceWorker: row.source_worker, createdAt: row.created_at,
        baseVersion: row.base_version, currentVersion: current?.version ?? null, stale: (current?.version ?? null) !== row.base_version,
        proposedText: this.prompting.proposedText(row), diff: lineDiff(current?.text ?? '', this.prompting.proposedText(row)),
      };
    });
    return {
      generatedAt: now, pendingCount: pending.length,
      limits: { ...promptingLimits, researchDueDays: promptingLimits.researchDueMs / 86_400_000 },
      providers,
      instructions: instructionNames.map(name => ({ name, guide: toVersion(this.prompting.active({ kind: 'instructions', name })), hasDefault: true, stats: statsFor('instructions', name) })),
      boundaries: this.prompting.boundaries(),
      pending,
      projects: this.cheatSheet.projects().map(project => project.path),
      research: { dueGuides: providers.filter(provider => provider.researchDue).length, running: Boolean(this.research.running) },
    };
  }
  promptGuideVersions(raw: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, 'target must be JSON'); }
    const target = guideTarget.parse(parsed);
    return this.prompting.versions(target).map(row => ({
      id: row.id, version: row.version!, text: row.text, author: row.author, status: row.status, reason: row.reason,
      sourceUrls: JSON.parse(row.source_urls) as string[], createdAt: row.created_at, reviewedAt: row.reviewed_at,
    }));
  }
  applyPromptingAction(raw: unknown): unknown {
    const action = promptingAction.parse(raw);
    const done = (row: GuideRow) => ({ ok: true, id: row.id, version: row.version });
    switch (action.action) {
      case 'guide.save': return done(this.prompting.save(action.target, action.text, action.baseVersion));
      case 'guide.revert': return done(this.prompting.revert(action.id));
      case 'guide.reset': return done(this.prompting.reset(action.target));
      case 'guide.clear': this.prompting.clear(action.target); return { ok: true };
      case 'proposal.approve': return done(this.prompting.approve(action.id, action.text));
      case 'proposal.dismiss': this.prompting.dismiss(action.id); return { ok: true };
    }
  }

  async applyCheatSheetAction(raw: unknown): Promise<unknown> {
    const action: CheatSheetAction = cheatSheetAction.parse(raw);
    const sheet = this.cheatSheet;
    switch (action.action) {
      case 'note.create':
        return sheet.createNote({ provider: action.provider, model: action.model, kind: action.kind, text: action.text, author: 'user', status: 'approved', scope: action.scope, source_chat: null, source_prompt: null, cli_version: this.models.cliVersionOf(action.provider) });
      case 'note.update':
        // Re-confirming an approved note records it against the CLI version in use now.
        if (action.status === 'approved') this.store.db.prepare('UPDATE model_notes SET cli_version=? WHERE id=?').run(this.models.cliVersionOf(sheet.note(action.id).provider as Model['provider']), action.id);
        sheet.updateNote(action.id, action);
        return { ok: true };
      case 'note.delete': sheet.deleteNote(action.id); return { ok: true };
      case 'item.create':
        return sheet.createItem({ provider: action.provider, model: action.model, kind: action.kind, text: action.text, source_url: action.sourceUrl, label: action.label, author: 'user', status: 'approved', source_prompt: null });
      case 'item.update': sheet.updateItem(action.id, action); return { ok: true };
      case 'item.delete': sheet.deleteItem(action.id); return { ok: true };
      case 'copy': return sheet.copy(action.from, action.to);
      case 'research.start': return await this.host.startResearch(action.model);
      case 'model.block': sheet.setBlocked({ provider: action.provider, model: action.model }, action.blocked); return { ok: true };
    }
  }

}
