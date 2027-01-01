import { createHash } from 'node:crypto';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { BlobStore, Gone } from './blob-store.js';
import { CopyProblem, copyLimits, readManifest, writeManifest, type Manifest } from './copy-paths.js';
import { Changes, Queues, type ChangeRecord } from './changes.js';
import { ProjectFiles, type LeftOut } from './project-copy.js';

const day = 24 * 60 * 60_000;
/** `keptMs`: how long a copy nobody uses stays. */
export const storageLimits = { own: 10 * 1024 ** 3, peer: 5 * 1024 ** 3, keptMs: 14 * day, graceMs: 60 * 60_000 };
/** The copy one worker works in. `base` is the state its next diff starts from, `sent` the one it was given. `path` is empty for one on another computer. */
export type CopyRecord = { id: string; chatId: string; kind: 'local' | 'sent' | 'received'; project: string; path: string; sent: string; base: string; packages: string[]; working: boolean; title: string };
export type Taken = { hash: string; manifest: Manifest; files: number; bytes: number; leftOut: LeftOut };

/** Copies of projects that workers change, and the diffs that come back from them. */
export class ProjectCopies {
  readonly store: BlobStore; readonly files: ProjectFiles; readonly changes: Changes;
  /** Collecting a worker's work and accepting an earlier diff of it both move the baseline of its copy. */ private copying = new Queues();
  private peers = new Map<string, BlobStore>(); private folder: string; private timer: NodeJS.Timeout | undefined; private started: Promise<void> | undefined;
  constructor(private db: Store['db'], stateFolder: string, private config: Config, private scratchRoot: () => Promise<string>) {
    this.folder = join(stateFolder, 'project-copies'); this.store = new BlobStore(this.folder, storageLimits.own); this.files = this.filesOf(this.store);
    this.changes = new Changes(db, this.store, this.files);
    db.exec('CREATE TABLE IF NOT EXISTS project_copies(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,used_at INTEGER NOT NULL,payload TEXT NOT NULL)');
  }
  /** What one other computer sent is kept apart, so that it cannot find out which files exist here. */
  peerStore = (address: string): BlobStore => {
    const name = createHash('sha256').update(address).digest('hex').slice(0, 32); let store = this.peers.get(name);
    if (!store) this.peers.set(name, store = new BlobStore(join(this.folder, 'peers', name), storageLimits.peer));
    return store;
  };
  filesOf(store: BlobStore): ProjectFiles { return new ProjectFiles(store, () => [...this.config.workspace_roots, this.config.scratch_root], this.config.spawner.gid); }

  record(id: string): CopyRecord | undefined { const row = this.db.prepare('SELECT payload FROM project_copies WHERE id=?').get(id); return row ? JSON.parse(String(row.payload)) : undefined; }
  private save(copy: CopyRecord): void {
    this.db.prepare('INSERT INTO project_copies(id,chat_id,used_at,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET used_at=excluded.used_at,payload=excluded.payload').run(copy.id, copy.chatId, Date.now(), JSON.stringify(copy));
  }
  /** Says that the worker of this copy works in it now. Should the core stop meanwhile, its work is collected at the next start. */
  working(id: string): void { const copy = this.record(id); if (copy) this.save({ ...copy, working: true }); }

  async take(workspace: string): Promise<Taken> {
    await this.started;
    const { manifest, ...rest } = await this.files.snapshot(workspace);
    return { ...rest, manifest, hash: (await this.store.put(writeManifest(manifest))).hash };
  }
  /** A separate folder on this computer with the project as it is now, for one worker. */
  async createLocal(worker: { id: string; chatId: string; title: string }, project: string, uid: (folder: string) => number): Promise<{ copy: CopyRecord; taken: Taken }> {
    const taken = await this.take(project), packages = await this.files.packageFolders(project).catch(() => []);
    const path = await this.files.newFolder(await this.scratchRoot(), taken.manifest.files, uid);
    const copy: CopyRecord = { id: worker.id, chatId: worker.chatId, title: worker.title, kind: 'local', project, path, sent: taken.hash, base: taken.hash, packages, working: true };
    this.save(copy); return { copy, taken };
  }
  /** Remembers what was sent to another computer. */
  sent(worker: { id: string; chatId: string; title: string }, project: string, hash: string): void {
    this.save({ id: worker.id, chatId: worker.chatId, title: worker.title, kind: 'sent', project, path: '', sent: hash, base: hash, packages: [], working: true });
  }
  /** The folder of a task from another computer, so that it is emptied some time after its last use. */
  received(chatId: string, path: string): void { this.save({ id: chatId, chatId, title: '', kind: 'received', project: path, path, sent: '', base: '', packages: [], working: false }); }
  async manifest(hash: string): Promise<Manifest> { return readManifest(await this.store.read(hash, copyLimits.manifestBytes)); }

  /** Nothing more comes from this copy for now. */
  ended(id: string): void { const copy = this.record(id); if (copy) this.save({ ...copy, working: false }); }

  /** Offers what a worker did in its copy as a diff. `ended` is what came back from another computer. */
  async collect(id: string, unfinished: boolean, ended?: { manifest: Manifest; leftOut: number }): Promise<ChangeRecord | undefined> {
    return this.copying.run(id, async () => {
      const copy = this.record(id); if (!copy || copy.kind === 'received') return undefined;
      const base = await this.manifest(copy.base);
      if (!ended) {
        if (copy.kind !== 'local') throw new CopyProblem('The files are on the other computer');
        const now = await this.files.snapshot(copy.path, base); ended = { manifest: now.manifest, leftOut: now.leftOut.count };
      }
      const record = await this.changes.propose({ chatId: copy.chatId, workerId: id, title: copy.title, workspace: copy.project, unfinished }, base, ended.manifest, ended.leftOut);
      this.ended(id); return record;
    });
  }
  async accept(chatId: string, id: string, workspace: string): Promise<ChangeRecord> {
    await this.started;
    // The diff that was asked for, not one that comes while this waits.
    const { id: exact, workerId } = this.changes.require(chatId, id);
    // What the worker does next is compared to what was accepted.
    return this.copying.run(workerId, () => this.changes.accept(chatId, exact, workspace, record => { const copy = this.record(workerId); if (copy) this.save({ ...copy, base: record.result }); }));
  }
  /** Waits until interrupted changes of this project were taken back. Returns a note for its orchestrator when some could not be. */
  ready(workspace: string, signal?: AbortSignal): Promise<string> { return this.changes.ready(workspace, signal); }

  /** At the start: ends interrupted applies, offers what cut-off workers had done, and cleans up, now and then again. */
  start(): Promise<void> {
    this.timer ??= setInterval(() => { void this.sweep().catch(error => console.error(`Cleaning project copies failed: ${error instanceof Error ? error.message : 'unknown error'}`)); }, day / 4).unref();
    if (this.started) return this.started;
    const recovered = this.changes.recover();
    return this.started = (async () => {
      // Most installations never make a copy.
      if (!await lstat(this.folder).catch(() => undefined)) return;
      await recovered;
      for (const row of this.db.prepare('SELECT payload FROM project_copies').all()) {
        const copy: CopyRecord = JSON.parse(String(row.payload)); if (!copy.working) continue;
        if (copy.kind === 'local') await this.collect(copy.id, true).catch(error => { console.error(`Could not read a worker’s copy: ${error instanceof Error ? error.message : 'unknown error'}`); });
        // The link to that worker is gone with the process that held it.
        else this.save({ ...copy, working: false });
      }
      await this.sweep();
    })().catch(error => { console.error(`Preparing project copies failed: ${error instanceof Error ? error.message : 'unknown error'}`); });
  }
  close(): void { clearInterval(this.timer); }
  async sweep(now = Date.now()): Promise<void> {
    if (!await lstat(this.folder).catch(() => undefined)) return;
    // Everything that is still needed is read first: when one of these lists cannot be read now, nothing is removed.
    const copies = this.db.prepare('SELECT used_at,payload FROM project_copies').all().map(row => ({ copy: JSON.parse(String(row.payload)) as CopyRecord, used: Number(row.used_at) })), needed = new Set<string>(), folders = new Set<string>();
    const over = ({ copy, used }: (typeof copies)[number]) => !copy.working && used < now - storageLimits.keptMs;
    for (const entry of copies) if (!over(entry) && entry.copy.kind !== 'received') for (const hash of new Set([entry.copy.sent, entry.copy.base])) {
      needed.add(hash); for (const file of await this.manifest(hash).then(m => m.files, error => { if (error instanceof Gone) return []; throw error; })) needed.add(file.hash);
    }
    const kept = await this.changes.expire(now); for (const hash of needed) kept.add(hash);
    for (const entry of copies) {
      const { copy } = entry;
      if (over(entry)) {
        if (copy.kind === 'local') await rm(copy.path, { recursive: true, force: true });
        // The chat of a received task stays; only its files go.
        if (copy.kind === 'received') for (const name of await readdir(copy.path).catch(() => [])) await rm(join(copy.path, name), { recursive: true, force: true });
        this.db.prepare('DELETE FROM project_copies WHERE id=?').run(copy.id); continue;
      }
      if (copy.path) folders.add(copy.path);
    }
    // Copies whose chat was deleted.
    const root = this.config.scratch_root;
    for (const name of await readdir(root).catch(() => [])) if (/^copy-[A-Za-z0-9]{6}$/.test(name) && !folders.has(join(root, name))) {
      const info = await lstat(join(root, name)).catch(() => undefined); if (info?.isDirectory() && info.ctimeMs < now - day) await rm(join(root, name), { recursive: true, force: true });
    }
    await this.store.sweep(kept, now - storageLimits.graceMs);
    for (const name of await readdir(join(this.folder, 'peers')).catch(() => [])) {
      const store = this.peers.get(name) ?? new BlobStore(join(this.folder, 'peers', name), storageLimits.peer); this.peers.set(name, store);
      await store.sweep(new Set(), now - storageLimits.keptMs);
    }
  }
}
