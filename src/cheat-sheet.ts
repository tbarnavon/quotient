import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { HttpError } from './http.js';
import { notCompared, type EvaluationCostFactor, type Store } from './store.js';

export const noteKinds = ['failure', 'strength', 'quirk', 'cost'] as const;
export const itemKinds = ['strength', 'weakness', 'vision', 'context_tokens'] as const;
export const reviewStatuses = ['pending', 'approved', 'dismissed'] as const;
export const itemLabels = ['provisional', 'evaluated'] as const;
export const cheatSheetLimits = {
  notesPerModel: 5,
  promptChars: 4000,
  proposalsPerPrompt: 3,
  pendingNotes: 50,
  pendingItems: 200,
  itemsPerProposal: 20,
  measuredDays: 30,
  measuredMinRuns: 3,
  routingPerModel: 10,
  researchDueMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export type ModelKey = { provider: string; model: string };
type ReviewStatus = typeof reviewStatuses[number];
export type ModelNote = {
  id: string; provider: string; model: string; kind: typeof noteKinds[number]; text: string;
  author: 'orchestrator' | 'user'; status: ReviewStatus; scope: string | null;
  source_chat: string | null; source_prompt: string | null; cli_version: string | null;
  edited: number; created_at: number; reviewed_at: number | null;
};
export type ProfileItem = {
  id: string; provider: string; model: string; kind: typeof itemKinds[number]; text: string;
  source_url: string | null; label: typeof itemLabels[number]; author: 'research' | 'user';
  status: ReviewStatus; source_prompt: string | null; created_at: number; reviewed_at: number | null;
};

const nativeModel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/);
const providerName = z.enum(['claude', 'codex', 'qoder', 'kimi']);
const modelKey = z.object({ provider: providerName, model: nativeModel }).strict();
const noteText = z.string().trim().min(1).max(500);
const itemText = z.string().trim().min(1).max(200);
const sourceUrl = z.url({ protocol: /^https$/ }).max(2000);
const scope = z.string().min(1).max(4096).startsWith('/').nullable();

export const cheatSheetAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('note.create'), ...modelKey.shape, kind: z.enum(noteKinds), text: noteText, scope: scope.default(null) }).strict(),
  z.object({ action: z.literal('note.update'), id: z.uuid(), kind: z.enum(noteKinds).optional(), text: noteText.optional(), status: z.enum(reviewStatuses).optional(), scope: scope.optional() }).strict(),
  z.object({ action: z.literal('note.delete'), id: z.uuid() }).strict(),
  z.object({ action: z.literal('item.create'), ...modelKey.shape, kind: z.enum(itemKinds), text: itemText, sourceUrl: sourceUrl.nullable().default(null), label: z.enum(itemLabels).default('provisional') }).strict(),
  z.object({ action: z.literal('item.update'), id: z.uuid(), text: itemText.optional(), label: z.enum(itemLabels).optional(), sourceUrl: sourceUrl.nullable().optional(), status: z.enum(reviewStatuses).optional() }).strict(),
  z.object({ action: z.literal('item.delete'), id: z.uuid() }).strict(),
  z.object({ action: z.literal('copy'), from: modelKey, to: modelKey }).strict(),
  z.object({ action: z.literal('research.start'), model: modelKey.optional() }).strict(),
  z.object({ action: z.literal('model.block'), ...modelKey.shape, blocked: z.boolean() }).strict(),
]);
export type CheatSheetAction = z.infer<typeof cheatSheetAction>;

export const proposedItem = z.object({
  kind: z.enum(itemKinds),
  text: itemText,
  source_url: sourceUrl,
}).strict();

/** Vision and context size are single values; the rest are free text. */
export function validItemValue(kind: ProfileItem['kind'], text: string): string {
  if (kind === 'vision') {
    const value = text.trim().toLowerCase();
    if (value !== 'yes' && value !== 'no') throw new HttpError(400, 'Vision must be "yes" or "no"');
    return value;
  }
  if (kind === 'context_tokens') {
    const value = Number(text.replace(/[_,\s]/g, ''));
    if (!Number.isInteger(value) || value <= 0 || value > 100_000_000) throw new HttpError(400, 'Context size must be a positive number of tokens');
    return String(value);
  }
  return text.trim();
}

// A normal-routing run with workers has a joint grade and cannot be assigned to one model.
const attributedEvaluations = `
  SELECT *, CASE WHEN mode='delegated' THEN worker ELSE orchestrator END AS modelId,
    CASE WHEN mode='delegated' THEN worker_tokens ELSE parent_tokens END AS actor_tokens,
    CASE WHEN mode='delegated' THEN worker_budget_tokens ELSE parent_budget_tokens END AS actor_budget_tokens
  FROM evaluation_samples
  WHERE (mode='delegated' AND delegations=1)
     OR (mode IN ('standalone','orchestrated') AND delegations=0)
`;

export class ModelCheatSheet {
  constructor(private store: Store) {}
  private get db() { return this.store.db; }

  notes(): ModelNote[] {
    return this.db.prepare('SELECT * FROM model_notes ORDER BY created_at DESC,rowid DESC LIMIT 5000').all() as ModelNote[];
  }
  items(): ProfileItem[] {
    return this.db.prepare('SELECT * FROM model_profile_items ORDER BY created_at DESC,rowid DESC LIMIT 5000').all() as ProfileItem[];
  }
  note(id: string): ModelNote {
    const note = this.db.prepare('SELECT * FROM model_notes WHERE id=?').get(id) as ModelNote | undefined;
    if (!note) throw new HttpError(404, 'Unknown note');
    return note;
  }
  item(id: string): ProfileItem {
    const item = this.db.prepare('SELECT * FROM model_profile_items WHERE id=?').get(id) as ProfileItem | undefined;
    if (!item) throw new HttpError(404, 'Unknown cheat-sheet item');
    return item;
  }
  /** Models the operator blocked: the orchestrator cannot start workers on them. Keys are modelKeyString values. */
  blocked(): Set<string> {
    const value = this.db.prepare("SELECT value FROM server_preferences WHERE key='blocked_models'").get()?.value;
    const keys: unknown = value ? JSON.parse(String(value)) : [];
    return new Set(Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []);
  }
  setBlocked(key: ModelKey, blocked: boolean): void {
    const keys = this.blocked();
    if (blocked) keys.add(modelKeyString(key)); else keys.delete(modelKeyString(key));
    this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('blocked_models',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify([...keys]));
  }
  pendingCount(): number {
    const row = this.db.prepare(`SELECT (SELECT COUNT(*) FROM model_notes WHERE status='pending') +
      (SELECT COUNT(*) FROM model_profile_items WHERE status='pending') AS n`).get();
    return Number(row?.n ?? 0);
  }

  createNote(note: Omit<ModelNote, 'id' | 'edited' | 'created_at' | 'reviewed_at'>): ModelNote {
    const now = Date.now();
    const created: ModelNote = { ...note, id: randomUUID(), edited: 0, created_at: now, reviewed_at: note.status === 'pending' ? null : now };
    this.db.prepare(`INSERT INTO model_notes(id,provider,model,kind,text,author,status,scope,source_chat,source_prompt,cli_version,edited,created_at,reviewed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(created.id, created.provider, created.model, created.kind, created.text, created.author,
      created.status, created.scope, created.source_chat, created.source_prompt, created.cli_version, 0, now, created.reviewed_at);
    return created;
  }
  /** Records an orchestrator note as pending, within the per-prompt and pending limits. */
  proposeNote(note: Omit<ModelNote, 'id' | 'edited' | 'created_at' | 'reviewed_at' | 'status' | 'author'>, proposedThisPrompt: number): { recorded: boolean; reason?: string; id?: string } {
    if (proposedThisPrompt >= cheatSheetLimits.proposalsPerPrompt) throw new HttpError(409, `At most ${cheatSheetLimits.proposalsPerPrompt} notes can be proposed per prompt`);
    const duplicate = this.db.prepare(`SELECT id FROM model_notes WHERE status='pending' AND provider=? AND model=? AND text=? AND scope IS ?`)
      .get(note.provider, note.model, note.text, note.scope);
    if (duplicate) return { recorded: false, reason: 'An identical note is already waiting for review', id: String(duplicate.id) };
    const pending = Number(this.db.prepare("SELECT COUNT(*) AS n FROM model_notes WHERE status='pending'").get()?.n ?? 0);
    if (pending >= cheatSheetLimits.pendingNotes) throw new HttpError(409, 'Too many notes are waiting for review; the operator must review them first');
    return { recorded: true, id: this.createNote({ ...note, author: 'orchestrator', status: 'pending' }).id };
  }
  updateNote(id: string, patch: { kind?: ModelNote['kind']; text?: string; status?: ReviewStatus; scope?: string | null }): void {
    const note = this.note(id);
    const edited = (patch.text !== undefined && patch.text !== note.text) || (patch.kind !== undefined && patch.kind !== note.kind);
    const status = patch.status ?? note.status;
    const reviewed = patch.status !== undefined && patch.status !== note.status ? (status === 'pending' ? null : Date.now()) : note.reviewed_at;
    this.db.prepare('UPDATE model_notes SET kind=?,text=?,status=?,scope=?,edited=?,reviewed_at=? WHERE id=?').run(
      patch.kind ?? note.kind, patch.text ?? note.text, status, patch.scope === undefined ? note.scope : patch.scope,
      Number(note.edited || edited), reviewed, id);
  }
  deleteNote(id: string): void { this.note(id); this.db.prepare('DELETE FROM model_notes WHERE id=?').run(id); }

  createItem(item: Omit<ProfileItem, 'id' | 'created_at' | 'reviewed_at'>): ProfileItem {
    const now = Date.now();
    const created: ProfileItem = { ...item, text: validItemValue(item.kind, item.text), id: randomUUID(), created_at: now, reviewed_at: item.status === 'pending' ? null : now };
    this.db.prepare(`INSERT INTO model_profile_items(id,provider,model,kind,text,source_url,label,author,status,source_prompt,created_at,reviewed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(created.id, created.provider, created.model, created.kind, created.text, created.source_url,
      created.label, created.author, created.status, created.source_prompt, now, created.reviewed_at);
    if (created.status === 'approved') this.supersede(created);
    return created;
  }
  /** Records research findings as pending, skipping ones already waiting for review. */
  proposeItems(key: ModelKey, items: z.infer<typeof proposedItem>[], prompt: string): { recorded: number; skipped: number } {
    const pending = Number(this.db.prepare("SELECT COUNT(*) AS n FROM model_profile_items WHERE status='pending'").get()?.n ?? 0);
    if (pending + items.length > cheatSheetLimits.pendingItems) throw new HttpError(409, 'Too many findings are waiting for review; the operator must review them first');
    let recorded = 0, skipped = 0;
    for (const item of items) {
      const text = validItemValue(item.kind, item.text);
      const duplicate = this.db.prepare(`SELECT 1 FROM model_profile_items WHERE provider=? AND model=? AND kind=? AND text=? AND status IN ('pending','approved')`)
        .get(key.provider, key.model, item.kind, text);
      if (duplicate) { skipped++; continue; }
      this.createItem({ ...key, kind: item.kind, text, source_url: item.source_url, label: 'provisional', author: 'research', status: 'pending', source_prompt: prompt });
      recorded++;
    }
    return { recorded, skipped };
  }
  updateItem(id: string, patch: { text?: string; label?: ProfileItem['label']; sourceUrl?: string | null; status?: ReviewStatus }): void {
    const item = this.item(id);
    const status = patch.status ?? item.status;
    const reviewed = patch.status !== undefined && patch.status !== item.status ? (status === 'pending' ? null : Date.now()) : item.reviewed_at;
    const text = patch.text === undefined ? item.text : validItemValue(item.kind, patch.text);
    this.db.prepare('UPDATE model_profile_items SET text=?,label=?,source_url=?,status=?,reviewed_at=? WHERE id=?').run(
      text, patch.label ?? item.label, patch.sourceUrl === undefined ? item.source_url : patch.sourceUrl, status, reviewed, id);
    if (status === 'approved') this.supersede({ ...item, text, status });
  }
  deleteItem(id: string): void { this.item(id); this.db.prepare('DELETE FROM model_profile_items WHERE id=?').run(id); }
  /** Vision and context size hold one approved value; approving a new one dismisses the old. */
  private supersede(item: ProfileItem): void {
    if (item.kind !== 'vision' && item.kind !== 'context_tokens') return;
    this.db.prepare(`UPDATE model_profile_items SET status='dismissed',reviewed_at=? WHERE provider=? AND model=? AND kind=? AND status='approved' AND id<>?`)
      .run(Date.now(), item.provider, item.model, item.kind, item.id);
  }

  /** Copies notes and profile items to another model as pending, so a new version starts from what was known. */
  copy(from: ModelKey, to: ModelKey): { notes: number; items: number } {
    if (from.provider === to.provider && from.model === to.model) throw new HttpError(400, 'Choose a different model to copy to');
    let notes = 0, items = 0;
    this.db.exec('BEGIN');
    try {
      for (const note of this.notes().filter(n => n.provider === from.provider && n.model === from.model && n.status !== 'dismissed')) {
        const exists = this.db.prepare('SELECT 1 FROM model_notes WHERE provider=? AND model=? AND text=? AND scope IS ?').get(to.provider, to.model, note.text, note.scope);
        if (exists) continue;
        this.createNote({ ...to, kind: note.kind, text: note.text, author: note.author, status: 'pending', scope: note.scope, source_chat: note.source_chat, source_prompt: note.source_prompt, cli_version: null });
        notes++;
      }
      for (const item of this.items().filter(i => i.provider === from.provider && i.model === from.model && i.status !== 'dismissed')) {
        const exists = this.db.prepare('SELECT 1 FROM model_profile_items WHERE provider=? AND model=? AND kind=? AND text=?').get(to.provider, to.model, item.kind, item.text);
        if (exists) continue;
        this.createItem({ ...to, kind: item.kind, text: item.text, source_url: item.source_url, label: item.label, author: item.author, status: 'pending', source_prompt: item.source_prompt });
        items++;
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return { notes, items };
  }

  researchedAt(): Map<string, number> {
    return new Map(this.db.prepare('SELECT provider,model,researched_at FROM model_research').all()
      .map(row => [`${row.provider}\u0000${row.model}`, Number(row.researched_at)]));
  }
  markResearched(keys: ModelKey[], at = Date.now()): void {
    const statement = this.db.prepare(`INSERT INTO model_research(provider,model,researched_at) VALUES(?,?,?)
      ON CONFLICT(provider,model) DO UPDATE SET researched_at=excluded.researched_at`);
    for (const key of keys) statement.run(key.provider, key.model, at);
  }
  automaticResearchDue(now: number): boolean {
    const row = this.db.prepare("SELECT value FROM server_preferences WHERE key='automatic_model_research_started_at'").get();
    return !row || now - Number(row.value) >= cheatSheetLimits.researchDueMs;
  }
  claimAutomaticResearch(now: number): boolean {
    const result = this.db.prepare(`INSERT INTO server_preferences(key,value) VALUES('automatic_model_research_started_at',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(server_preferences.value AS INTEGER)<=?`)
      .run(String(now), now - cheatSheetLimits.researchDueMs);
    return result.changes === 1;
  }
  lastResearch(): ResearchRun | undefined {
    const value = this.db.prepare("SELECT value FROM server_preferences WHERE key='model_research_run'").get()?.value;
    try { return typeof value === 'string' ? JSON.parse(value) as ResearchRun : undefined; } catch { return undefined; }
  }
  saveResearch(run: ResearchRun): void {
    this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('model_research_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(run));
  }

  evaluations() {
    return this.db.prepare(`WITH attributed AS (${attributedEvaluations}), samples AS (
        SELECT *, CASE WHEN status='ok' AND quality='passed' AND fully_measured=1 AND actor_tokens>0
          THEN actor_tokens END AS successful_tokens
        FROM attributed WHERE modelId IS NOT NULL
      )
      SELECT modelId, size, COUNT(*) AS samples,
        SUM(quality IN ('passed','failed')) AS gradedSamples, SUM(quality='passed') AS passed,
        COUNT(successful_tokens) AS measuredSamples,
        SUM(successful_tokens) AS measuredTokens, AVG(duration_ms) AS averageDurationMs
      FROM samples GROUP BY modelId,size
      ORDER BY CASE size WHEN 'small' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END`).all() as {
        modelId: string; size: 'small' | 'medium' | 'large'; samples: number; gradedSamples: number;
        passed: number; measuredSamples: number; measuredTokens: number | null; averageDurationMs: number;
      }[];
  }

  evaluationCostFactors(catalog: readonly (ModelKey & { id: string })[]): Map<string, EvaluationCostFactor> {
    const ids = new Map(catalog.map(model => [model.id, modelKeyString(model)]));
    const byModel = new Map<string, Map<string, { tokens: number; solved: number; measured: boolean }>>();
    const rows = this.db.prepare(`WITH attributed AS (${attributedEvaluations})
      SELECT modelId, case_id, SUM(actor_budget_tokens) AS tokens,
        SUM(status='ok' AND quality='passed' AND fully_measured=1 AND actor_budget_tokens>0) AS solved,
        MIN(fully_measured) AS measured
      FROM attributed WHERE actor_budget_tokens IS NOT NULL GROUP BY modelId,case_id`).all();
    for (const row of rows) {
      const key = ids.get(String(row.modelId));
      if (key === undefined) continue;
      const cases = byModel.get(key) ?? new Map();
      const caseId = String(row.case_id);
      const entry = cases.get(caseId) ?? { tokens: 0, solved: 0, measured: true };
      entry.tokens += Number(row.tokens);
      entry.solved += Number(row.solved);
      entry.measured &&= row.measured === 1;
      cases.set(caseId, entry);
      byModel.set(key, cases);
    }
    const comparable = [...byModel].flatMap(([key, cases]) => {
      const solved = new Map([...cases].flatMap(([id, entry]) =>
        entry.measured && entry.solved > 0 ? [[id, entry.tokens / entry.solved] as const] : []));
      return solved.size >= 3 ? [{ key, solved }] : [];
    });
    if (comparable.length < 2) return new Map();
    const caseIds = [...new Set(comparable.flatMap(model => [...model.solved.keys()]))].sort();
    const cohorts = new Map<string, { models: typeof comparable; cases: string[] }>();
    // Every eligible comparison shares at least one triple of cases. Models with disjoint
    // evidence must not prevent a comparison between models that solved the same cases.
    for (let first = 0; first < caseIds.length - 2; first++) {
      for (let second = first + 1; second < caseIds.length - 1; second++) {
        const pair = comparable.filter(({ solved }) => solved.has(caseIds[first]) && solved.has(caseIds[second]));
        if (pair.length < 2) continue;
        for (const third of caseIds.slice(second + 1)) {
          const models = pair.filter(({ solved }) => solved.has(third));
          if (models.length < 2) continue;
          const signature = JSON.stringify(models.map(model => model.key));
          if (cohorts.has(signature)) continue;
          const cases = caseIds.filter(id => models.every(({ solved }) => solved.has(id)));
          cohorts.set(signature, { models, cases });
        }
      }
    }
    const ranked = [...cohorts.values()].sort((a, b) => b.cases.length - a.cases.length || b.models.length - a.models.length);
    const factors = new Map<string, EvaluationCostFactor>();
    for (const { models, cases } of ranked) {
      const averages = models.map(({ key, solved }) => ({
        key, tokens: cases.reduce((sum, id) => sum + solved.get(id)!, 0) / cases.length,
      }));
      const baseline = averages.reduce((sum, model) => sum + model.tokens, 0) / averages.length;
      for (const { key, tokens } of averages) {
        if (!factors.has(key)) factors.set(key, { factor: tokens / baseline, cases: cases.length });
      }
    }
    return factors;
  }

  measured(now = Date.now()) {
    const from = now - cheatSheetLimits.measuredDays * 24 * 60 * 60 * 1000;
    return this.db.prepare(`SELECT v.cli AS provider,v.model,v.task_type AS taskType,COUNT(*) AS runs,
        SUM(v.status='ok') AS ok,
        SUM(v.status LIKE 'escalated%') AS escalated,
        SUM(v.status NOT IN ('ok','cancelled','interrupted','quota_hit','running') AND v.status NOT LIKE 'escalated%') AS failed,
        SUM(v.status='quota_hit') AS rateLimited,
        SUM(c.estimated=0) AS measuredRuns,
        AVG(CASE WHEN c.estimated=0 AND v.status='ok' THEN c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens END) AS avgTokens
      FROM conversations v JOIN calls c ON c.conversation_id=v.id
      WHERE v.created_at>=? AND v.role NOT IN ('handoff','judge') AND ${notCompared} GROUP BY v.cli,v.model,v.task_type LIMIT 2000`).all(from) as {
        provider: string; model: string; taskType: string; runs: number; ok: number; escalated: number;
        failed: number; rateLimited: number; measuredRuns: number; avgTokens: number | null;
      }[];
  }

  /** The newest worker routing reasons from finished Orchestrator runs. */
  routing(): { at: number; promptId: string; model: string; provider: string; reason: string; status: string }[] {
    const rows = this.db.prepare(`SELECT ts,payload FROM events WHERE json_extract(payload,'$.type')='orchestrator_summary'
      ORDER BY id DESC LIMIT 300`).all();
    return rows.flatMap(row => {
      const event = JSON.parse(String(row.payload)) as { promptId?: string; summary?: { workers?: { model?: string; provider?: string; reason?: string; status?: string }[] } };
      return (event.summary?.workers ?? []).flatMap(worker => typeof worker.model === 'string' && typeof worker.provider === 'string' && worker.reason
        ? [{ at: Number(row.ts), promptId: String(event.promptId ?? ''), model: worker.model, provider: worker.provider, reason: worker.reason.slice(0, 500), status: String(worker.status ?? '') }]
        : []);
    });
  }

  projects(): { path: string; name: string; missing: boolean }[] {
    const paths = new Set([
      ...this.db.prepare("SELECT DISTINCT workspace FROM chats WHERE workspace_kind='project' ORDER BY workspace LIMIT 500").all().map(row => String(row.workspace)),
      ...this.db.prepare('SELECT DISTINCT scope FROM model_notes WHERE scope IS NOT NULL LIMIT 500').all().map(row => String(row.scope)),
    ]);
    return [...paths].sort().map(path => ({ path, name: basename(path) || path, missing: !existsSync(path) }));
  }

  /**
   * Approved cheat-sheet data for the orchestrator's model catalog. Pending and dismissed entries never
   * reach a model, and project notes reach only chats in that project.
   */
  promptContext(keys: ModelKey[], workspace: string | null): Map<string, PromptCheatSheet> {
    const context = new Map<string, PromptCheatSheet>();
    const wanted = new Set(keys.map(key => `${key.provider}\u0000${key.model}`));
    const items = this.db.prepare("SELECT * FROM model_profile_items WHERE status='approved' ORDER BY reviewed_at DESC,rowid DESC LIMIT 2000").all() as ProfileItem[];
    const notes = this.db.prepare("SELECT * FROM model_notes WHERE status='approved' AND (scope IS NULL OR scope IS ?) ORDER BY reviewed_at DESC,rowid DESC LIMIT 2000").all(workspace) as ModelNote[];
    const entry = (provider: string, model: string) => {
      const key = `${provider}\u0000${model}`;
      if (!wanted.has(key)) return undefined;
      let value = context.get(key);
      if (!value) { value = {}; context.set(key, value); }
      return value;
    };
    let remaining: number = cheatSheetLimits.promptChars;
    const spend = (text: string) => {
      if (text.length > remaining) return false;
      remaining -= text.length;
      return true;
    };
    for (const item of items) {
      const value = entry(item.provider, item.model);
      if (!value) continue;
      if (item.kind === 'vision') { value.vision ??= item.text === 'yes'; continue; }
      if (item.kind === 'context_tokens') { value.context_tokens ??= Number(item.text); continue; }
      if (!spend(item.text)) continue;
      const list = item.kind === 'strength' ? (value.strengths ??= []) : (value.weaknesses ??= []);
      list.push(item.text);
    }
    for (const note of notes) {
      const value = entry(note.provider, note.model);
      if (!value || (value.notes?.length ?? 0) >= cheatSheetLimits.notesPerModel || !spend(note.text)) continue;
      (value.notes ??= []).push({ kind: note.kind, text: note.text, ...(note.scope ? { project: true } : {}) });
    }
    return context;
  }
}

export function evaluationSummary(rows: ReturnType<ModelCheatSheet['evaluations']>) {
  if (!rows.length) return undefined;
  const summarize = (group: typeof rows) => {
    const samples = group.reduce((sum, row) => sum + row.samples, 0);
    const gradedSamples = group.reduce((sum, row) => sum + row.gradedSamples, 0);
    const passed = group.reduce((sum, row) => sum + row.passed, 0);
    const measuredSamples = group.reduce((sum, row) => sum + row.measuredSamples, 0);
    return {
      samples, gradedSamples, passed,
      averageTokens: measuredSamples >= cheatSheetLimits.measuredMinRuns
        ? group.reduce((sum, row) => sum + (row.measuredTokens ?? 0), 0) / measuredSamples : null,
      averageDurationMs: group.reduce((sum, row) => sum + row.averageDurationMs * row.samples, 0) / samples,
    };
  };
  const sizes = [...new Set(rows.map(row => row.size))];
  return { ...summarize(rows), bySize: sizes.map(size => ({ size, ...summarize(rows.filter(row => row.size === size)) })) };
}

export type PromptCheatSheet = {
  strengths?: string[]; weaknesses?: string[]; vision?: boolean; context_tokens?: number;
  notes?: { kind: string; text: string; project?: true }[];
};
export type ResearchRun = {
  id: string; chatId: string; startedAt: number; finishedAt?: number; status: string;
  models: ModelKey[]; promptId?: string; error?: string;
};
export const modelKeyOf = (model: { provider: string; model: string }): ModelKey => ({ provider: model.provider, model: model.model });
export const modelKeyString = (key: ModelKey) => `${key.provider}\u0000${key.model}`;
