import { splitSurfaces } from "../t3/packages/shared/src/a2ui.js";
import { cleanReason } from './call-reason.js';
import type { Task } from './task-list.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { OrchestratorMode, Quota, Usage } from './types.js';
import { totalUsage } from './types.js';
import { interruptedRun, type OrchestratorRun } from './orchestrator-run.js';
import { qoderQuotaMaxAgeMs, type SubscriptionUsage } from './usage-lookup.js';
import type { Model } from './config.js';
import type { CacheState } from './cache-notice.js';
import type { HeldInstructions } from './instruction-notes.js';
import type { IdleRecord } from './orchestrator/idle-compaction.js';
import type { SavedWorker } from './orchestrator/worker-records.js';

export type RuntimeMode = 'supervised' | 'auto-edits' | 'full-access';
export type Chat = { id: string; workspace: string; model: string; session_id: string | null; created_at: number; runtime_mode: RuntimeMode | null; workspace_kind: 'project' | 'scratch'; session_key: string | null; orchestrator_mode: OrchestratorMode };
export type Approval = { id: string; chat_id: string; prompt_id: string; kind: 'tool' | 'budget'; detail: string; status: string; created_at: number; resolved_at: number | null };
export type Artifact = { id: string; chat_id: string; filename: string; mime: string; size: number; sha256: string; created_at: number; kind: 'artifact' | 'attachment' };
export type EvaluationSample = {
  runId: string; ts: number; caseId: string; size: 'small' | 'medium' | 'large';
  mode: 'standalone' | 'delegated' | 'orchestrated'; model: string; worker: string; routingFingerprint: string;
  status: string; quality: 'passed' | 'failed' | 'not_run';
  tokens: number; measuredTokens: number; estimatedTokens: number; fullyMeasured: boolean; parentTokens: number; workerTokens: number;
  delegations: number; escalations: number; duration_ms: number; quotaBefore: unknown; quotaAfter: unknown;
};

/** Keeps the calls of feature comparisons, aliased `v` for their conversation, out of what routing measures. */
export const notCompared = 'v.prompt_id NOT IN (SELECT p.id FROM prompts p JOIN comparison_samples s ON s.chat_id=p.chat_id)';

/** `basis` is set when the factor comes from finished tasks rather than an evaluation. */
export type EvaluationCostFactor = { factor: number; cases: number; basis?: 'measured_quota' | 'measured_credits' | 'measured_tokens' };

/** Bytes of originals one chat may hold. Chats are not deleted, so this bounds each one. */
export const outputsPerChat = 32 * 1024 * 1024;

export type BugReport = { chat: string; prompt: string; role: string; model: string; cliVersion: string | null; tool: string | null; summary: string; details: string };
/** A prompt's orchestrator and workers together. */
export const bugsPerPrompt = 5;

export class Store {
  readonly db: DatabaseSync;
  readonly path: string;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.path = join(dir, 'usage.db');
    this.db = new DatabaseSync(this.path);
    chmodSync(join(dir, 'usage.db'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS prompts(id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), ts INTEGER NOT NULL, original_text TEXT NOT NULL, total_tokens INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, prompt_id TEXT NOT NULL REFERENCES prompts(id), cli TEXT NOT NULL, model TEXT NOT NULL, role TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL, closed_at INTEGER, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), ts INTEGER NOT NULL, duration_ms INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, estimated INTEGER NOT NULL, outcome TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_snapshots(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, subscription TEXT NOT NULL, window TEXT NOT NULL, percent_used REAL, resets_at INTEGER, limited INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subscription_usage(id INTEGER PRIMARY KEY, provider TEXT NOT NULL, observed_at INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_identities(id INTEGER PRIMARY KEY, identity TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, prompt_id TEXT NOT NULL REFERENCES prompts(id), ts INTEGER NOT NULL, payload TEXT NOT NULL);`);
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if (version < 1) {
      this.db.exec(`BEGIN;
        ALTER TABLE chats ADD COLUMN runtime_mode TEXT;
        CREATE TABLE approvals(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),prompt_id TEXT NOT NULL REFERENCES prompts(id),kind TEXT NOT NULL,detail TEXT NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,resolved_at INTEGER);
        PRAGMA user_version=1;
        COMMIT;`);
    }
    if (version < 2) {
      this.db.exec(`BEGIN;
        ALTER TABLE conversations ADD COLUMN account TEXT NOT NULL DEFAULT 'default';
        ALTER TABLE session_identities ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude';
        ALTER TABLE session_identities ADD COLUMN account TEXT NOT NULL DEFAULT 'default';
        PRAGMA user_version=2;
        COMMIT;`);
    }
    if (version < 3) {
      this.db.exec(`BEGIN;
        ALTER TABLE prompts ADD COLUMN task_type TEXT NOT NULL DEFAULT 'general';
        ALTER TABLE prompts ADD COLUMN rewritten_summary TEXT;
        ALTER TABLE conversations ADD COLUMN task_type TEXT NOT NULL DEFAULT 'general';
        ALTER TABLE conversations ADD COLUMN model_id TEXT;
        PRAGMA user_version=3;
        COMMIT;`);
    }
    if (version < 4) this.db.exec("BEGIN; ALTER TABLE chats ADD COLUMN workspace_kind TEXT NOT NULL DEFAULT 'project'; PRAGMA user_version=4; COMMIT;");
    if (version < 5) this.db.exec(`BEGIN; CREATE TABLE artifacts(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),filename TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at INTEGER NOT NULL,kind TEXT NOT NULL); PRAGMA user_version=5; COMMIT;`);
    if (version < 6) this.db.exec("BEGIN; ALTER TABLE chats ADD COLUMN session_key TEXT DEFAULT 'claude/default'; PRAGMA user_version=6; COMMIT;");
    if (version < 7) this.db.exec(`BEGIN;
      CREATE TABLE knowledge_proposals(id TEXT PRIMARY KEY,file TEXT NOT NULL,url TEXT NOT NULL,before_sha256 TEXT NOT NULL,sha256 TEXT NOT NULL,content TEXT NOT NULL,diff TEXT NOT NULL,created_at INTEGER NOT NULL,status TEXT NOT NULL);
      CREATE TABLE knowledge_updates(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
      PRAGMA user_version=7; COMMIT;`);
    if (version < 8) this.db.exec("BEGIN; ALTER TABLE chats ADD COLUMN orchestrator_mode TEXT NOT NULL DEFAULT 'efficient' CHECK(orchestrator_mode IN ('efficient','fast')); PRAGMA user_version=8; COMMIT;");
    if (version < 9) this.db.exec("BEGIN; CREATE TABLE server_preferences(key TEXT PRIMARY KEY,value TEXT NOT NULL); PRAGMA user_version=9; COMMIT;");
    if (version < 10) this.db.exec(`BEGIN;
      CREATE TABLE orchestrator_runs(prompt_id TEXT PRIMARY KEY REFERENCES prompts(id),root_id TEXT NOT NULL REFERENCES prompts(id),payload TEXT NOT NULL);
      CREATE INDEX orchestrator_runs_root ON orchestrator_runs(root_id);
      PRAGMA user_version=10; COMMIT;`);
    if (version < 11) this.db.exec(`BEGIN;
      ALTER TABLE orchestrator_runs ADD COLUMN finished_at INTEGER;
      CREATE INDEX IF NOT EXISTS prompts_usage_time ON prompts(ts);
      CREATE INDEX IF NOT EXISTS conversations_usage_prompt ON conversations(prompt_id);
      CREATE INDEX IF NOT EXISTS calls_usage_conversation ON calls(conversation_id);
      CREATE INDEX IF NOT EXISTS calls_usage_time ON calls(ts);
      CREATE INDEX IF NOT EXISTS events_orchestrator_summary ON events(prompt_id)
        WHERE json_extract(payload,'$.type') = 'orchestrator_summary';
      PRAGMA user_version=11; COMMIT;`);
    if (version < 12) this.db.exec(`BEGIN;
      CREATE TABLE model_notes(id TEXT PRIMARY KEY,provider TEXT NOT NULL,model TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,
        author TEXT NOT NULL,status TEXT NOT NULL,scope TEXT,source_chat TEXT,source_prompt TEXT,cli_version TEXT,
        edited INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,reviewed_at INTEGER);
      CREATE INDEX model_notes_model ON model_notes(provider,model,status);
      CREATE TABLE model_profile_items(id TEXT PRIMARY KEY,provider TEXT NOT NULL,model TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,
        source_url TEXT,label TEXT NOT NULL,author TEXT NOT NULL,status TEXT NOT NULL,source_prompt TEXT,created_at INTEGER NOT NULL,reviewed_at INTEGER);
      CREATE INDEX model_profile_items_model ON model_profile_items(provider,model,status);
      CREATE TABLE model_research(provider TEXT NOT NULL,model TEXT NOT NULL,researched_at INTEGER NOT NULL,PRIMARY KEY(provider,model));
      PRAGMA user_version=12; COMMIT;`);
    // Prompting guides move from files to versioned rows. Fetched knowledge proposals are dropped:
    // their sources were configured in quotient.yaml, which is gone, and they were empty by default.
    if (version < 13) this.db.exec(`BEGIN;
      CREATE TABLE prompt_guides(id TEXT PRIMARY KEY,target_kind TEXT NOT NULL,target TEXT NOT NULL,version INTEGER,text TEXT NOT NULL,
        author TEXT NOT NULL,status TEXT NOT NULL,base_version INTEGER,mode TEXT NOT NULL DEFAULT 'replace',reason TEXT,
        source_urls TEXT NOT NULL DEFAULT '[]',source_chat TEXT,source_prompt TEXT,source_worker TEXT,created_at INTEGER NOT NULL,reviewed_at INTEGER);
      CREATE INDEX prompt_guides_target ON prompt_guides(target_kind,target,status);
      CREATE UNIQUE INDEX prompt_guides_active ON prompt_guides(target_kind,target) WHERE status='active';
      CREATE TABLE prompt_guide_research(provider TEXT PRIMARY KEY,researched_at INTEGER NOT NULL);
      CREATE TABLE delegation_briefs(worker_id TEXT PRIMARY KEY,prompt_id TEXT NOT NULL,chat_id TEXT NOT NULL,project TEXT,provider TEXT NOT NULL,
        model TEXT NOT NULL,model_id TEXT NOT NULL,task_type TEXT NOT NULL,task TEXT NOT NULL,context TEXT NOT NULL,reason TEXT,
        guide_versions TEXT NOT NULL,outcome TEXT,failures INTEGER,tokens INTEGER,created_at INTEGER NOT NULL,finished_at INTEGER);
      CREATE INDEX delegation_briefs_time ON delegation_briefs(created_at);
      DROP TABLE IF EXISTS knowledge_proposals;
      DROP TABLE IF EXISTS knowledge_updates;
      PRAGMA user_version=13; COMMIT;`);
    if (version < 14) this.db.exec(`BEGIN;
      CREATE TABLE evaluation_samples(
        run_id TEXT NOT NULL, ts INTEGER NOT NULL, case_id TEXT NOT NULL, size TEXT NOT NULL, mode TEXT NOT NULL,
        orchestrator TEXT NOT NULL, worker TEXT NOT NULL, routing_fingerprint TEXT NOT NULL, status TEXT NOT NULL, quality TEXT NOT NULL,
        tokens INTEGER NOT NULL, measured_tokens INTEGER NOT NULL, estimated_tokens INTEGER NOT NULL, fully_measured INTEGER NOT NULL,
        parent_tokens INTEGER NOT NULL, worker_tokens INTEGER NOT NULL, delegations INTEGER NOT NULL, escalations INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL, quota_before TEXT NOT NULL, quota_after TEXT NOT NULL,
        PRIMARY KEY(run_id,case_id,mode,orchestrator)
      );
      PRAGMA user_version=14; COMMIT;`);
    // Qoder calls recorded before this were saved as measured zeros, though its CLI only hides the counts.
    if (version < 15) this.db.exec(`BEGIN;
      ALTER TABLE calls ADD COLUMN credits REAL;
      UPDATE calls SET estimated=1 WHERE input_tokens+output_tokens+cache_read_tokens+cache_write_tokens=0
        AND conversation_id IN (SELECT id FROM conversations WHERE cli='qoder');
      PRAGMA user_version=15; COMMIT;`);
    if (version < 16) this.db.exec(`BEGIN;
      ALTER TABLE evaluation_samples ADD COLUMN parent_budget_tokens INTEGER;
      ALTER TABLE evaluation_samples ADD COLUMN worker_budget_tokens INTEGER;
      CREATE TABLE chat_evaluation_costs(
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        factors TEXT NOT NULL
      );
      PRAGMA user_version=16; COMMIT;`);
    if (version < 17) this.db.exec('BEGIN; CREATE TABLE IF NOT EXISTS cache_state(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,payload TEXT NOT NULL); PRAGMA user_version=17; COMMIT;');
    if (version < 18) this.db.exec(`BEGIN;
      CREATE TABLE IF NOT EXISTS session_instructions(session TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS idle_compaction(chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,payload TEXT NOT NULL);
      PRAGMA user_version=18; COMMIT;`);
    // Not behind user_version: these only ever add, so they cannot collide with another step.
    // A row whose output is NULL was evicted; it stays so that its id can say so.
    this.db.exec(`CREATE TABLE IF NOT EXISTS tool_outputs(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,ts INTEGER NOT NULL,bytes INTEGER NOT NULL,output BLOB);
      CREATE INDEX IF NOT EXISTS tool_outputs_chat ON tool_outputs(chat_id);
      CREATE TABLE IF NOT EXISTS tool_results(id INTEGER PRIMARY KEY,ts INTEGER NOT NULL,tool TEXT NOT NULL,role TEXT NOT NULL,conversation_id TEXT NOT NULL,raw_chars INTEGER NOT NULL,returned_chars INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS start_costs(id INTEGER PRIMARY KEY,ts INTEGER NOT NULL,cli TEXT NOT NULL,role TEXT NOT NULL,conversation_id TEXT NOT NULL,instruction_chars INTEGER NOT NULL,tool_chars INTEGER NOT NULL,first_request_tokens INTEGER);
      CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,ts INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workers_chat ON workers(chat_id);`);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('calls') WHERE name='reason'").get()) this.db.exec('ALTER TABLE calls ADD COLUMN reason TEXT');
    this.db.exec('CREATE TABLE IF NOT EXISTS session_tools(session TEXT PRIMARY KEY,withheld TEXT NOT NULL)');
    // Apart from evaluation_samples, which routing reads: a run with a feature switched is evidence about the feature only.
    this.db.exec('CREATE TABLE IF NOT EXISTS comparison_samples(chat_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,ts INTEGER NOT NULL,feature TEXT NOT NULL,enabled INTEGER NOT NULL,case_id TEXT NOT NULL,payload TEXT NOT NULL)');
    // What models reported about Quotient itself. Readable with read_sql, so it names no chat text beyond the report.
    this.db.exec(`CREATE TABLE IF NOT EXISTS bug_reports(id TEXT PRIMARY KEY,ts INTEGER NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,prompt_id TEXT NOT NULL,
      role TEXT NOT NULL,model TEXT NOT NULL,cli_version TEXT,tool TEXT,summary TEXT NOT NULL,details TEXT NOT NULL)`);
    // The CLIs drop their session files after about as long, so an older worker could not be resumed.
    this.db.prepare('DELETE FROM workers WHERE ts<?').run(Date.now() - 30 * 24 * 60 * 60_000);
    this.db.exec('BEGIN');
    try {
      for (const row of this.db.prepare("SELECT r.payload FROM orchestrator_runs r JOIN prompts p ON p.id=r.prompt_id WHERE p.status='running'").all()) {
        this.saveOrchestratorRun(interruptedRun(JSON.parse(String(row.payload))));
      }
      this.db.exec(`UPDATE conversations SET status='interrupted', closed_at=unixepoch()*1000 WHERE status='running';
        UPDATE prompts SET status='interrupted' WHERE status='running';
        UPDATE approvals SET status='interrupted',resolved_at=unixepoch()*1000 WHERE status='pending';
        COMMIT;`);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  saveEvaluationSample(sample: EvaluationSample, budget?: { parent: number; worker: number }): void {
    this.db.prepare(`INSERT INTO evaluation_samples
      (run_id,ts,case_id,size,mode,orchestrator,worker,routing_fingerprint,status,quality,tokens,measured_tokens,
       estimated_tokens,fully_measured,parent_tokens,worker_tokens,delegations,escalations,duration_ms,quota_before,quota_after,
       parent_budget_tokens,worker_budget_tokens)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      sample.runId, sample.ts, sample.caseId, sample.size, sample.mode, sample.model, sample.worker, sample.routingFingerprint,
      sample.status, sample.quality, sample.tokens, sample.measuredTokens, sample.estimatedTokens, Number(sample.fullyMeasured),
      sample.parentTokens, sample.workerTokens, sample.delegations, sample.escalations, sample.duration_ms,
      JSON.stringify(sample.quotaBefore), JSON.stringify(sample.quotaAfter), budget?.parent ?? null, budget?.worker ?? null,
    );
  }
  saveComparisonSample(chatId: string, runId: string, feature: string, variant: 'on' | 'off', caseId: string, sample: object): void {
    this.db.prepare(`INSERT INTO comparison_samples(chat_id,run_id,ts,feature,enabled,case_id,payload) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(chat_id) DO UPDATE SET payload=excluded.payload`).run(chatId, runId, Date.now(), feature, Number(variant === 'on'), caseId, JSON.stringify(sample));
  }
  chatEvaluationCosts(chatId: string, compute: () => Map<string, EvaluationCostFactor>): Map<string, EvaluationCostFactor> {
    const select = this.db.prepare('SELECT factors FROM chat_evaluation_costs WHERE chat_id=?');
    const saved = select.get(chatId);
    if (saved) return new Map(JSON.parse(String(saved.factors)) as [string, EvaluationCostFactor][]);
    const factors = compute();
    const inserted = this.db.prepare(`INSERT INTO chat_evaluation_costs(chat_id,factors) VALUES(?,?)
      ON CONFLICT(chat_id) DO NOTHING`).run(chatId, JSON.stringify([...factors]));
    return inserted.changes ? factors
      : new Map(JSON.parse(String(select.get(chatId)!.factors)) as [string, EvaluationCostFactor][]);
  }

  evaluationResults() {
    return this.db.prepare(`SELECT size, mode, orchestrator, worker, routing_fingerprint AS routingFingerprint,
      COUNT(DISTINCT run_id) AS runs, COUNT(*) AS samples,
      COUNT(CASE WHEN quality IN ('passed','failed') THEN 1 END) AS gradedSamples,
      COUNT(CASE WHEN quality='passed' THEN 1 END) AS passed,
      CAST(COUNT(CASE WHEN quality='passed' THEN 1 END) AS REAL) /
        NULLIF(COUNT(CASE WHEN quality IN ('passed','failed') THEN 1 END),0) AS passRate,
      COUNT(successful_tokens) AS measuredSamples,
      CASE WHEN COUNT(successful_tokens) >= 3 THEN AVG(successful_tokens) END AS averageTokens,
      AVG(duration_ms) AS averageDurationMs
      FROM (SELECT *, CASE WHEN status='ok' AND quality='passed' AND fully_measured=1 AND measured_tokens>0
        THEN measured_tokens END AS successful_tokens FROM evaluation_samples)
      GROUP BY size,mode,orchestrator,worker,routing_fingerprint
      ORDER BY size,mode,orchestrator,worker,routing_fingerprint`).all();
  }
  createChat(workspace: string, model: string, workspaceKind: Chat['workspace_kind'] = 'project', mode: OrchestratorMode = 'efficient'): Chat {
    const chat: Chat = { id: randomUUID(), workspace, model, session_id: null, created_at: Date.now(), runtime_mode: null, workspace_kind: workspaceKind, session_key: null, orchestrator_mode: mode };
    this.db.prepare('INSERT INTO chats(id,workspace,model,session_id,created_at,workspace_kind,session_key,orchestrator_mode) VALUES(?,?,?,?,?,?,?,?)').run(chat.id, workspace, model, null, chat.created_at, workspaceKind, null, mode);
    return chat;
  }
  setMode(chat: string, mode: RuntimeMode): void { this.db.prepare('UPDATE chats SET runtime_mode=? WHERE id=?').run(mode, chat); }
  createApproval(chat: string, prompt: string, kind: Approval['kind'], detail: unknown): Approval {
    const approval: Approval = { id: randomUUID(), chat_id: chat, prompt_id: prompt, kind, detail: JSON.stringify(detail), status: 'pending', created_at: Date.now(), resolved_at: null };
    this.db.prepare('INSERT INTO approvals VALUES(?,?,?,?,?,?,?,?)').run(approval.id, chat, prompt, kind, approval.detail, approval.status, approval.created_at, null);
    return approval;
  }
  approval(id: string): Approval | undefined { return this.db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as Approval | undefined; }
  approvals(chat: string): Approval[] { return this.db.prepare("SELECT * FROM approvals WHERE chat_id=? AND status='pending' ORDER BY created_at,rowid").all(chat) as Approval[]; }
  resolveApproval(id: string, status: string): void { this.db.prepare("UPDATE approvals SET status=?,resolved_at=? WHERE id=? AND status='pending'").run(status, Date.now(), id); }
  chat(id: string): Chat | undefined { return this.db.prepare('SELECT * FROM chats WHERE id=?').get(id) as Chat | undefined; }
  setModel(chat: string, model: string, clearSession = false): void { this.db.prepare('UPDATE chats SET model=?,session_id=CASE WHEN ? THEN NULL ELSE session_id END,session_key=CASE WHEN ? THEN NULL ELSE session_key END WHERE id=?').run(model, Number(clearSession), Number(clearSession), chat); }
  setOrchestratorMode(chat: string, mode: OrchestratorMode): void { this.db.prepare('UPDATE chats SET orchestrator_mode=? WHERE id=?').run(mode, chat); }
  orchestratorModel(): string | undefined { return this.db.prepare("SELECT value FROM server_preferences WHERE key='orchestrator_model'").get()?.value as string | undefined; }
  setOrchestratorModel(model: string): void { this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('orchestrator_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(model); }
  /** When the user last chose another orchestrator model. */
  orchestratorModelChangedAt(): number | undefined {
    const value = this.db.prepare("SELECT value FROM server_preferences WHERE key='orchestrator_model_changed_at'").get()?.value;
    return value === undefined ? undefined : Number(value);
  }
  orchestratorModelChanged(at: number): void { this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('orchestrator_model_changed_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(at)); }
  /** An empty string is a saved "None"; undefined leaves the configured value. */
  backupOrchestratorModel(): string | undefined { return this.db.prepare("SELECT value FROM server_preferences WHERE key='backup_orchestrator_model'").get()?.value as string | undefined; }
  setBackupOrchestratorModel(model: string): void { this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('backup_orchestrator_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(model); }
  nativeModels(): unknown {
    const stored = this.db.prepare("SELECT value FROM server_preferences WHERE key='native_models'").get()?.value;
    return typeof stored === 'string' ? JSON.parse(stored) : [];
  }
  saveNativeModels(models: Model[]): void {
    this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('native_models',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(models));
  }
  /** Which saved login each provider entry of the app uses; null is the core's own. */
  nativeAccounts(): unknown {
    const stored = this.db.prepare("SELECT value FROM server_preferences WHERE key='native_accounts'").get()?.value;
    return typeof stored === 'string' ? JSON.parse(stored) : [];
  }
  saveNativeAccounts(accounts: Array<{ provider: string; instance: string; account: string | null }>): void {
    this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('native_accounts',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(accounts));
  }
  qoderRateSnapshot(): unknown {
    const stored = this.db.prepare("SELECT value FROM server_preferences WHERE key='qoder_model_rates'").get()?.value;
    try { return typeof stored === 'string' ? JSON.parse(stored) : undefined; }
    catch { return undefined; }
  }
  saveQoderRateSnapshot(snapshot: { observedAt: number; rates: Array<[string, number]> } | null): void {
    if (snapshot === null) this.db.prepare("DELETE FROM server_preferences WHERE key='qoder_model_rates'").run();
    else this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('qoder_model_rates',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(snapshot));
  }
  transcript(chat: string): { id: string; original_text: string }[] { return this.db.prepare('SELECT id,original_text FROM prompts WHERE chat_id=? ORDER BY ts,rowid').all(chat) as { id: string; original_text: string }[]; }
  chats(): Chat[] { return this.db.prepare('SELECT * FROM chats ORDER BY created_at DESC').all() as Chat[]; }
  session(chat: string, session: string, key = 'claude/default'): void { this.db.prepare('UPDATE chats SET session_id=?,session_key=? WHERE id=?').run(session, key, chat); }
  cacheState(chat: string): CacheState | undefined {
    const row = this.db.prepare('SELECT payload FROM cache_state WHERE chat_id=?').get(chat);
    return row ? JSON.parse(String(row.payload)) as CacheState : undefined;
  }
  saveCacheState(chat: string, state: CacheState): void {
    this.db.prepare('INSERT INTO cache_state(chat_id,payload) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET payload=excluded.payload').run(chat, JSON.stringify(state));
  }
  sessionInstructions(session: string): HeldInstructions | undefined {
    const row = this.db.prepare('SELECT payload FROM session_instructions WHERE session=?').get(session);
    return row ? JSON.parse(String(row.payload)) as HeldInstructions : undefined;
  }
  saveSessionInstructions(session: string, held: HeldInstructions): void {
    this.db.prepare('INSERT INTO session_instructions(session,payload) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET payload=excluded.payload').run(session, JSON.stringify(held));
  }
  forgetSessionInstructions(session: string): void { this.db.prepare('DELETE FROM session_instructions WHERE session=?').run(session); }
  /** The tools left out of a session. None when nothing readable is stored, which offers the full list. */
  withheldTools(session: string): string[] {
    const row = this.db.prepare('SELECT withheld FROM session_tools WHERE session=?').get(session);
    try {
      const names: unknown = JSON.parse(String(row?.withheld));
      return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
    } catch { return []; }
  }
  saveWithheldTools(session: string, names: readonly string[]): void {
    this.db.prepare('INSERT INTO session_tools(session,withheld) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET withheld=excluded.withheld').run(session, JSON.stringify(names));
  }
  idleRecord(chat: string): IdleRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM idle_compaction WHERE chat_id=?').get(chat);
    return row ? JSON.parse(String(row.payload)) as IdleRecord : undefined;
  }
  idleRecords(): { chat: string; record: IdleRecord }[] {
    return this.db.prepare('SELECT chat_id,payload FROM idle_compaction').all().map(row => ({ chat: String(row.chat_id), record: JSON.parse(String(row.payload)) as IdleRecord }));
  }
  saveIdleRecord(chat: string, record: IdleRecord): void {
    this.db.prepare('INSERT INTO idle_compaction(chat_id,payload) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET payload=excluded.payload').run(chat, JSON.stringify(record));
  }
  /** The CLI version idle compaction was found not to work with. */
  idleCompactionDisabled(): string | undefined { return this.db.prepare("SELECT value FROM server_preferences WHERE key='idle_compaction_disabled'").get()?.value as string | undefined; }
  disableIdleCompaction(version: string): void { this.db.prepare("INSERT INTO server_preferences(key,value) VALUES('idle_compaction_disabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(version); }
  /** Moves a chat to another session, only if it still has the expected one; `also` is saved with it or not at all. */
  replaceSession(chat: string, from: string, key: string, to: string, also: () => void): boolean {
    this.db.exec('BEGIN');
    try {
      const moved = this.db.prepare('UPDATE chats SET session_id=? WHERE id=? AND session_id=? AND session_key=?').run(to, chat, from, key).changes > 0;
      if (moved) also();
      this.db.exec('COMMIT');
      return moved;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  prompt(chat: string, text: string, taskType = 'general'): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO prompts(id,chat_id,ts,original_text,status,task_type) VALUES(?,?,?,?,?,?)').run(id, chat, Date.now(), text, 'running', taskType);
    return id;
  }
  appendPrompt(id: string, text: string): void { this.db.prepare('UPDATE prompts SET original_text=original_text||? WHERE id=?').run(text, id); }
  recordTask(prompt: string, taskType: string, summary: string): void {
    this.db.prepare('UPDATE prompts SET task_type=?,rewritten_summary=? WHERE id=?').run(taskType, summary, prompt);
    this.db.prepare("UPDATE conversations SET task_type=? WHERE prompt_id=? AND role='orchestrator'").run(taskType, prompt);
  }
  conversation(prompt: string, cli: string, model: string, role: string, account = 'default', taskType = 'general', modelId?: string): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO conversations(id,prompt_id,cli,model,role,created_at,status,account,task_type,model_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, prompt, cli, model, role, Date.now(), 'running', account, taskType, modelId ?? null);
    return id;
  }
  finishConversation(id: string, status: string, session: string | undefined, usage: Usage, duration: number, hasUsage: boolean, credits?: number, reason?: string): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE conversations SET status=?,closed_at=?,session_id=? WHERE id=?').run(status, Date.now(), session ?? null, id);
      this.db.prepare('INSERT INTO calls(id,conversation_id,ts,duration_ms,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,estimated,outcome,credits,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(), id, Date.now(), duration, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, Number(usage.estimated || !hasUsage), status, credits ?? null, status === 'ok' ? null : cleanReason(reason));
      this.db.prepare('UPDATE prompts SET total_tokens=total_tokens+? WHERE id=(SELECT prompt_id FROM conversations WHERE id=?)').run(totalUsage(usage), id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  sessionIdentity(identity: string, workspace: string, provider = 'claude', account = 'default'): number {
    this.db.prepare('INSERT INTO session_identities(identity,workspace,provider,account) VALUES(?,?,?,?) ON CONFLICT(identity) DO NOTHING').run(identity, workspace, provider, account);
    const row = this.db.prepare('SELECT id,workspace,provider,account FROM session_identities WHERE identity=?').get(identity)!;
    if (row.workspace !== workspace || row.provider !== provider || row.account !== account) throw new Error('Session identity belongs to another workspace or provider account');
    const uid = 200000 + Number(row.id);
    if (uid > 265535) throw new Error('Session identity range exhausted');
    return uid;
  }
  saveWorkerRecord(worker: SavedWorker): void {
    this.db.prepare('INSERT INTO workers(id,chat_id,ts,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET ts=excluded.ts,payload=excluded.payload')
      .run(worker.id, worker.chatId, Date.now(), JSON.stringify(worker));
  }
  workerRecord(id: string): SavedWorker | undefined {
    const row = this.db.prepare('SELECT payload FROM workers WHERE id=?').get(id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }
  /** The most recently active first. */
  workerRecords(chat: string): SavedWorker[] {
    return this.db.prepare('SELECT payload FROM workers WHERE chat_id=? ORDER BY ts DESC,rowid DESC').all(chat).map(row => JSON.parse(String(row.payload)));
  }
  /** Marking a worker as noted is not activity, so its place in that order stays. */
  noteWorker(id: string, session: string): void { this.db.prepare("UPDATE workers SET payload=json_set(payload,'$.noted',?) WHERE id=?").run(session, id); }
  promptText(id: string): string { return String(this.db.prepare('SELECT original_text FROM prompts WHERE id=?').get(id)?.original_text ?? ''); }
  promptsAfter(chat: string, id: string): string[] {
    return this.db.prepare('SELECT original_text FROM prompts WHERE chat_id=? AND rowid>(SELECT rowid FROM prompts WHERE id=?) ORDER BY rowid').all(chat, id).map(row => String(row.original_text));
  }
  finishPrompt(id: string, status: string): void { this.db.prepare('UPDATE prompts SET status=? WHERE id=?').run(status, id); }
  saveOrchestratorRun(run: OrchestratorRun): void {
    this.db.prepare(`INSERT INTO orchestrator_runs(prompt_id,root_id,payload) VALUES(?,?,?)
      ON CONFLICT(prompt_id) DO UPDATE SET payload=excluded.payload`).run(run.id, run.rootId, JSON.stringify(run));
  }
  /** Workers on other environments that interrupted turns were following and had heard from since `since`. */
  interruptedRemoteWorkers(since: number): { run: string; task: string; address: string; seen: number }[] {
    return this.db.prepare(`SELECT r.payload FROM orchestrator_runs r JOIN prompts p ON p.id=r.prompt_id
      WHERE p.status='interrupted' AND instr(r.payload,'"remote":{')`).all().flatMap(row => {
      const run: OrchestratorRun = JSON.parse(String(row.payload));
      return run.workers.flatMap(({ id, status, remote }) => remote && status === 'interrupted' && remote.seen >= since ? [{ run: run.id, task: id, ...remote }] : []);
    });
  }
  /** The other environment was told to stop this worker, so it is not told again. */
  forgetRemoteWorker(id: string, task: string): void {
    const row = this.db.prepare('SELECT payload FROM orchestrator_runs WHERE prompt_id=?').get(id);
    if (!row) return;
    const run: OrchestratorRun = JSON.parse(String(row.payload));
    for (const worker of run.workers) if (worker.id === task) delete worker.remote;
    this.saveOrchestratorRun(run);
  }
  startOrchestratorRun(chat: string, text: string, taskType: string, makeRun: (id: string) => OrchestratorRun): OrchestratorRun {
    this.db.exec('BEGIN');
    try {
      const run = makeRun(this.prompt(chat, text, taskType));
      this.saveOrchestratorRun(run);
      this.db.exec('COMMIT');
      return run;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  finishOrchestratorRun(run: OrchestratorRun): void {
    this.db.exec('BEGIN');
    try {
      this.saveOrchestratorRun(run);
      this.db.prepare('UPDATE orchestrator_runs SET finished_at=? WHERE prompt_id=?').run(Date.now(), run.id);
      this.finishPrompt(run.id, run.status);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  orchestratorRuns(chat: string): OrchestratorRun[] {
    return this.db.prepare(`SELECT r.payload FROM orchestrator_runs r JOIN prompts p ON p.id=r.prompt_id
      WHERE p.chat_id=? ORDER BY p.rowid`).all(chat).map(row => JSON.parse(String(row.payload)));
  }
  orchestratorCheckpoint(chat: string) {
    const row = this.db.prepare(`SELECT r.root_id,p.status FROM prompts p LEFT JOIN orchestrator_runs r ON r.prompt_id=p.id
      WHERE p.chat_id=? ORDER BY p.rowid DESC LIMIT 1`).get(chat);
    if (!row?.root_id || !['quota_hit', 'interrupted'].includes(String(row.status))) return undefined;
    const root = this.db.prepare('SELECT original_text,task_type FROM prompts WHERE id=?').get(row.root_id);
    const attempts: OrchestratorRun[] = this.db.prepare(`SELECT r.payload FROM orchestrator_runs r JOIN prompts p ON p.id=r.prompt_id
      WHERE r.root_id=? ORDER BY p.rowid DESC`).all(row.root_id).map(result => JSON.parse(String(result.payload)));
    if (!root || !attempts.length) return undefined;
    return { original: String(root.original_text), taskType: String(root.task_type), attempts };
  }
  event(id: string, event: unknown): void { this.db.prepare('INSERT INTO events(prompt_id,ts,payload) VALUES(?,?,?)').run(id, Date.now(), JSON.stringify(event)); }
  history(chat: string): unknown[] {
    return this.db.prepare('SELECT e.id,e.ts,e.payload FROM events e JOIN prompts p ON p.id=e.prompt_id WHERE p.chat_id=? ORDER BY e.id').all(chat).map(row => ({ id: row.id, ts: row.ts, event: JSON.parse(row.payload as string) }));
  }
  /** Only what a client shows again when it loads the chat. The whole history also holds every tool call and worker report. */
  replay(chat: string): unknown[] {
    return this.db.prepare(`SELECT e.id,e.ts,e.payload FROM events e JOIN prompts p ON p.id=e.prompt_id WHERE p.chat_id=?
      AND (json_extract(e.payload,'$.type') IN ('start','orchestrator_summary','cache_notice','bug_report')
        OR (json_extract(e.payload,'$.type')='text' AND json_extract(e.payload,'$.role')='orchestrator')) ORDER BY e.id`)
      .all(chat).map(row => ({ id: row.id, ts: row.ts, event: JSON.parse(row.payload as string) }));
  }
  recentConversation(chat: string): { user: string; assistant: string }[] {
    const prompts = this.db.prepare("SELECT id, substr(original_text, 1, 2000) AS user FROM prompts WHERE chat_id=? AND status <> 'running' ORDER BY ts DESC,rowid DESC LIMIT 4").all(chat);
    const response = this.db.prepare(`SELECT substr(json_extract(payload,'$.text'), -1000) AS text FROM events
      WHERE prompt_id=? AND json_extract(payload,'$.type')='text' AND json_extract(payload,'$.role')='orchestrator' AND instr(payload,'\`\`\`a2ui')=0
      ORDER BY id DESC LIMIT 8`);
    return prompts.reverse().map(prompt => ({
      user: String(prompt.user),
      assistant: response.all(prompt.id).reverse().map(row => row.text).join('').slice(-2000),
    }));
  }
  /** The newest version of a surface shown in this chat, as its complete message. */
  latestSurface(chat: string, surfaceId: string): string | undefined {
    const rows = this.db.prepare("SELECT e.payload FROM events e JOIN prompts p ON p.id=e.prompt_id WHERE p.chat_id=? AND instr(e.payload,'```a2ui')>0 ORDER BY e.id DESC").iterate(chat);
    for (const row of rows) {
      const event = JSON.parse(row.payload as string) as { type?: string; role?: string; text?: string };
      if (event.type !== 'text' || event.role !== 'orchestrator' || !event.text) continue;
      const surface = splitSurfaces(event.text).findLast(part => typeof part !== 'string' && part.surface.surfaceId === surfaceId);
      if (surface && typeof surface !== 'string') return surface.surface.source;
    }
    return undefined;
  }
  latestTasks(chat: string): Task[] | undefined {
    const row = this.db.prepare(`SELECT e.payload FROM events e JOIN prompts p ON p.id=e.prompt_id WHERE p.chat_id=? AND substr(e.payload,1,15)='{"type":"tasks"' ORDER BY e.id DESC LIMIT 1`).get(chat);
    return row ? (JSON.parse(row.payload as string) as { tasks: Task[] }).tasks : undefined;
  }
  chatEvents(chat: string): { promptId: string; event: unknown }[] {
    return this.db.prepare('SELECT e.prompt_id AS promptId,e.payload FROM events e JOIN prompts p ON p.id=e.prompt_id WHERE p.chat_id=? ORDER BY e.id')
      .all(chat).map(row => ({ promptId: String(row.promptId), event: JSON.parse(String(row.payload)) }));
  }
  lastPromptAt(chat: string): number { return Number(this.db.prepare('SELECT MAX(ts) AS ts FROM prompts WHERE chat_id=?').get(chat)?.ts ?? 0); }
  /** The model that last ran the chat's session, an idle compaction included. */
  lastCoordinator(chat: string, session: string): { provider: string; modelId: string | null; taskType: string } | undefined {
    const row = this.db.prepare(`SELECT v.cli AS provider,v.model_id AS modelId,v.task_type AS taskType FROM conversations v JOIN prompts p ON p.id=v.prompt_id
      WHERE p.chat_id=? AND v.role IN ('orchestrator','compaction') AND v.session_id=? ORDER BY v.created_at DESC,v.rowid DESC LIMIT 1`).get(chat, session);
    return row ? { provider: String(row.provider), modelId: row.modelId === null ? null : String(row.modelId), taskType: String(row.taskType) } : undefined;
  }
  quota(q: Quota): void {
    this.db.prepare('INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) VALUES(?,?,?,?,?,?,?)').run(Date.now(), q.subscription, q.window, q.percent, q.resetsAt, Number(q.limited), q.source);
    if (q.source === 'cli' && !q.limited && q.window !== 'unknown') {
      this.db.prepare("INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) SELECT ?,?,'unknown',NULL,NULL,0,'recovered' WHERE EXISTS(SELECT 1 FROM quota_snapshots WHERE subscription=? AND window='unknown')").run(Date.now(), q.subscription, q.subscription);
    }
  }
  /** Another account may have signed in, so what is known about the last one's limits no longer counts. */
  forgetQuotas(subscription: string): Quota[] {
    const known = this.quotas().filter(q => q.subscription === subscription);
    for (const q of known) this.quota({ ...q, percent: null, resetsAt: null, limited: false, source: 'replaced' });
    return known;
  }
  quotas(now = Date.now()): Quota[] {
    const rows = this.db.prepare(`SELECT * FROM quota_snapshots WHERE id IN (SELECT MAX(id) FROM quota_snapshots GROUP BY subscription,window) AND source != 'replaced'`).all();
    return rows.map(r => {
      const subscription = String(r.subscription);
      const qoderNative = r.source === 'native_usage' && (subscription === 'qoder' || subscription.startsWith('qoder/'));
      const resetsAt = qoderNative ? null : r.resets_at as number | null;
      const expired = resetsAt !== null && resetsAt <= now;
      const stale = qoderNative && now - Number(r.ts) >= qoderQuotaMaxAgeMs;
      return { subscription, window: String(r.window), percent: expired || stale ? null : r.percent_used as number | null, resetsAt, limited: !expired && !stale && Boolean(r.limited), source: expired ? 'expired' : stale ? 'stale' : String(r.source) };
    });
  }
  subscriptionUsage(result: SubscriptionUsage): void {
    this.db.exec('BEGIN');
    try {
      if (result.provider === 'qoder') {
        const subscription = result.account ? `qoder/${result.account}` : 'qoder';
        const windows = new Set(result.windows.map(q => q.window));
        const previous = this.db.prepare(`SELECT window,source FROM quota_snapshots WHERE subscription=?
          AND id IN (SELECT MAX(id) FROM quota_snapshots WHERE subscription=? GROUP BY window)`).all(subscription, subscription);
        for (const q of previous) {
          if (q.source === 'native_usage' && !windows.has(String(q.window))) {
            this.quota({ subscription, window: String(q.window), percent: null, resetsAt: null, limited: false, source: 'replaced' });
          }
        }
      }
      for (const q of result.windows) this.quota(q);
      this.db.prepare('INSERT INTO subscription_usage(provider,observed_at,payload) VALUES(?,?,?)').run(result.provider, result.observedAt, JSON.stringify(result));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  subscriptionUsages(now = Date.now()): SubscriptionUsage[] {
    return this.db.prepare(`SELECT payload FROM subscription_usage WHERE id IN (
      SELECT MAX(id) FROM subscription_usage GROUP BY provider,json_extract(payload,'$.account'))`).all().map(row => {
      const snapshot = JSON.parse(row.payload as string) as SubscriptionUsage;
      if (snapshot.provider === 'qoder') {
        snapshot.planExpiresAt ??= snapshot.windows.find(q => q.window === 'plan')?.resetsAt ?? undefined;
        const stale = now - snapshot.observedAt >= qoderQuotaMaxAgeMs;
        snapshot.windows = snapshot.windows.map(q => ({ ...q, resetsAt: null,
          ...(stale ? { percent: null, limited: false, source: 'stale' } : {}) }));
        return snapshot;
      }
      snapshot.windows = snapshot.windows.map(q => q.resetsAt !== null && q.resetsAt <= now ? { ...q, percent: null, limited: false, source: 'expired' } : q);
      return snapshot;
    });
  }
  usage(from = 0, to = Date.now()): unknown {
    const totals = `COUNT(*) calls,SUM(c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens) tokens,SUM(c.estimated) estimated_calls,SUM(c.duration_ms) duration_ms`;
    const calls = 'FROM calls c JOIN conversations v ON v.id=c.conversation_id WHERE c.ts BETWEEN ? AND ?';
    return {
      period: { from, to }, subscriptions: this.subscriptionUsages(), quotas: this.quotas(),
      byModel: this.db.prepare(`SELECT v.cli,v.account,v.model,v.model_id,v.role,COUNT(*) calls,SUM(c.input_tokens) input_tokens,SUM(c.output_tokens) output_tokens,SUM(c.cache_read_tokens) cache_read_tokens,SUM(c.cache_write_tokens) cache_write_tokens,SUM(c.estimated) estimated_calls ${calls} GROUP BY v.cli,v.account,v.model,v.model_id,v.role LIMIT 1000`).all(from, to),
      byAccount: this.db.prepare(`SELECT v.cli,v.account,${totals} ${calls} GROUP BY v.cli,v.account LIMIT 1000`).all(from, to),
      byTask: this.db.prepare(`SELECT v.cli,v.account,v.model,v.role,v.task_type,${totals} ${calls} GROUP BY v.cli,v.account,v.model,v.role,v.task_type LIMIT 1000`).all(from, to),
      byPrompt: this.db.prepare(`SELECT v.prompt_id,${totals} ${calls} GROUP BY v.prompt_id ORDER BY MAX(c.ts) DESC LIMIT 200`).all(from, to),
      daily: this.db.prepare(`SELECT strftime('%Y-%m-%d',c.ts/1000,'unixepoch') day,${totals} ${calls} GROUP BY day ORDER BY day LIMIT 1000`).all(from, to),
      measuredTaskCosts: this.db.prepare(`SELECT v.cli,v.account,v.model,v.task_type,COUNT(*) observations,AVG(c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens) mean_tokens,AVG(c.duration_ms) mean_duration_ms ${calls} AND c.estimated=0 AND c.outcome='ok' GROUP BY v.cli,v.account,v.model,v.task_type HAVING COUNT(*)>=3 LIMIT 1000`).all(from, to),
      rateLimitHistory: this.db.prepare('SELECT ts,subscription,window,percent_used,resets_at,limited,source FROM quota_snapshots WHERE ts BETWEEN ? AND ? ORDER BY id DESC LIMIT 200').all(from, to),
    };
  }
  addArtifact(artifact: Artifact): void { this.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?)').run(artifact.id, artifact.chat_id, artifact.filename, artifact.mime, artifact.size, artifact.sha256, artifact.created_at, artifact.kind); }
  artifact(id: string): Artifact | undefined { return this.db.prepare('SELECT * FROM artifacts WHERE id=?').get(id) as Artifact | undefined; }
  artifacts(chat: string): Artifact[] { return this.db.prepare('SELECT * FROM artifacts WHERE chat_id=? ORDER BY created_at DESC,rowid DESC LIMIT 200').all(chat) as Artifact[]; }
  /** Keeps the original of a shortened tool output for this chat. Past the chat's cap the oldest go first. */
  keepOutput(chat: string, text: string, cap = outputsPerChat): string {
    const id = randomUUID(), output = Buffer.from(text);
    this.db.prepare('INSERT INTO tool_outputs(id,chat_id,ts,bytes,output) VALUES(?,?,?,?,?)').run(id, chat, Date.now(), output.length, output);
    this.db.prepare(`UPDATE tool_outputs SET output=NULL,bytes=0 WHERE id<>? AND id IN (SELECT id FROM
      (SELECT id,SUM(bytes) OVER (ORDER BY rowid DESC) AS newer FROM tool_outputs WHERE chat_id=? AND output IS NOT NULL) WHERE newer>?)`).run(id, chat, cap);
    return id;
  }
  /** Only the chat that made an output finds it. `text` is null once it was evicted. */
  keptOutput(chat: string, id: string): { text: string | null } | undefined {
    const row = this.db.prepare('SELECT output FROM tool_outputs WHERE id=? AND chat_id=?').get(id, chat);
    return row && { text: row.output === null ? null : Buffer.from(row.output as Uint8Array).toString('utf8') };
  }
  /** Sizes only, never content. */
  recordToolResult(tool: string, role: string, conversation: string, rawChars: number, returnedChars: number): void {
    this.db.prepare('INSERT INTO tool_results(ts,tool,role,conversation_id,raw_chars,returned_chars) VALUES(?,?,?,?,?,?)').run(Date.now(), tool, role, conversation, rawChars, returnedChars);
  }
  /** What every model call starts with. `firstRequest` is measured, and only known for the first call of a session. Sizes only, never content. */
  recordStartCost(cli: string, role: string, conversation: string, instructionChars: number, toolChars: number, firstRequest?: number): void {
    this.db.prepare('INSERT INTO start_costs(ts,cli,role,conversation_id,instruction_chars,tool_chars,first_request_tokens) VALUES(?,?,?,?,?,?,?)').run(Date.now(), cli, role, conversation, instructionChars, toolChars, firstRequest ?? null);
  }
  /** Keeps a report about Quotient itself, unless this prompt already has the same one or as many as it may. */
  recordBug(report: BugReport, limit = bugsPerPrompt): 'recorded' | 'duplicate' | 'limit' {
    const known = this.db.prepare('SELECT tool,summary FROM bug_reports WHERE prompt_id=?').all(report.prompt);
    if (known.some(row => row.tool === report.tool && String(row.summary).toLowerCase() === report.summary.toLowerCase())) return 'duplicate';
    if (known.length >= limit) return 'limit';
    this.db.prepare('INSERT INTO bug_reports(id,ts,chat_id,prompt_id,role,model,cli_version,tool,summary,details) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), Date.now(), report.chat, report.prompt, report.role, report.model, report.cliVersion, report.tool, report.summary, report.details);
    return 'recorded';
  }
  toolResultTotals(from = 0, to = Date.now()): { tool: string; calls: number; raw_chars: number; returned_chars: number }[] {
    return this.db.prepare(`SELECT tool,COUNT(*) AS calls,SUM(raw_chars) AS raw_chars,SUM(returned_chars) AS returned_chars
      FROM tool_results WHERE ts BETWEEN ? AND ? GROUP BY tool ORDER BY returned_chars DESC,tool`).all(from, to) as ReturnType<Store['toolResultTotals']>;
  }
  close(): void { this.db.close(); }
}

export class QuotaNotes {
  private seen = new Map<string, { bucket: number | null; resetsAt: number | null; limited: boolean }>();
  private pending = new Map<string, Quota>();
  private budgetSeen?: { prompt: string; threshold: number };
  private budgetPending = '';
  constructor(readonly step: number) {}
  update(q: Quota): void {
    const key = `${q.subscription}:${q.window}`;
    const previous = this.seen.get(key);
    const bucket = q.percent === null ? null : Math.floor(q.percent / this.step);
    const crossed = bucket !== null && previous?.bucket !== bucket && (previous !== undefined || bucket > 0);
    if (crossed || (previous?.limited ?? false) !== q.limited || this.pending.has(key)) this.pending.set(key, q);
    this.seen.set(key, { bucket, resetsAt: q.resetsAt, limited: q.limited });
  }
  budget(prompt: string, tokens: number, delegations: number, limit: number, thresholds: number[]): void {
    const percent = tokens / limit * 100;
    const threshold = Math.max(0, ...thresholds.filter(value => percent >= value));
    const previous = this.budgetSeen?.prompt === prompt ? this.budgetSeen.threshold : 0;
    if (threshold > previous || (this.budgetPending && this.budgetSeen?.prompt === prompt)) this.budgetPending = `Prompt ${prompt}: ${tokens} tokens · ${delegations} delegations · ${percent.toFixed(0)}% of budget`;
    this.budgetSeen = { prompt, threshold: Math.max(previous, threshold) };
  }
  take(): string {
    const notes = [...this.pending.values()].map(q => `${q.subscription} ${q.window}: ${q.percent === null ? 'unknown' : `${q.percent.toFixed(1)}%`} (${q.limited ? 'limited' : 'available'}; reset ${q.resetsAt ? new Date(q.resetsAt).toISOString() : 'unknown'})`);
    if (this.budgetPending) notes.push(this.budgetPending);
    this.pending.clear(); this.budgetPending = '';
    return notes.length ? `[usage] ${notes.join(' · ')}` : '';
  }
}
