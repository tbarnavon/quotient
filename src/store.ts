import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Quota, Usage } from './types.js';
import { totalUsage } from './types.js';
import type { SubscriptionUsage } from './usage-lookup.js';

export type Chat = { id: string; workspace: string; model: string; session_id: string | null; created_at: number };
export class Store {
  readonly db: DatabaseSync;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.db = new DatabaseSync(join(dir, 'usage.db'));
    chmodSync(join(dir, 'usage.db'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS prompts(id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), ts INTEGER NOT NULL, original_text TEXT NOT NULL, total_tokens INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, prompt_id TEXT NOT NULL REFERENCES prompts(id), cli TEXT NOT NULL, model TEXT NOT NULL, role TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL, closed_at INTEGER, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), ts INTEGER NOT NULL, duration_ms INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL, estimated INTEGER NOT NULL, outcome TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_snapshots(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, subscription TEXT NOT NULL, window TEXT NOT NULL, percent_used REAL, resets_at INTEGER, limited INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subscription_usage(id INTEGER PRIMARY KEY, provider TEXT NOT NULL, observed_at INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_identities(id INTEGER PRIMARY KEY, identity TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, prompt_id TEXT NOT NULL REFERENCES prompts(id), ts INTEGER NOT NULL, payload TEXT NOT NULL);
      UPDATE conversations SET status='interrupted', closed_at=unixepoch()*1000 WHERE status='running';
      UPDATE prompts SET status='interrupted' WHERE status='running';`);
  }
  createChat(workspace: string, model: string): Chat {
    const chat: Chat = { id: randomUUID(), workspace, model, session_id: null, created_at: Date.now() };
    this.db.prepare('INSERT INTO chats VALUES(?,?,?,?,?)').run(chat.id, workspace, model, null, chat.created_at);
    return chat;
  }
  chat(id: string): Chat | undefined { return this.db.prepare('SELECT * FROM chats WHERE id=?').get(id) as Chat | undefined; }
  setModel(chat: string, model: string): void { this.db.prepare('UPDATE chats SET model=? WHERE id=?').run(model, chat); }
  transcript(chat: string): { id: string; original_text: string }[] { return this.db.prepare('SELECT id,original_text FROM prompts WHERE chat_id=? ORDER BY ts,rowid').all(chat) as { id: string; original_text: string }[]; }
  chats(): Chat[] { return this.db.prepare('SELECT * FROM chats ORDER BY created_at DESC').all() as Chat[]; }
  session(chat: string, session: string): void { this.db.prepare('UPDATE chats SET session_id=? WHERE id=?').run(session, chat); }
  prompt(chat: string, text: string): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO prompts(id,chat_id,ts,original_text,status) VALUES(?,?,?,?,?)').run(id, chat, Date.now(), text, 'running');
    return id;
  }
  conversation(prompt: string, cli: string, model: string, role: string): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO conversations(id,prompt_id,cli,model,role,created_at,status) VALUES(?,?,?,?,?,?,?)').run(id, prompt, cli, model, role, Date.now(), 'running');
    return id;
  }
  finishConversation(id: string, status: string, session: string | undefined, usage: Usage, duration: number, hasUsage: boolean): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE conversations SET status=?,closed_at=?,session_id=? WHERE id=?').run(status, Date.now(), session ?? null, id);
      this.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(), id, Date.now(), duration, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, Number(usage.estimated || !hasUsage), status);
      this.db.prepare('UPDATE prompts SET total_tokens=total_tokens+? WHERE id=(SELECT prompt_id FROM conversations WHERE id=?)').run(totalUsage(usage), id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  sessionIdentity(identity: string, workspace: string): number {
    this.db.prepare('INSERT INTO session_identities(identity,workspace) VALUES(?,?) ON CONFLICT(identity) DO NOTHING').run(identity, workspace);
    const row = this.db.prepare('SELECT id,workspace FROM session_identities WHERE identity=?').get(identity)!;
    if (row.workspace !== workspace) throw new Error('Session identity belongs to another workspace');
    const uid = 200000 + Number(row.id);
    if (uid > 265535) throw new Error('Session identity range exhausted');
    return uid;
  }
  finishPrompt(id: string, status: string): void { this.db.prepare('UPDATE prompts SET status=? WHERE id=?').run(status, id); }
  event(id: string, event: unknown): void { this.db.prepare('INSERT INTO events(prompt_id,ts,payload) VALUES(?,?,?)').run(id, Date.now(), JSON.stringify(event)); }
  history(chat: string): unknown[] {
    return this.db.prepare('SELECT e.id,e.ts,e.payload FROM events e JOIN prompts p ON p.id=e.prompt_id WHERE p.chat_id=? ORDER BY e.id').all(chat).map(row => ({ id: row.id, ts: row.ts, event: JSON.parse(row.payload as string) }));
  }
  quota(q: Quota): void {
    this.db.prepare('INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) VALUES(?,?,?,?,?,?,?)').run(Date.now(), q.subscription, q.window, q.percent, q.resetsAt, Number(q.limited), q.source);
    if (q.source === 'cli' && !q.limited && q.window !== 'unknown') {
      this.db.prepare("INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) SELECT ?,?,'unknown',NULL,NULL,0,'recovered' WHERE EXISTS(SELECT 1 FROM quota_snapshots WHERE subscription=? AND window='unknown')").run(Date.now(), q.subscription, q.subscription);
    }
  }
  quotas(now = Date.now()): Quota[] {
    const rows = this.db.prepare(`SELECT * FROM quota_snapshots WHERE id IN (SELECT MAX(id) FROM quota_snapshots GROUP BY subscription,window)`).all();
    return rows.map(r => {
      const expired = r.resets_at !== null && Number(r.resets_at) <= now;
      return { subscription: String(r.subscription), window: String(r.window), percent: expired ? null : r.percent_used as number | null, resetsAt: r.resets_at as number | null, limited: !expired && Boolean(r.limited), source: expired ? 'expired' : String(r.source) };
    });
  }
  subscriptionUsage(result: SubscriptionUsage): void {
    this.db.exec('BEGIN');
    try {
      for (const q of result.windows) this.quota(q);
      this.db.prepare('INSERT INTO subscription_usage(provider,observed_at,payload) VALUES(?,?,?)').run(result.provider, result.observedAt, JSON.stringify(result));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  subscriptionUsages(now = Date.now()): SubscriptionUsage[] {
    return this.db.prepare('SELECT payload FROM subscription_usage WHERE id IN (SELECT MAX(id) FROM subscription_usage GROUP BY provider)').all().map(row => {
      const snapshot = JSON.parse(row.payload as string) as SubscriptionUsage;
      snapshot.windows = snapshot.windows.map(q => q.resetsAt !== null && q.resetsAt <= now ? { ...q, percent: null, limited: false, source: 'expired' } : q);
      return snapshot;
    });
  }
  usage(): unknown {
    return { subscriptions: this.subscriptionUsages(), byModel: this.db.prepare(`SELECT v.cli,v.model,v.role,COUNT(*) calls,SUM(c.input_tokens) input_tokens,SUM(c.output_tokens) output_tokens,SUM(c.cache_read_tokens) cache_read_tokens,SUM(c.cache_write_tokens) cache_write_tokens,SUM(c.estimated) estimated_calls FROM calls c JOIN conversations v ON v.id=c.conversation_id GROUP BY v.cli,v.model,v.role`).all(), quotas: this.quotas() };
  }
  close(): void { this.db.close(); }
}

export class QuotaNotes {
  private seen = new Map<string, { bucket: number | null; resetsAt: number | null; limited: boolean }>();
  private pending = new Map<string, Quota>();
  constructor(private step: number) {}
  update(q: Quota): void {
    const key = `${q.subscription}:${q.window}`;
    const previous = this.seen.get(key);
    const bucket = q.percent === null ? null : Math.floor(q.percent / this.step);
    if (previous?.bucket !== bucket || previous?.limited !== q.limited || previous?.resetsAt !== q.resetsAt) this.pending.set(key, q);
    this.seen.set(key, { bucket, resetsAt: q.resetsAt, limited: q.limited });
  }
  take(): string {
    const notes = [...this.pending.values()].map(q => `${q.subscription} ${q.window}: ${q.percent === null ? 'unknown' : `${q.percent.toFixed(1)}%`} (${q.limited ? 'limited' : 'available'}; reset ${q.resetsAt ? new Date(q.resetsAt).toISOString() : 'unknown'})`);
    this.pending.clear();
    return notes.length ? `[usage] ${notes.join(' · ')}` : '';
  }
}
