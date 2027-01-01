import { constants, createReadStream, readFileSync, readdirSync, type BigIntStats } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, readlink, rename, rm, rmdir, symlink, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { Gone, type BlobStore } from './blob-store.js';
import { CopyProblem, copyLimits, sameFile, writeManifest, type CopyEntry, type Manifest } from './copy-paths.js';
import { openWorkspace } from './attached-files.js';
import { eachOf, ownGit, runGit, within, type ProjectFiles } from './project-copy.js';
import { HttpError } from './http.js';
import type { ChangesInfo } from './orchestrator/types.js';

export type ChangedFile = { path: string; kind: 'added' | 'modified' | 'deleted' | 'renamed'; from?: string; additions: number; deletions: number; binary?: boolean };
export type Decision = 'proposed' | 'accepted' | 'denied' | 'conflict' | 'replaced';
/** What the app gets with a tool call. Its shape is shared with the client: change both together. */
export type ChangesView = { id: string; decision: 'proposed' | 'accepted' | 'denied' | 'conflict'; unfinished?: boolean; files: ChangedFile[]; filesTotal: number; patch?: string; truncated?: boolean; reason?: string; conflicts?: string[] };
type Delta = { path: string; from?: string; base?: CopyEntry; result?: CopyEntry };
/** `at` is where the diff of the file is in the kept patch. */
type KeptFile = ChangedFile & { at?: [offset: number, length: number] };
export type ChangeRecord = {
  id: string; chatId: string; workerId: string; title: string; createdAt: number; decidedAt?: number; decision: Decision; unfinished: boolean;
  reason?: string; conflicts?: string[]; replacedBy?: string; /** The orchestrator session that was told it waits for a decision. */ noted?: string; additions: number; deletions: number; filesTotal: number; leftOut: number; result: string; delta: string;
  /** What could not be put back after applying it was interrupted. */ unrestored?: Unrestored;
};
/** `retry`: an error stood in the way, so it is tried again. Otherwise newer versions stay, and the older ones are in `folder`. */
export type Unrestored = { folder: string; retry: boolean; places: string[] };
const day = 24 * 60 * 60_000;
/** How long a diff can be read. An undecided one can be accepted as long. */
export const changeLimits = { decidedMs: 90 * day, undecidedMs: 180 * day, patchBytes: 64 * 1024 ** 2, appPatchBytes: 256 * 1024, appFiles: 500, mergeBytes: 16 * 1024 ** 2, /** Every path of two states once, with its hash: always enough within the limits of a copy. */ deltaBytes: 2 * copyLimits.manifestBytes, recoveryWaitMs: 120_000, conflicts: 100, pageChars: 30_000 };
/** What a worker's result says about its diff. */
export const changesInfo = (record: ChangeRecord): ChangesInfo => ({ id: record.id, files: record.filesTotal, additions: record.additions, deletions: record.deletions, ...(record.unfinished ? { unfinished: true } : {}), ...(record.leftOut ? { not_included: record.leftOut } : {}),
  note: `Not in the project yet. Review it with read_changes, then call accept_changes or deny_changes.${record.unfinished ? ' The worker did not finish.' : ''}` });
const open_ = (decision: Decision) => decision === 'proposed' || decision === 'conflict';
const quoted = (path: string) => JSON.stringify(path);
const modes = { file: '100644', exec: '100755', link: '120000' } as const;

/** The project changed in a way that does not fit the diff; nothing was applied. It always names a place. */
class Clash extends Error { readonly places: string[]; constructor(places: string[]) { super('The changes clash with the project'); this.places = places.length ? places : ['The project was changed in the same places']; } }
type Step = { path: string; expect?: CopyEntry; write?: Pick<CopyEntry, 'hash' | 'kind'>; /** Whose owner and mode the new file gets. */ like?: string; /** The new file as it was put there. */ installed?: { ino: string; size: string; mtime: string } };
/** `inode` is that of the waiting folder. `removed`: folders of deleted files, which may have to be made again as they were. */
type Journal = { id: string; workspace: string; folder: string; inode?: string; steps: Step[]; created: string[]; removed?: Record<string, { mode: number; uid: number; gid: number }> };

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException | undefined)?.code ?? '';
const absent = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(errorCode(error));
/** What is at a path, or undefined when nothing is. Any other error is one. */
const look = (path: string): Promise<BigIntStats | undefined> => lstat(path, { bigint: true }).catch(error => { if (absent(error)) return undefined; throw error; });
/** Runs what has the same key one after the other. */
export class Queues {
  private last = new Map<string, Promise<unknown>>();
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.last.get(key) ?? Promise.resolve()).then(work), settled = result.catch(() => {}); this.last.set(key, settled);
    void settled.then(() => { if (this.last.get(key) === settled) this.last.delete(key); });
    return result;
  }
}

/** One line per file: path, earlier path, and both states. Paths have no control characters. */
function writeDeltas(deltas: readonly Delta[]): Buffer {
  const state = (entry: CopyEntry | undefined) => entry ? `${entry.kind} ${entry.hash} ${entry.size}` : '';
  return Buffer.from(['quotient-delta 1', ...deltas.map(({ path, from, base, result }) => [path, from ?? '', state(base), state(result)].join('\t')), ''].join('\n'));
}
function readDeltas(data: Buffer): Delta[] {
  const lines = data.toString('utf8').split('\n'); if (lines.shift() !== 'quotient-delta 1' || lines.pop() !== '') throw new Error('The kept list of changes is not readable');
  return lines.map(line => {
    const [path, from, ...states] = line.split('\t') as [string, string, string, string];
    const [base, result] = states.map((state, index): CopyEntry | undefined => { const [kind, hash, size] = state.split(' '); return state ? { path: index ? path : from || path, kind: kind as CopyEntry['kind'], hash: hash!, size: Number(size) } : undefined; });
    return { path, ...(from ? { from } : {}), ...(base ? { base } : {}), ...(result ? { result } : {}) };
  });
}

export class Changes {
  private queues = new Queues(); private applying = new Set<string>(); private recovering = new Map<string, Promise<unknown>>();
  constructor(private db: DatabaseSync, private store: BlobStore, private files: ProjectFiles) {
    db.exec(`CREATE TABLE IF NOT EXISTS changes(id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,worker_id TEXT NOT NULL,ts INTEGER NOT NULL,decision TEXT NOT NULL,payload TEXT NOT NULL,files TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS changes_chat ON changes(chat_id,ts);`);
  }
  private patchPath(id: string): string { return join(this.store.folder, 'patches', `${id}.patch`); }
  private async deltas(record: ChangeRecord): Promise<Delta[]> { return readDeltas(await this.store.read(record.delta, changeLimits.deltaBytes)); }
  private save(record: ChangeRecord): void { this.db.prepare('UPDATE changes SET decision=?,payload=? WHERE id=?').run(record.decision, JSON.stringify(record), record.id); }
  /** The diffs of one chat, oldest first. */
  list(chatId: string): ChangeRecord[] { return this.db.prepare('SELECT payload FROM changes WHERE chat_id=? ORDER BY ts,rowid').all(chatId).map(row => JSON.parse(String(row.payload))); }
  /** A diff by its id, or the newest one of a worker. Other chats' diffs do not exist here. */
  get(chatId: string, id: string): ChangeRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM changes WHERE chat_id=? AND (id=? OR worker_id=?) ORDER BY ts DESC,rowid DESC LIMIT 1').get(chatId, id, id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }
  require(chatId: string, id: string): ChangeRecord {
    const record = this.get(chatId, id); if (!record) throw new HttpError(404, 'This chat has no changes with this id'); return record;
  }
  changedFiles(id: string): KeptFile[] { return JSON.parse(String(this.db.prepare('SELECT files FROM changes WHERE id=?').get(id)?.files ?? '[]')); }

  /** Compares the state a worker ended with to the one it started from. Undefined when nothing changed. */
  async propose(worker: { chatId: string; workerId: string; title: string; workspace: string; unfinished: boolean }, base: Manifest, ended: Manifest, leftOut = 0): Promise<ChangeRecord | undefined> {
    const before = new Map(base.files.map(file => [file.path, file])), added = ended.files.filter(file => !before.has(file.path)).map(file => file.path);
    // What the project ignores was never sent, so a worker cannot know it exists. When this fails, accepting checks it again.
    const ignored = added.length ? await this.files.ignored(worker.workspace, added).catch(() => new Set<string>()) : new Set<string>();
    const result: Manifest = { git: base.git, files: ended.files.filter(file => !ignored.has(file.path)) }, after = new Map(result.files.map(file => [file.path, file]));
    const deltas: Delta[] = [];
    for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const a = before.get(path), b = after.get(path); if (!sameFile(a, b)) deltas.push({ path, ...(a ? { base: a } : {}), ...(b ? { result: b } : {}) });
    }
    if (!deltas.length) {
      // The worker took everything back, so an older diff is no longer its work.
      for (const old of this.list(worker.chatId)) if (old.workerId === worker.workerId && open_(old.decision)) this.save({ ...old, decision: 'replaced', decidedAt: Date.now() });
      return undefined;
    }
    const kept = (await this.store.put(writeManifest(result))).hash, last = this.list(worker.chatId).filter(record => record.workerId === worker.workerId).at(-1);
    // A worker that only answered a question has nothing new to decide on.
    if (last?.result === kept) {
      if (!open_(last.decision)) return undefined;
      const same = { ...last, unfinished: worker.unfinished }; this.save(same); return same;
    }
    const id = randomUUID(), { files, renamed } = await this.compare(id, deltas);
    try {
      const sources = new Set(renamed.values()), final = deltas.filter(delta => !sources.has(delta.path)).map(delta => {
        const from = renamed.get(delta.path); return from === undefined ? delta : { ...delta, from, base: before.get(from)! };
      });
      const record: ChangeRecord = {
        id, chatId: worker.chatId, workerId: worker.workerId, title: worker.title, createdAt: Date.now(), decision: 'proposed', unfinished: worker.unfinished, filesTotal: files.length,
        additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0), leftOut: leftOut + ignored.size,
        result: kept, delta: (await this.store.put(writeDeltas(final))).hash,
      };
      // Only a diff that can be read later may replace an older one.
      await this.deltas(record);
      this.db.exec('BEGIN');
      try {
        for (const old of this.list(worker.chatId)) if (old.workerId === worker.workerId && open_(old.decision)) this.save({ ...old, decision: 'replaced', replacedBy: id, decidedAt: Date.now() });
        this.db.prepare('INSERT INTO changes(id,chat_id,worker_id,ts,decision,payload,files) VALUES(?,?,?,?,?,?,?)').run(id, record.chatId, record.workerId, record.createdAt, record.decision, JSON.stringify(record), JSON.stringify(files));
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      return record;
    } catch (error) { await rm(this.patchPath(id), { force: true }); throw error; }
  }
  /** Lets git compare the changed files alone, in a repository of our own, and keeps the patch on disk. */
  private async compare(id: string, deltas: Delta[]): Promise<{ files: KeptFile[]; renamed: Map<string, string> }> {
    const directory = await ownGit(this.store, { bare: true });
    try {
      const hashes = [...new Set(deltas.flatMap(delta => [delta.base?.hash, delta.result?.hash]).filter(hash => hash !== undefined))];
      const ids = (await runGit(['hash-object', '-w', '--no-filters', '--stdin-paths'], { directory, input: hashes.map(hash => `${this.store.path(hash)}\n`).join('') })).output.toString().trim().split('\n');
      const objects = new Map(hashes.map((hash, index) => [hash, ids[index]!]));
      const tree = async (side: 'base' | 'result') => {
        await rm(join(directory, 'index'), { force: true });
        await runGit(['update-index', '-z', '--index-info'], { directory, input: deltas.flatMap(delta => { const entry = delta[side]; return entry ? [`${modes[entry.kind]} ${objects.get(entry.hash)}\t${delta.path}\0`] : []; }).join('') });
        return (await runGit(['write-tree'], { directory })).output.toString().trim();
      };
      const trees = [await tree('base'), await tree('result')], command = ['diff-tree', '-r', '-M', '--no-ext-diff', '--no-textconv', '--no-color'];
      const counts = (await runGit([...command, '--numstat', '-z', ...trees], { directory, maxBytes: changeLimits.deltaBytes })).output.toString('utf8').split('\0');
      const known = new Map(deltas.map(delta => [delta.path, delta])), files: KeptFile[] = [], renamed = new Map<string, string>(), sections: number[] = [];
      for (let index = 0; index < counts.length && counts[index];) {
        const [additions, deletions, name] = counts[index++]!.split('\t'), from = name ? undefined : counts[index++]!, path = name || counts[index++]!, delta = known.get(path)!;
        if (from !== undefined) renamed.set(path, from);
        files.push({ path, kind: from !== undefined ? 'renamed' : !delta.base ? 'added' : !delta.result ? 'deleted' : 'modified', ...(from !== undefined ? { from } : {}), additions: Number(additions) || 0, deletions: Number(deletions) || 0, ...(additions === '-' ? { binary: true } : {}) });
        // A file that became a link, or the other way round, is shown as removed and added.
        sections.push(delta.base && delta.result && (delta.base.kind === 'link') !== (delta.result.kind === 'link') ? 2 : 1);
      }
      await mkdir(join(this.store.folder, 'patches'), { recursive: true, mode: 0o700 });
      const output = await open(this.patchPath(id), 'wx', 0o600); let size = 0, whole = true;
      try {
        await runGit([...command, '-p', '--src-prefix=a/', '--dst-prefix=b/', ...trees], { directory, onData: async piece => {
          if (size + piece.byteLength > changeLimits.patchBytes) { whole = false; return false; }
          size += piece.byteLength; await output.writeFile(piece); return true;
        } });
      } finally { await output.close(); }
      const starts = await sectionStarts(this.patchPath(id)); let section = 0;
      files.forEach((file, index) => {
        const start = starts[section]; section += sections[index]!;
        const end = starts[section] ?? (whole && section === starts.length ? size : undefined);
        // Past the limit there is no complete diff of a file, so it is listed without one.
        if (start !== undefined && end !== undefined) file.at = [start, end - start];
      });
      return { files, renamed };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async slice(id: string, offset: number, length: number): Promise<Buffer> {
    const file = await open(this.patchPath(id), constants.O_RDONLY).catch(() => { throw new HttpError(410, 'The text of these changes is no longer kept'); });
    try { const data = Buffer.alloc(length), { bytesRead } = await file.read(data, 0, length, offset); return data.subarray(0, bytesRead); } finally { await file.close(); }
  }
  /** One page of the diff, of every file or of one. Pages end between files where they can, otherwise between lines. */
  async page(record: ChangeRecord, path: string | undefined, page: number): Promise<{ diff: string; pages: number; withoutDiff: string[] }> {
    const files = this.changedFiles(record.id).filter(file => path === undefined || file.path === path || file.from === path);
    if (!files.length) throw new HttpError(404, `These changes have no file ${quoted(path ?? '')}`);
    const pages: [number, number][] = []; let current: [number, number] | undefined;
    for (const { at } of files) {
      if (!at) continue;
      if (current && current[1] + at[1] <= changeLimits.pageChars && current[0] + current[1] === at[0]) { current[1] += at[1]; continue; }
      for (let offset = at[0], left = at[1]; left > 0;) {
        let length = Math.min(left, changeLimits.pageChars);
        if (length < left) {
          const text = await this.slice(record.id, offset, length + 1), line = text.lastIndexOf(10, length - 1);
          if (line > 0) length = line + 1;
          // Not inside a character, in a line longer than a page.
          else while (length > 1 && (text[length]! & 0xc0) === 0x80) length--;
        }
        pages.push(current = [offset, length]); offset += length; left -= length;
        if (pages.length > 100_000) throw new HttpError(413, 'These changes have too many pages; read them by file');
      }
    }
    const wanted = pages[page - 1];
    if (!wanted && pages.length) throw new HttpError(404, `These changes have ${pages.length} pages`);
    return { diff: wanted ? (await this.slice(record.id, ...wanted)).toString('utf8') : '', pages: pages.length, withoutDiff: files.filter(file => !file.at).map(file => file.path).slice(0, 50) };
  }
  /** What the app shows. The patch goes along once, with the proposal. */
  async view(record: ChangeRecord, withPatch: boolean): Promise<ChangesView> {
    const kept = this.changedFiles(record.id), files: ChangedFile[] = []; let end = 0, truncated = false, names = 0;
    for (const { at: _, ...file } of kept.slice(0, changeLimits.appFiles)) { names += file.path.length + (file.from?.length ?? 0); if (names > 100_000) break; files.push(file); }
    if (withPatch) for (const { at } of kept) {
      if (!at || at[0] + at[1] > changeLimits.appPatchBytes) { truncated = true; break; }
      end = at[0] + at[1];
    }
    // Bytes that are not UTF-8 grow when they become text, so the limit is checked once more at the boundaries.
    let patch = withPatch ? (await this.slice(record.id, 0, end).catch(() => Buffer.alloc(0))).toString('utf8') : undefined;
    while (patch && Buffer.byteLength(patch) > changeLimits.appPatchBytes) { const cut = patch.lastIndexOf('\ndiff --git '); patch = cut < 0 ? '' : patch.slice(0, cut + 1); truncated = true; }
    return {
      id: record.id, decision: record.decision === 'replaced' ? 'proposed' : record.decision, ...(record.unfinished ? { unfinished: true } : {}), files, filesTotal: record.filesTotal,
      ...(patch !== undefined ? { patch } : {}), ...(truncated ? { truncated: true } : {}), ...(record.reason ? { reason: record.reason } : {}), ...(record.conflicts?.length ? { conflicts: record.conflicts } : {}),
    };
  }

  /** Refuses clearly when a decision was already made. */
  undecided(chatId: string, id: string): ChangeRecord {
    const record = this.require(chatId, id);
    if (record.decision === 'accepted') throw new HttpError(409, 'These changes were already accepted');
    if (record.decision === 'denied') throw new HttpError(409, `These changes were denied${record.reason ? `: ${record.reason}` : ''}. Have the worker make new ones`);
    if (record.decision === 'replaced') throw new HttpError(409, record.replacedBy ? `The worker has made newer changes since, which include these: ${record.replacedBy}` : 'The worker has taken these changes back since');
    return record;
  }
  /** Tells an orchestrator session once about diffs of earlier prompts that still wait. */
  note(chatId: string, session: string | undefined): { text: string; ids: string[] } {
    const open = this.list(chatId).filter(record => open_(record.decision) && (!record.noted || record.noted !== session)).slice(-6);
    if (!open.length) return { text: '', ids: [] };
    return { ids: open.map(record => record.id), text: `\n\n[Quotient: changes that workers of earlier prompts made in copies of the project still wait for a decision. Review them with read_changes if they fit what the user wants now, then accept_changes or deny_changes:\n${open.map(record => JSON.stringify({ id: record.id, title: record.title, files: record.filesTotal, ...(record.unfinished ? { unfinished: true } : {}), decision: record.decision, created: new Date(record.createdAt).toISOString() })).join('\n')}]` };
  }
  noted(chatId: string, ids: readonly string[], session: string): void { for (const id of ids) { const record = this.get(chatId, id); if (record) this.save({ ...record, noted: session }); } }
  deny(chatId: string, id: string, reason: string): ChangeRecord {
    const undecided = this.undecided(chatId, id); if (this.applying.has(undecided.id)) throw new HttpError(409, 'These changes are being applied now');
    const record: ChangeRecord = { ...undecided, decision: 'denied', reason, decidedAt: Date.now() };
    this.save(record); return record;
  }
  /** Applies everything or nothing. One project takes one diff at a time. `also` is stored together with the decision. */
  accept(chatId: string, id: string, workspace: string, also: (record: ChangeRecord) => void = () => {}): Promise<ChangeRecord> {
    return this.queues.run(workspace, async () => {
      const record = this.undecided(chatId, id); this.applying.add(record.id);
      try {
        // What an earlier attempt could not put back comes first.
        for (const { file, journal } of this.journals()) if (journal?.workspace === workspace) {
          const left = await this.finish(file, journal);
          if (left?.retry) throw new HttpError(503, `Nothing was applied: an earlier, interrupted change to this project is not taken back completely yet. ${unrestoredText(left)}`);
        }
        // The attempt may have changed the record.
        await this.apply(this.require(chatId, record.id), workspace, also);
        return this.require(chatId, record.id);
      } catch (error) {
        if (!(error instanceof Clash)) throw error;
        const clash: ChangeRecord = { ...this.require(chatId, record.id), decision: 'conflict', conflicts: error.places.slice(0, changeLimits.conflicts).map(place => place.slice(0, 1500)) };
        this.save(clash); return clash;
      } finally { this.applying.delete(record.id); }
    });
  }

  /** What to write and delete, or where the diff and the project clash. Changes nothing. */
  private async plan(record: ChangeRecord, workspace: string): Promise<Step[]> {
    const deltas = await this.deltas(record), steps: Step[] = [], places: string[] = [];
    const ignored = await this.files.ignored(workspace, deltas.filter(delta => !delta.base || delta.from !== undefined).map(delta => delta.path));
    const now = async (path: string): Promise<CopyEntry | undefined> => { const entry = await this.files.entry(workspace, path); if (typeof entry === 'string') throw new Clash([`${quoted(path)}: ${entry} in the project`]); return entry; };
    await eachOf(deltas, async ({ path, from, base, result }) => {
      try {
        const current = await now(path);
        if (!result) {
          if (!current) return;
          if (!sameFile(current, base)) throw new Clash([`${quoted(path)}: the worker deleted it, and it was changed in the project`]);
          steps.push({ path, expect: current }); return;
        }
        const source = from === undefined ? current : await now(from);
        if (sameFile(current, result) && (from === undefined || !source)) return;
        if (ignored.has(path)) throw new Clash([`${quoted(path)}: the project ignores this path, so it was not in the copy`]);
        if (!base || from !== undefined) {
          if (current) throw new Clash([`${quoted(path)}: the worker added it, and the project now has another file there`]);
          if (!base) { steps.push({ path, write: result }); return; }
        }
        if (!source) throw new Clash([`${quoted(from ?? path)}: the worker changed it, and it was deleted or moved in the project`]);
        const write = sameFile(source, base) ? result : await this.merge(from ?? path, base, source, result);
        if (from === undefined) steps.push({ path, expect: source, write, like: path });
        else steps.push({ path: from, expect: source }, { path, write, like: from });
      } catch (error) { if (!(error instanceof Clash)) throw error; places.push(...error.places); }
    });
    if (places.length) throw new Clash(places.sort());
    // Deletions first: a folder can become a file, and a file a folder.
    return steps.sort((a, b) => Number(Boolean(a.write)) - Number(Boolean(b.write)));
  }
  private async merge(path: string, base: CopyEntry, project: CopyEntry, worker: CopyEntry): Promise<Pick<CopyEntry, 'hash' | 'kind'>> {
    if ([base, project, worker].some(entry => entry.kind === 'link')) throw new Clash([`${quoted(path)}: a link was changed on both sides`]);
    const kind = worker.kind === base.kind ? project.kind : worker.kind;
    if (worker.hash === base.hash || worker.hash === project.hash) return { hash: project.hash, kind };
    if (project.hash === base.hash) return { hash: worker.hash, kind };
    for (const entry of [base, project, worker]) if (entry.size > changeLimits.mergeBytes || (await this.store.read(entry.hash, copyLimits.fileBytes)).subarray(0, 8000).includes(0)) throw new Clash([`${quoted(path)}: a binary or very large file was changed on both sides`]);
    const directory = await ownGit(this.store), marker = 39;
    try {
      const { output, code } = await runGit(['merge-file', '-p', `--marker-size=${marker}`, '-L', 'project', '-L', 'copy', '-L', 'worker', this.store.path(project.hash), this.store.path(base.hash), this.store.path(worker.hash)], { directory, allowed: code => code <= 127 });
      if (!code) return { hash: (await this.store.put(output)).hash, kind };
      const places: string[] = []; let line = 0, side: 'both' | 'project' | 'worker' = 'both';
      // The markers end as the lines of the file do.
      for (const text of output.toString('utf8').split(/\r?\n/)) {
        if (text === `${'<'.repeat(marker)} project`) { places.push(`${quoted(path)}: both changed it around line ${line + 1}`); side = 'project'; }
        else if (side === 'project' && text === '='.repeat(marker)) side = 'worker';
        else if (side === 'worker' && text === `${'>'.repeat(marker)} worker`) side = 'both';
        else if (side !== 'worker') line++;
      }
      throw new Clash(places.length ? places.slice(0, 20) : [`${quoted(path)}: both changed the same lines`]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async apply(record: ChangeRecord, workspace: string, also: (record: ChangeRecord) => void): Promise<void> {
    let steps: Step[];
    try {
      steps = await this.plan(record, workspace);
      for (const { write } of steps) if (write && await this.store.size(write.hash) === undefined) throw new Gone();
    } catch (error) {
      if (error instanceof Gone) throw new HttpError(410, 'Nothing was applied: the files of these changes are no longer kept here, as after restoring a backup. They can still be read with read_changes');
      throw error;
    }
    // New and replaced files wait in a folder only the core can enter, on the same disk as the project.
    const root = await openWorkspace(workspace), folder = `.quotient-apply-${record.id}-${randomUUID().slice(0, 8)}`, file = join(this.store.folder, 'applying', `${record.id}.json`);
    const journal: Journal = { id: record.id, workspace, folder, steps, created: [], removed: {} }; let dir: FileHandle | undefined, placing = false;
    const note = async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 }); const handle = await open(`${file}.new`, 'w', 0o600);
      try { await handle.writeFile(JSON.stringify(journal)); await handle.sync(); } finally { await handle.close(); }
      await rename(`${file}.new`, file);
    };
    try {
      try {
        await note(); await mkdir(`/proc/self/fd/${root.fd}/${folder}`, { mode: 0o700 }); dir = await this.openFolder(root, journal);
        // Everything in it is reached through this handle: agents can rename the folder and put another in its place.
        if (!dir || (await readdir(`/proc/self/fd/${dir.fd}`)).length) throw Object.assign(new Error('Something else took the place of the folder'), { code: 'EAGAIN' });
        journal.inode = String((await dir.stat({ bigint: true })).ino);
        const waiting = `/proc/self/fd/${dir.fd}`;
        for (const [index, { write, like }] of steps.entries()) if (write) {
          const path = `${waiting}/${index}.new`;
          if (write.kind === 'link') await symlink((await this.store.read(write.hash, copyLimits.pathBytes)).toString('utf8'), path);
          else {
            // The permissions stay; only whether it can be executed is part of a diff.
            const old = like === undefined ? undefined : await look(join(workspace, like)), before = old?.isFile() ? old : undefined, bits = before ? Number(before.mode) & 0o777 : 0o664, exec = write.kind === 'exec';
            const mode = Boolean(bits & 0o100) === exec ? bits : exec ? bits | 0o100 | (bits & 0o444) >> 2 : bits & ~0o111;
            await copyFile(this.store.path(write.hash), path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); try { await this.files.share(handle, before && { uid: Number(before.uid), gid: Number(before.gid) }, mode); } finally { await handle.close(); }
          }
          const { ino, size, mtimeNs } = await lstat(path, { bigint: true }); steps[index]!.installed = { ino: String(ino), size: String(size), mtime: String(mtimeNs) };
        }
        const folders = new Set<string>();
        for (const { path, write } of steps) for (let name = dirname(path); name !== '.'; name = dirname(name)) {
          if (write) folders.add(name);
          else if (!journal.removed![name]) { const info = await look(join(workspace, name)); if (info?.isDirectory()) journal.removed![name] = { mode: Number(info.mode) & 0o7777, uid: Number(info.uid), gid: Number(info.gid) }; }
        }
        for (const name of folders) if (!(await look(join(workspace, name)))?.isDirectory()) journal.created.push(name);
        await note(); placing = true;
        const moved: { path: string; old: string; info: BigIntStats }[] = [];
        for (const [index, step] of steps.entries()) {
          const parent = await this.parent(root, step.path, Boolean(step.write)), target = `/proc/self/fd/${parent.fd}/${basename(step.path)}`;
          try {
            if (step.expect) {
              const info = await lstat(target, { bigint: true }), old = `${waiting}/${index}.old`;
              if (!sameFile(await this.files.entry(workspace, step.path) as CopyEntry | undefined, step.expect)) throw new Clash([`${quoted(step.path)}: it was changed in the project just now`]);
              await rename(target, old); moved.push({ path: step.path, old, info });
              if (!same(await lstat(old, { bigint: true }), info)) throw new Clash([`${quoted(step.path)}: it was changed in the project just now`]);
            }
            if (step.write) await place(`${waiting}/${index}.new`, target);
          } finally { await parent.close(); }
          if (!step.write) await this.removeEmpty(root, dirname(step.path));
        }
        // A program that still had an old file open may have written to it meanwhile.
        for (const { path, old, info } of moved) if (!same(await lstat(old, { bigint: true }), info)) throw new Clash([`${quoted(path)}: it was changed in the project just now`]);
        const { conflicts: _, ...rest } = record, accepted: ChangeRecord = { ...rest, decision: 'accepted', decidedAt: Date.now() };
        this.db.exec('BEGIN');
        try { this.save(accepted); also(accepted); this.db.exec('COMMIT'); } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      } catch (error) {
        const left = await this.settle(root, journal, file, dir), code = errorCode(error);
        if (left?.retry) throw new HttpError(500, `The changes were not applied, and the project could not be put back completely yet. ${unrestoredText(left)}`);
        if (error instanceof Clash) throw new Clash([...error.places, ...left?.places ?? []]);
        if (placing && ['ENOENT', 'EEXIST', 'ENOTDIR', 'ELOOP', 'ENOTEMPTY', 'EISDIR', 'EAGAIN'].includes(code)) throw new Clash(['A file or folder in the way, or a link, or a change in the project just now', ...left?.places ?? []]);
        const reason = error instanceof CopyProblem || error instanceof HttpError ? error.message : code || 'internal error';
        throw new HttpError(500, `The changes could not be applied (${reason}). ${left ? unrestoredText(left) : 'The project is as it was before.'}`);
      }
      // They are applied. What cannot be cleaned up now goes with the next start, which the journal is for.
      try { await clear(root, folder, dir!); await rm(file, { force: true }); }
      catch (error) { console.error(`Could not clean up after applying changes: ${errorCode(error) || 'unknown error'}`); }
    } finally { await dir?.close(); await root.close(); }
  }
  /** The waiting folder of this journal; undefined when it is gone, or when what has its name now is not the one the core made. */
  private async openFolder(root: FileHandle, { folder, inode }: Journal): Promise<FileHandle | undefined> {
    const dir = await open(`/proc/self/fd/${root.fd}/${folder}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(error => { if (absent(error) || errorCode(error) === 'ELOOP') return undefined; throw error; });
    if (!dir) return undefined;
    try {
      const info = await dir.stat({ bigint: true });
      // The mounts of some desktop systems do not keep owners and modes.
      const own = this.files.lenient || Number(info.uid) === process.getuid?.() && (inode !== undefined || (Number(info.mode) & 0o777) === 0o700);
      if (own && (inode === undefined || String(info.ino) === inode)) return dir;
    } catch (error) { await dir.close(); throw error; }
    await dir.close(); return undefined;
  }
  /** Opens the folder a file is in, one step at a time so that no step follows a link. */
  private async parent(root: FileHandle, path: string, create: boolean, before: Journal['removed'] = {}): Promise<FileHandle> {
    const names = path.split('/').slice(0, -1); let current = root, folder = '';
    for (const name of ['.', ...names]) {
      const inside = `/proc/self/fd/${current.fd}/${name}`; let next: FileHandle, made = false;
      try {
        if (create && name !== '.') await mkdir(inside, { mode: 0o775 }).then(() => { made = true; }, (error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
        next = await open(inside, constants.O_RDONLY | constants.O_DIRECTORY | (name === '.' ? 0 : constants.O_NOFOLLOW));
      } finally { if (current !== root) await current.close(); }
      current = next;
      if (name !== '.') folder = folder ? `${folder}/${name}` : name;
      if (made) try { const was = before[folder]; await this.files.share(next, was, was?.mode ?? 0o2775); } catch (error) { await next.close(); throw error; }
    }
    return current;
  }
  /** As git does: a folder whose last file was deleted goes too. */
  private async removeEmpty(root: FileHandle, folder: string): Promise<void> {
    for (let name = folder; name !== '.'; name = dirname(name)) {
      const parent = await this.parent(root, name, false).catch(() => undefined); if (!parent) return;
      try { await rmdir(`/proc/self/fd/${parent.fd}/${basename(name)}`); } catch { return; } finally { await parent.close(); }
    }
  }
  /** Whether a file is still exactly what was put there: the same file, with the same content. */
  private async ours(path: string, { installed, write }: Step): Promise<boolean> {
    const info = installed && await look(path);
    if (!info || String(info.ino) !== installed.ino || String(info.size) !== installed.size || String(info.mtimeNs) !== installed.mtime) return false;
    const hash = createHash('sha256');
    if (info.isSymbolicLink()) hash.update(await readlink(path)); else {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { for await (const piece of file.createReadStream({ autoClose: false })) hash.update(piece as Buffer); } finally { await file.close(); }
    }
    return hash.digest('hex') === write?.hash;
  }
  /**
   * Puts back what an unfinished apply did, from what is on the disk, so that it also works after a crash and a second time.
   * `failed`: an error stood in the way, and everything needed for another try is still there. `kept`: a newer version stays.
   */
  private async undo(root: FileHandle, journal: Journal, opened?: FileHandle): Promise<{ failed: string[]; kept: string[] }> {
    const { steps, folder, created, removed } = journal, failed: string[] = [], kept: string[] = [], skipped = new Set<number>();
    const attempt = async (path: string, work: () => Promise<void>, index?: number) => { try { await work(); } catch (error) { if (index !== undefined) skipped.add(index); failed.push(`${quoted(path)} (${errorCode(error) || 'unknown error'})`); } };
    const at = async (path: string, work: (target: string) => Promise<void>) => {
      const parent = await this.parent(root, path, false).catch(error => { if (absent(error) || errorCode(error) === 'ELOOP') return undefined; throw error; }); if (!parent) return;
      try { await work(`/proc/self/fd/${parent.fd}/${basename(path)}`); } finally { await parent.close(); }
    };
    let dir = opened; try { dir ??= await this.openFolder(root, journal); } catch (error) { return { failed: [`${quoted(folder)} (${errorCode(error) || 'unknown error'})`], kept }; }
    if (!dir) {
      // Before the first change there is nothing to put back. Later somebody took the folder away, with the files from before.
      if (steps.some(step => step.installed)) for (const step of steps) if (step.expect) await attempt(step.path, async () => {
        let there = false; await at(step.path, async target => { there = Boolean(await look(target)) && !await this.ours(target, step); });
        if (!there) kept.push(`${quoted(step.path)}: the version from before is gone with the folder`);
      });
      return { failed, kept };
    }
    const waiting = `/proc/self/fd/${dir.fd}`;
    try {
      for (const [index, step] of [...steps.entries()].reverse()) if (step.installed) await attempt(step.path, () => at(step.path, async target => {
        const info = await look(target); if (!info || String(info.ino) !== step.installed!.ino) return;
        if (await this.ours(target, step)) {
          // Moved away first, and looked at again, as somebody may be writing to it now.
          const aside = `${waiting}/${index}.undo-${randomUUID().slice(0, 8)}`; await rename(target, aside);
          if (same(await lstat(aside, { bigint: true }), info)) return;
          await place(aside, target); await rm(aside);
        }
        if (!await look(`${waiting}/${index}.old`)) kept.push(`${quoted(step.path)}: it was edited after it was put there, so it stays`);
      }), index);
      // A new folder can be where a file was.
      for (const name of [...created].sort((a, b) => b.length - a.length)) await attempt(name, () => at(name, async target => {
        await rmdir(target).catch(error => { if (!absent(error) && !['ENOTEMPTY', 'EEXIST'].includes(errorCode(error))) throw error; });
      }));
      for (const [index, { path }] of [...steps.entries()].reverse()) if (!skipped.has(index)) await attempt(path, async () => {
        const old = `${waiting}/${index}.old`, was = await look(old); if (!was) return;
        const stays = () => { kept.push(`${quoted(path)}: a newer version stays; the one from before is ${quoted(`${folder}/${index}.old`)}`); };
        const parent = await this.parent(root, path, true, removed).catch(error => { if (['EEXIST', 'ENOTDIR', 'ELOOP'].includes(errorCode(error))) return undefined; throw error; }); if (!parent) { stays(); return; }
        try {
          const target = `/proc/self/fd/${parent.fd}/${basename(path)}`, there = await look(target);
          // Put back already, but not finished.
          if (there?.ino !== was.ino) {
            if (there) { stays(); return; }
            try { await place(old, target); } catch (error) { if (errorCode(error) !== 'EEXIST') throw error; stays(); return; }
            if ((await look(target))?.ino !== was.ino) throw Object.assign(new Error('Not put back'), { code: 'EAGAIN' });
          }
          await rm(old, { force: true });
        } finally { await parent.close(); }
      });
      // Another try finds everything as it is now.
      if (failed.length) return { failed: [...failed, ...kept], kept: [] };
      await attempt(folder, async () => {
        let needed = false; const names = await readdir(waiting), spare: string[] = [];
        for (const name of names) {
          const aside = /^(\d+)\.undo-/.exec(name), step = aside && steps[Number(aside[1])];
          if (step && !await this.ours(`${waiting}/${name}`, step)) { needed = true; kept.push(`${quoted(step.path)}: it was being edited; that version is ${quoted(`${folder}/${name}`)}`); }
          else if (name.endsWith('.old')) needed = true; else spare.push(name);
        }
        if (!needed) { await clear(root, folder, dir!); return; }
        for (const name of spare) await rm(`${waiting}/${name}`, { force: true });
        // Whoever works in the project can take them from there.
        await this.files.share(dir!, undefined, 0o2775);
      });
      return { failed, kept };
    } finally { if (!opened) await dir.close(); }
  }
  /** Takes a half-applied diff back. The journal goes only when nothing is left to do, and what is left is on record. */
  private async settle(root: FileHandle, journal: Journal, file: string, dir?: FileHandle): Promise<Unrestored | undefined> {
    const { failed, kept } = await this.undo(root, journal, dir), places = failed.length ? failed : kept;
    const left: Unrestored | undefined = places.length ? { folder: journal.folder, retry: failed.length > 0, places: [...places.slice(0, 50).map(place => place.slice(0, 1500)), ...(places.length > 50 ? [`and ${places.length - 50} more`] : [])] } : undefined;
    if (left) console.error(`${places.length} files of an interrupted change could not be put back; see ${journal.folder} in the project`);
    let recorded = true;
    try { this.remember(journal.id, left); } catch { recorded = false; }
    if (!left || !left.retry && recorded) await rm(file, { force: true }).catch(error => { console.error(`Could not remove a journal: ${errorCode(error) || 'unknown error'}`); });
    return left;
  }
  private remember(id: string, left: Unrestored | undefined): void {
    const row = this.db.prepare('SELECT payload FROM changes WHERE id=?').get(id); if (!row) return;
    const { unrestored, ...record }: ChangeRecord = JSON.parse(String(row.payload));
    if (left || unrestored) this.save({ ...record, ...(left ? { unrestored: left } : {}) });
  }
  /** The diffs whose applying was interrupted. */
  private journals(): { file: string; journal?: Journal }[] {
    const folder = join(this.store.folder, 'applying'); let names: string[];
    try { names = readdirSync(folder); } catch (error) { if (absent(error)) return []; throw error; }
    return names.filter(name => name.endsWith('.json')).map(name => {
      const file = join(folder, name);
      try { return { file, journal: JSON.parse(readFileSync(file, 'utf8')) as Journal }; }
      catch (error) { console.error(`Could not read the journal of interrupted changes: ${errorCode(error) || 'not readable'}`); return { file }; }
    });
  }
  /** Ends what was interrupted: an accepted diff is complete, any other is taken back. */
  private async finish(file: string, journal: Journal): Promise<Unrestored | undefined> {
    const row = this.db.prepare('SELECT decision FROM changes WHERE id=?').get(journal.id); let root: FileHandle;
    try { root = await openWorkspace(journal.workspace); } catch (error) {
      // The project and the chat are gone.
      if (!row && absent(error)) { await rm(file, { force: true }); return undefined; }
      const left = { folder: journal.folder, retry: true, places: [`The project folder could not be opened (${errorCode(error) || 'it has moved'})`] }; this.remember(journal.id, left); return left;
    }
    try {
      if (row?.decision !== 'accepted') return await this.settle(root, journal, file);
      const dir = await this.openFolder(root, journal);
      if (dir) try { await clear(root, journal.folder, dir); } finally { await dir.close(); }
      await rm(file, { force: true }); return undefined;
    } finally { await root.close(); }
  }
  /** At the start. Which projects have to wait is known at once; `ready` waits for them. */
  recover(): Promise<void> {
    let found: ReturnType<Changes['journals']> = [];
    try { found = this.journals(); } catch (error) { console.error(`Could not look for interrupted changes: ${errorCode(error) || 'unknown error'}`); }
    const all = found.flatMap(({ file, journal }) => {
      if (!journal) return [];
      const done = this.queues.run(journal.workspace, () => this.finish(file, journal)).catch(error => { console.error(`Could not finish interrupted changes: ${errorCode(error) || 'unknown error'}`); });
      const both = Promise.all([this.recovering.get(journal.workspace), done]); this.recovering.set(journal.workspace, both);
      void both.then(() => { if (this.recovering.get(journal.workspace) === both) this.recovering.delete(journal.workspace); });
      return [both];
    });
    return Promise.all(all).then(() => {});
  }
  /** Waits until interrupted changes in this project were taken back, and returns what its orchestrator has to know. */
  async ready(workspace: string, signal?: AbortSignal): Promise<string> {
    const waits = [...this.recovering].filter(([folder]) => within(folder, workspace) || within(workspace, folder)).map(([, done]) => done);
    if (waits.length) {
      const timer = new AbortController(), stop = () => timer.abort(); if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
      const late = await Promise.race([Promise.all(waits).then(() => false), delay(changeLimits.recoveryWaitMs, true, { signal: timer.signal }).catch(() => false)]);
      signal?.removeEventListener('abort', stop); stop(); signal?.throwIfAborted();
      if (late) return '\n\n[Quotient: changes to this project were interrupted, and taking them back is still under way. Files may be half changed and may change by themselves. Tell the user.]';
    }
    const left: string[] = [];
    for (const row of this.db.prepare("SELECT changes.payload AS payload FROM changes JOIN chats ON chats.id=changes.chat_id WHERE chats.workspace=? AND json_extract(changes.payload,'$.unrestored') IS NOT NULL ORDER BY changes.ts DESC LIMIT 5").all(workspace)) {
      const record: ChangeRecord = JSON.parse(String(row.payload)), { unrestored } = record;
      // Whoever took over what is in the folder removes it, and with it this note.
      if (!unrestored!.retry && !await look(join(workspace, unrestored!.folder)).catch(() => true)) { this.remember(record.id, undefined); continue; }
      left.push(`- ${quoted(record.title)}, ${record.id}: ${unrestoredText(unrestored!)}`);
    }
    return left.length ? `\n\n[Quotient: applying changes of a worker to this project was interrupted, and not everything could be put back. Look at these files before you go on, and tell the user:\n${left.join('\n')}]` : '';
  }
  /** Drops diffs past their time, and returns the contents the others still need. An error while reading those drops nothing. */
  async expire(now = Date.now()): Promise<Set<string>> {
    const kept = new Set<string>(), ids = new Set<string>(), past: string[] = [];
    for (const row of this.db.prepare('SELECT id,ts,decision,payload FROM changes').all()) {
      const open = open_(row.decision as Decision);
      if (Number(row.ts) < now - (open ? changeLimits.undecidedMs : changeLimits.decidedMs)) { past.push(String(row.id)); continue; }
      ids.add(String(row.id)); if (!open) continue;
      const record: ChangeRecord = JSON.parse(String(row.payload)); kept.add(record.delta); kept.add(record.result);
      try { for (const { base, result } of await this.deltas(record)) for (const entry of [base, result]) if (entry) kept.add(entry.hash); }
      // Its files are gone already, as after restoring a backup.
      catch (error) { if (!(error instanceof Gone)) throw error; }
    }
    for (const id of past) this.db.prepare('DELETE FROM changes WHERE id=?').run(id);
    for (const name of await readdir(join(this.store.folder, 'patches')).catch(() => [])) {
      const path = join(this.store.folder, 'patches', name);
      // One being written has no row yet.
      if (!ids.has(basename(name, '.patch')) && ((await lstat(path).catch(() => undefined))?.mtimeMs ?? now) < now - day) await rm(path, { force: true });
    }
    return kept;
  }
}
/** What to do about files that could not be put back. */
export const unrestoredText = ({ folder, retry, places }: Unrestored): string => `${places.join('; ')}. ${retry ? `The files from before are in ${quoted(folder)} in the project, which only Quotient can open. It tries again before the next accept_changes and at its next start` : `When nothing in ${quoted(folder)} is needed any more, delete that folder`}.`;
/** Removes the waiting folder with its files. By name only an empty folder ever goes. */
async function clear(root: FileHandle, folder: string, dir: FileHandle): Promise<void> {
  for (const name of await readdir(`/proc/self/fd/${dir.fd}`)) await rm(`/proc/self/fd/${dir.fd}/${name}`, { force: true });
  const path = `/proc/self/fd/${root.fd}/${folder}`;
  if ((await look(path))?.ino === (await dir.stat({ bigint: true })).ino) await rmdir(path);
}
const same = (a: BigIntStats, b: BigIntStats) => a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
/** Gives a waiting file its name, never over another file. */
async function place(from: string, to: string): Promise<void> {
  try { await link(from, to); }
  catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    if (await look(to)) throw Object.assign(new Error('Something is in the way'), { code: 'EEXIST' });
    await rename(from, to);
  }
}
/** Where each file begins in a patch. Lines of content always start with another character. */
async function sectionStarts(path: string): Promise<number[]> {
  const starts: number[] = [], mark = Buffer.from('\ndiff --git '); let rest = Buffer.from('\n'), offset = -1;
  for await (const piece of createReadStream(path, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    const data = Buffer.concat([rest, piece]);
    for (let at = data.indexOf(mark); at >= 0; at = data.indexOf(mark, at + 1)) starts.push(offset + at + 1);
    rest = data.subarray(Math.max(0, data.length - mark.length + 1)); offset += data.length - rest.length;
  }
  return starts;
}
