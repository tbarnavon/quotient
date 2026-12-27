import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from './http.js';
import type { Store } from './store.js';

/**
 * Prompting guides: how the orchestrator writes briefs for each provider and model, plus its own
 * editable instruction files. Versions live in the database; the files under knowledge/ are only
 * the seed and the "reset to default" text. boundaries.md and models.md stay read-only files.
 */
export const instructionNames = ['rewrite', 'delegate', 'routing'] as const;
export type InstructionName = typeof instructionNames[number];
export const guideKinds = ['provider', 'model', 'instructions'] as const;
export type GuideKind = typeof guideKinds[number];
export const promptingLimits = {
  providerChars: 8000,
  modelChars: 2000,
  instructionChars: 16000,
  /** Guides of worker models given to the orchestrator; model additions are cut first. */
  promptChars: 12000,
  additionChars: 500,
  proposalsPerPrompt: 2,
  pendingProposals: 20,
  researchDueMs: 7 * 24 * 60 * 60 * 1000,
  minRuns: 3,
  briefsKept: 1000,
  briefDays: 90,
  briefChars: 16000,
  versionsShown: 50,
} as const;

/** Seed files for provider guides. A provider without one starts with no guide. */
export const providerGuideFiles: Record<string, string> = { claude: 'guides/anthropic.md', codex: 'guides/openai.md', qoder: 'guides/qoder.md', kimi: 'guides/kimi.md' };
const instructionFiles: Record<InstructionName, string> = { rewrite: 'orchestrator/rewrite.md', delegate: 'orchestrator/delegate.md', routing: 'orchestrator/routing.md' };

const nativeModel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/);
const providerName = z.enum(['claude', 'codex', 'qoder', 'kimi']);
type ProviderName = z.infer<typeof providerName>;
export const guideTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('provider'), provider: providerName }).strict(),
  z.object({ kind: z.literal('model'), provider: providerName, model: nativeModel }).strict(),
  z.object({ kind: z.literal('instructions'), name: z.enum(instructionNames) }).strict(),
]);
export type GuideTarget = z.infer<typeof guideTarget>;
const guideText = z.string().max(promptingLimits.instructionChars);
const sourceUrl = z.url({ protocol: /^https$/ }).max(2000);

export const promptingAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('guide.save'), target: guideTarget, text: guideText, baseVersion: z.number().int().positive().nullable() }).strict(),
  z.object({ action: z.literal('guide.revert'), id: z.uuid() }).strict(),
  z.object({ action: z.literal('guide.reset'), target: guideTarget }).strict(),
  z.object({ action: z.literal('guide.clear'), target: guideTarget }).strict(),
  z.object({ action: z.literal('proposal.approve'), id: z.uuid(), text: guideText.optional() }).strict(),
  z.object({ action: z.literal('proposal.dismiss'), id: z.uuid() }).strict(),
]);
export type PromptingAction = z.infer<typeof promptingAction>;

export const proposedGuide = z.object({
  provider: providerName,
  model: z.string().min(1).max(200).optional(),
  text: z.string().trim().min(1).max(promptingLimits.providerChars),
  source_urls: z.array(sourceUrl).min(1).max(5),
}).strict();
export const proposedGuideChange = z.object({
  provider: providerName.optional(),
  model: z.string().min(1).max(200).optional(),
  addition: z.string().trim().min(1).max(promptingLimits.additionChars),
  reason: z.string().trim().min(1).max(500),
  worker_id: z.uuid().optional(),
}).strict().refine(value => Boolean(value.provider) !== Boolean(value.model), 'Give either provider or model');

export type GuideRow = {
  id: string; target_kind: GuideKind; target: string; version: number | null; text: string;
  author: 'seed' | 'user' | 'research' | 'orchestrator'; status: 'pending' | 'active' | 'superseded' | 'dismissed';
  base_version: number | null; mode: 'replace' | 'append'; reason: string | null; source_urls: string;
  source_chat: string | null; source_prompt: string | null; source_worker: string | null;
  created_at: number; reviewed_at: number | null;
};
export type GuideVersions = { provider: number | null; model: number | null; rewrite: number | null; delegate: number | null; routing: number | null };
export type BriefRow = {
  worker_id: string; prompt_id: string; chat_id: string; project: string | null; provider: string; model: string; model_id: string;
  task_type: string; task: string; context: string; reason: string | null; guide_versions: string; outcome: string | null;
  failures: number | null; tokens: number | null; created_at: number; finished_at: number | null;
};
export type DiffLine = { op: ' ' | '+' | '-'; text: string };

export const targetKey = (target: GuideTarget): string =>
  target.kind === 'provider' ? target.provider : target.kind === 'model' ? `${target.provider}/${target.model}` : target.name;
export const targetOf = (kind: GuideKind, key: string): GuideTarget => {
  if (kind === 'instructions') return { kind, name: key as InstructionName };
  if (kind === 'provider') return { kind, provider: key as ProviderName };
  const slash = key.indexOf('/');
  return { kind, provider: key.slice(0, slash) as ProviderName, model: key.slice(slash + 1) };
};
const limitOf = (kind: GuideKind) => kind === 'provider' ? promptingLimits.providerChars : kind === 'model' ? promptingLimits.modelChars : promptingLimits.instructionChars;

/** Reads a knowledge file without following links, within a size bound. */
export function readKnowledgeFile(dir: string, file: string): string | undefined {
  let fd: number;
  try { fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32768) throw new Error(`Unsafe knowledge file ${file}`);
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

/** A line diff (longest common subsequence). Guide texts are small, so the quadratic table is fine. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before ? before.replace(/\n$/, '').split('\n') : [], b = after ? after.replace(/\n$/, '').split('\n') : [];
  if (a.length * b.length > 1_000_000) return [...a.map(text => ({ op: '-' as const, text })), ...b.map(text => ({ op: '+' as const, text }))];
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const lines: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push({ op: ' ', text: a[i] }); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) lines.push({ op: '-', text: a[i++] });
    else lines.push({ op: '+', text: b[j++] });
  }
  while (i < a.length) lines.push({ op: '-', text: a[i++] });
  while (j < b.length) lines.push({ op: '+', text: b[j++] });
  return lines;
}

const outcomeOf = (status: string | null): 'ok' | 'escalated' | 'failed' | 'cancelled' | null => {
  if (!status) return null;
  if (status === 'ok') return 'ok';
  if (status.startsWith('escalated')) return 'escalated';
  if (status === 'cancelled' || status === 'interrupted') return 'cancelled';
  return 'failed';
};

export class PromptingGuides {
  constructor(private store: Store, private knowledgeDir: string) { this.seed(); }
  private get db() { return this.store.db; }

  /**
   * Seeds version 1 from the files for targets that have never had a version. A default nobody edited
   * follows its file, so improved defaults reach existing installations; any other text is left alone.
   */
  private seed(): void {
    const seeds: [GuideTarget, string][] = [
      ...Object.entries(providerGuideFiles).map(([provider, file]) => [{ kind: 'provider', provider } as GuideTarget, file] as [GuideTarget, string]),
      ...instructionNames.map(name => [{ kind: 'instructions', name } as GuideTarget, instructionFiles[name]] as [GuideTarget, string]),
    ];
    for (const [target, file] of seeds) {
      const known = this.db.prepare('SELECT 1 FROM prompt_guides WHERE target_kind=? AND target=? LIMIT 1').get(target.kind, targetKey(target));
      const current = this.active(target);
      if (known && current?.author !== 'seed') continue;
      const text = readKnowledgeFile(this.knowledgeDir, file)?.trim();
      if (!text || current?.text === text) continue;
      this.insertActive(target, text, 'seed', known ? { reason: 'Updated default' } : {});
    }
  }

  defaultText(target: GuideTarget): string | undefined {
    const file = target.kind === 'provider' ? providerGuideFiles[target.provider] : target.kind === 'instructions' ? instructionFiles[target.name] : undefined;
    return file ? readKnowledgeFile(this.knowledgeDir, file)?.trim() : undefined;
  }
  boundaries(): string {
    const text = readKnowledgeFile(this.knowledgeDir, 'orchestrator/boundaries.md')?.trim();
    // The safety rules ship with the image; a stale knowledge volume or mount can hide them.
    if (!text) throw new Error(`${this.knowledgeDir}/orchestrator/boundaries.md is missing; models are not started without their safety rules`);
    return text;
  }
  models(): string { return readKnowledgeFile(this.knowledgeDir, 'models.md')?.trim() ?? ''; }

  row(id: string): GuideRow {
    const row = this.db.prepare('SELECT * FROM prompt_guides WHERE id=?').get(id) as GuideRow | undefined;
    if (!row) throw new HttpError(404, 'Unknown guide version');
    return row;
  }
  active(target: GuideTarget): GuideRow | undefined {
    return this.db.prepare("SELECT * FROM prompt_guides WHERE target_kind=? AND target=? AND status='active'").get(target.kind, targetKey(target)) as GuideRow | undefined;
  }
  allActive(): GuideRow[] { return this.db.prepare("SELECT * FROM prompt_guides WHERE status='active' ORDER BY target_kind,target").all() as GuideRow[]; }
  pending(): GuideRow[] { return this.db.prepare("SELECT * FROM prompt_guides WHERE status='pending' ORDER BY created_at DESC,rowid DESC LIMIT 200").all() as GuideRow[]; }
  pendingCount(): number { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM prompt_guides WHERE status='pending'").get()?.n ?? 0); }
  versions(target: GuideTarget): GuideRow[] {
    return this.db.prepare("SELECT * FROM prompt_guides WHERE target_kind=? AND target=? AND status IN ('active','superseded') ORDER BY version DESC LIMIT ?")
      .all(target.kind, targetKey(target), promptingLimits.versionsShown) as GuideRow[];
  }

  private checkText(target: GuideTarget, text: string): string {
    const trimmed = text.trim();
    if (trimmed.length > limitOf(target.kind)) throw new HttpError(413, `This guide is limited to ${limitOf(target.kind)} characters`);
    return trimmed;
  }
  /** Makes text the active version of a target, superseding the previous one. */
  private insertActive(target: GuideTarget, text: string, author: GuideRow['author'], extra: Partial<GuideRow>): GuideRow {
    const key = targetKey(target), now = Date.now();
    const version = Number(this.db.prepare('SELECT COALESCE(MAX(version),0) AS v FROM prompt_guides WHERE target_kind=? AND target=?').get(target.kind, key)?.v ?? 0) + 1;
    const row: GuideRow = {
      id: randomUUID(), target_kind: target.kind, target: key, version, text, author, status: 'active', base_version: null, mode: 'replace',
      reason: null, source_urls: '[]', source_chat: null, source_prompt: null, source_worker: null, created_at: now, reviewed_at: now, ...extra,
    };
    row.status = 'active'; row.version = version; row.text = text;
    this.db.exec('BEGIN');
    try {
      this.db.prepare("UPDATE prompt_guides SET status='superseded' WHERE target_kind=? AND target=? AND status='active'").run(target.kind, key);
      this.insert(row);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return row;
  }
  private insert(row: GuideRow): void {
    this.db.prepare(`INSERT INTO prompt_guides(id,target_kind,target,version,text,author,status,base_version,mode,reason,source_urls,source_chat,source_prompt,source_worker,created_at,reviewed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.target_kind, row.target, row.version, row.text, row.author, row.status, row.base_version,
      row.mode, row.reason, row.source_urls, row.source_chat, row.source_prompt, row.source_worker, row.created_at, row.reviewed_at);
  }

  /** The operator's own edit. It applies at once, unless someone else saved first. */
  save(target: GuideTarget, text: string, baseVersion: number | null): GuideRow {
    const current = this.active(target);
    if ((current?.version ?? null) !== baseVersion) throw new HttpError(409, 'This guide changed since you opened it; reload and try again');
    const checked = this.checkText(target, text);
    if (!checked) throw new HttpError(400, 'A guide cannot be empty; clear it instead');
    if (current && current.text === checked) return current;
    return this.insertActive(target, checked, 'user', {});
  }
  revert(id: string): GuideRow {
    const row = this.row(id);
    if (row.status !== 'superseded' && row.status !== 'active') throw new HttpError(409, 'Only earlier versions can be restored');
    const target = targetOf(row.target_kind, row.target);
    return this.insertActive(target, this.checkText(target, row.text), 'user', { reason: `Restored version ${row.version}` });
  }
  reset(target: GuideTarget): GuideRow {
    const text = this.defaultText(target);
    if (text === undefined) throw new HttpError(404, 'This guide has no default text');
    return this.insertActive(target, text, 'seed', { reason: 'Reset to default' });
  }
  /** Removes the active version, leaving the target without a guide. History is kept. */
  clear(target: GuideTarget): void {
    if (target.kind === 'instructions') throw new HttpError(400, 'Orchestrator instructions can be edited or reset, not removed');
    this.db.prepare("UPDATE prompt_guides SET status='superseded' WHERE target_kind=? AND target=? AND status='active'").run(target.kind, targetKey(target));
  }

  private checkPendingRoom(): void {
    if (this.pendingCount() >= promptingLimits.pendingProposals) throw new HttpError(409, 'Too many guide proposals are waiting for review; the operator must review them first');
  }
  /** A research proposal: the full text of a model guide, with its sources. */
  proposeFromResearch(target: GuideTarget, text: string, sources: string[], prompt: string): { recorded: boolean; id?: string; reason?: string } {
    if (target.kind === 'instructions') throw new HttpError(403, 'Research can only propose model guides');
    const checked = this.checkText(target, text), current = this.active(target);
    if (current?.text === checked) return { recorded: false, reason: 'The active guide already has this text' };
    if (this.db.prepare("SELECT 1 FROM prompt_guides WHERE status='pending' AND target_kind=? AND target=? AND text=?").get(target.kind, targetKey(target), checked))
      return { recorded: false, reason: 'An identical proposal is already waiting for review' };
    this.checkPendingRoom();
    const row = this.pendingRow(target, checked, 'research', 'replace', { source_urls: JSON.stringify(sources), source_prompt: prompt });
    return { recorded: true, id: row.id };
  }
  /** An orchestrator proposal: a short addition to the end of a model guide. */
  proposeAddition(target: GuideTarget, addition: string, reason: string, evidence: { chat: string; prompt: string; worker?: string }, proposedThisPrompt: number): { recorded: boolean; id?: string; reason?: string } {
    if (target.kind === 'instructions') throw new HttpError(403, 'The orchestrator can only propose model guide changes');
    if (proposedThisPrompt >= promptingLimits.proposalsPerPrompt) throw new HttpError(409, `At most ${promptingLimits.proposalsPerPrompt} guide changes can be proposed per prompt`);
    const text = addition.trim();
    if (this.db.prepare("SELECT 1 FROM prompt_guides WHERE status='pending' AND target_kind=? AND target=? AND text=?").get(target.kind, targetKey(target), text))
      return { recorded: false, reason: 'An identical proposal is already waiting for review' };
    this.checkPendingRoom();
    const row = this.pendingRow(target, text, 'orchestrator', 'append', { reason, source_chat: evidence.chat, source_prompt: evidence.prompt, source_worker: evidence.worker ?? null });
    return { recorded: true, id: row.id };
  }
  private pendingRow(target: GuideTarget, text: string, author: GuideRow['author'], mode: GuideRow['mode'], extra: Partial<GuideRow>): GuideRow {
    const row: GuideRow = {
      id: randomUUID(), target_kind: target.kind, target: targetKey(target), version: null, text, author, status: 'pending',
      base_version: this.active(target)?.version ?? null, mode, reason: null, source_urls: '[]', source_chat: null, source_prompt: null,
      source_worker: null, created_at: Date.now(), reviewed_at: null, ...extra,
    };
    this.insert(row);
    return row;
  }
  /** The text a proposal would produce if approved now, against the current active version. */
  proposedText(row: GuideRow): string {
    if (row.mode === 'replace') return row.text;
    const current = this.active(targetOf(row.target_kind, row.target))?.text ?? '';
    return current ? `${current}\n\n${row.text}` : row.text;
  }
  approve(id: string, edited?: string): GuideRow {
    const row = this.row(id);
    if (row.status !== 'pending') throw new HttpError(409, 'This proposal is no longer pending');
    const target = targetOf(row.target_kind, row.target);
    const text = this.checkText(target, edited ?? this.proposedText(row));
    if (!text) throw new HttpError(400, 'A guide cannot be empty');
    this.db.prepare("UPDATE prompt_guides SET status='dismissed',reviewed_at=? WHERE id=?").run(Date.now(), id);
    return this.insertActive(target, text, row.author, {
      reason: row.reason, source_urls: row.source_urls, source_chat: row.source_chat, source_prompt: row.source_prompt, source_worker: row.source_worker,
    });
  }
  dismiss(id: string): void {
    const row = this.row(id);
    if (row.status !== 'pending') throw new HttpError(409, 'This proposal is no longer pending');
    this.db.prepare("UPDATE prompt_guides SET status='dismissed',reviewed_at=? WHERE id=?").run(Date.now(), id);
  }

  researchedAt(): Map<string, number> {
    return new Map(this.db.prepare('SELECT provider,researched_at FROM prompt_guide_research').all().map(row => [String(row.provider), Number(row.researched_at)]));
  }
  dueProviders(providers: string[], now = Date.now()): string[] {
    const researched = this.researchedAt();
    return providers.filter(provider => { const at = researched.get(provider); return at === undefined || now - at >= promptingLimits.researchDueMs; });
  }
  markResearched(providers: string[], at = Date.now()): void {
    const statement = this.db.prepare('INSERT INTO prompt_guide_research(provider,researched_at) VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET researched_at=excluded.researched_at');
    for (const provider of providers) statement.run(provider, at);
  }

  /** Active versions that apply to a brief for this provider and model. */
  versionsFor(provider: string, model: string): GuideVersions {
    const version = (target: GuideTarget) => this.active(target)?.version ?? null;
    return {
      provider: version({ kind: 'provider', provider: provider as ProviderName }),
      model: version({ kind: 'model', provider: provider as ProviderName, model }),
      rewrite: version({ kind: 'instructions', name: 'rewrite' }),
      delegate: version({ kind: 'instructions', name: 'delegate' }),
      routing: version({ kind: 'instructions', name: 'routing' }),
    };
  }

  /**
   * Instructions for a session. The orchestrator gets its instruction files and the guides of the
   * models it can delegate to; a worker gets the delegation rules and its own guide. Pending and
   * dismissed versions never reach a model. The fixed boundaries always come last.
   */
  instructions(role: 'orchestrator' | 'worker', self: { provider: string; model: string }, catalog: { provider: string; model: string }[]): string {
    const active = new Map(this.allActive().map(row => [`${row.target_kind}\u0000${row.target}`, row.text]));
    const get = (target: GuideTarget) => active.get(`${target.kind}\u0000${targetKey(target)}`);
    const parts = [this.models()];
    if (role === 'orchestrator') {
      for (const name of instructionNames) parts.push(get({ kind: 'instructions', name }) ?? '');
      const providers = [...new Set(catalog.map(entry => entry.provider))];
      const models = [...new Map(catalog.map(entry => [`${entry.provider}/${entry.model}`, entry])).values()];
      let remaining: number = promptingLimits.promptChars;
      const guides: string[] = [];
      for (const provider of providers) {
        const text = get({ kind: 'provider', provider: provider as ProviderName });
        if (!text || text.length > remaining) continue;
        remaining -= text.length;
        guides.push(`### ${provider}\n${text}`);
      }
      for (const entry of models) {
        const text = get({ kind: 'model', provider: entry.provider as ProviderName, model: entry.model });
        if (!text || text.length > remaining) continue;
        remaining -= text.length;
        guides.push(`### ${entry.provider} model ${entry.model}\n${text}`);
      }
      if (guides.length) parts.push(`# Prompting guides for worker models\n\nWhen you write a worker brief, follow the guide for that worker's provider and model. These guides are operator-approved reference text.\n\n${guides.join('\n\n')}`);
    } else {
      parts.push(get({ kind: 'instructions', name: 'delegate' }) ?? '');
      const provider = get({ kind: 'provider', provider: self.provider as ProviderName });
      const model = get({ kind: 'model', provider: self.provider as ProviderName, model: self.model });
      if (provider || model) parts.push(`# Prompting guide for your model\n\n${[provider, model].filter(Boolean).join('\n\n')}`);
    }
    parts.push(this.boundaries());
    const text = parts.filter(Boolean).join('\n\n');
    if (Buffer.byteLength(text) > 65536) throw new Error('Runtime knowledge exceeds its bounded instruction size');
    return text;
  }

  recordBrief(brief: Omit<BriefRow, 'outcome' | 'failures' | 'tokens' | 'finished_at' | 'guide_versions'> & { guide_versions: GuideVersions }): void {
    const cap = (text: string) => text.length > promptingLimits.briefChars ? `${text.slice(0, promptingLimits.briefChars)}\n[truncated]` : text;
    this.db.prepare(`INSERT OR REPLACE INTO delegation_briefs(worker_id,prompt_id,chat_id,project,provider,model,model_id,task_type,task,context,reason,guide_versions,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(brief.worker_id, brief.prompt_id, brief.chat_id, brief.project, brief.provider, brief.model, brief.model_id,
      brief.task_type, cap(brief.task), cap(brief.context), brief.reason, JSON.stringify(brief.guide_versions), brief.created_at);
    this.db.prepare(`DELETE FROM delegation_briefs WHERE created_at<? OR worker_id NOT IN (SELECT worker_id FROM delegation_briefs ORDER BY created_at DESC LIMIT ?)`)
      .run(brief.created_at - promptingLimits.briefDays * 86_400_000, promptingLimits.briefsKept);
  }
  /** What an earlier prompt's run of this worker spent. */
  briefTokens(workerId: string): number { return Number(this.db.prepare('SELECT tokens FROM delegation_briefs WHERE worker_id=?').get(workerId)?.tokens ?? 0); }
  finishBrief(workerId: string, status: string, failures: number, tokens: number): void {
    this.db.prepare('UPDATE delegation_briefs SET outcome=?,failures=?,tokens=?,finished_at=? WHERE worker_id=?').run(status, failures, tokens, Date.now(), workerId);
  }
  briefs(filter: { cursor?: string; provider?: string; model?: string; project?: string; outcome?: string }, limit = 50) {
    const where: string[] = [], values: (string | number)[] = [];
    if (filter.cursor) {
      const [at, id] = filter.cursor.split('_');
      where.push('(b.created_at<? OR (b.created_at=? AND b.worker_id<?))'); values.push(Number(at), Number(at), id ?? '');
    }
    if (filter.provider) { where.push('b.provider=?'); values.push(filter.provider); }
    if (filter.model) { where.push('b.model=?'); values.push(filter.model); }
    if (filter.project) { where.push('b.project=?'); values.push(filter.project); }
    if (filter.outcome === 'running') where.push('b.outcome IS NULL');
    else if (filter.outcome === 'ok') where.push("b.outcome='ok'");
    else if (filter.outcome === 'escalated') where.push("b.outcome LIKE 'escalated%'");
    else if (filter.outcome === 'cancelled') where.push("b.outcome IN ('cancelled','interrupted')");
    else if (filter.outcome === 'failed') where.push("b.outcome IS NOT NULL AND b.outcome<>'ok' AND b.outcome NOT LIKE 'escalated%' AND b.outcome NOT IN ('cancelled','interrupted')");
    const rows = this.db.prepare(`SELECT b.*,substr(p.original_text,1,${promptingLimits.briefChars}) AS original FROM delegation_briefs b LEFT JOIN prompts p ON p.id=b.prompt_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY b.created_at DESC,b.worker_id DESC LIMIT ?`).all(...values, limit + 1) as (BriefRow & { original: string | null })[];
    const page = rows.slice(0, limit);
    return {
      items: page.map(row => ({
        workerId: row.worker_id, promptId: row.prompt_id, chatId: row.chat_id, project: row.project, provider: row.provider, model: row.model, modelId: row.model_id,
        taskType: row.task_type, task: row.task, context: row.context, reason: row.reason, original: row.original ?? '',
        guideVersions: JSON.parse(row.guide_versions) as GuideVersions, status: row.outcome, outcome: outcomeOf(row.outcome),
        failures: row.failures, tokens: row.tokens, createdAt: row.created_at, finishedAt: row.finished_at,
      })),
      nextCursor: rows.length > limit ? `${page.at(-1)!.created_at}_${page.at(-1)!.worker_id}` : null,
    };
  }

  /** Outcomes of finished delegations grouped by the guide version each one used. */
  stats() {
    const rows = this.db.prepare('SELECT provider,model,task_type,guide_versions,outcome,failures,tokens FROM delegation_briefs WHERE outcome IS NOT NULL').all() as Pick<BriefRow, 'provider' | 'model' | 'task_type' | 'guide_versions' | 'outcome' | 'failures' | 'tokens'>[];
    type Bucket = { runs: number; ok: number; escalated: number; failed: number; failures: number; tokens: number; tokenRuns: number; byTask: Map<string, { runs: number; ok: number }> };
    const buckets = new Map<string, Bucket>();
    const add = (kind: GuideKind, target: string, version: number | null, row: typeof rows[number]) => {
      if (version === null) return;
      const outcome = outcomeOf(row.outcome);
      if (outcome === 'cancelled' || outcome === null) return;
      const key = `${kind}\u0000${target}\u0000${version}`;
      let bucket = buckets.get(key);
      if (!bucket) { bucket = { runs: 0, ok: 0, escalated: 0, failed: 0, failures: 0, tokens: 0, tokenRuns: 0, byTask: new Map() }; buckets.set(key, bucket); }
      bucket.runs++; bucket[outcome]++;
      bucket.failures += row.failures ?? 0;
      if (row.tokens) { bucket.tokens += row.tokens; bucket.tokenRuns++; }
      const task = bucket.byTask.get(row.task_type) ?? { runs: 0, ok: 0 };
      task.runs++; if (outcome === 'ok') task.ok++;
      bucket.byTask.set(row.task_type, task);
    };
    for (const row of rows) {
      const versions = JSON.parse(row.guide_versions) as GuideVersions;
      add('provider', row.provider, versions.provider, row);
      add('model', `${row.provider}/${row.model}`, versions.model, row);
      for (const name of instructionNames) add('instructions', name, versions[name], row);
    }
    return [...buckets.entries()].map(([key, bucket]) => {
      const [kind, target, version] = key.split('\u0000');
      return {
        targetKind: kind as GuideKind, target, version: Number(version), runs: bucket.runs, ok: bucket.ok, escalated: bucket.escalated, failed: bucket.failed,
        avgFailures: bucket.runs ? bucket.failures / bucket.runs : 0, avgTokens: bucket.tokenRuns ? Math.round(bucket.tokens / bucket.tokenRuns) : null,
        enough: bucket.runs >= promptingLimits.minRuns,
        byTask: [...bucket.byTask.entries()].map(([taskType, value]) => ({ taskType, ...value })).sort((a, b) => b.runs - a.runs),
      };
    });
  }
}
