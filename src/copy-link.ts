import { createHash, type Hash } from 'node:crypto';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import { z } from 'zod';
import type { BlobStore } from './blob-store.js';
import { CopyProblem, copyLimits, linkProblem, readManifest, type CopyEntry, type Manifest } from './copy-paths.js';

const deflate = promisify(deflateRaw) as (data: Buffer, options: { level: number }) => Promise<Buffer>;
const inflate = promisify(inflateRaw) as (data: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>;
/** One piece, before it is compressed. As base64 it stays below the largest message of the link, also when it does not compress. */
export const pieceBytes = 512 * 1024;
const packed = z.string().max(740_000);
const hash = z.string().regex(/^[0-9a-f]{64}$/), offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), task = z.uuid();
export const copyMethods = {
  copyList: z.object({ task, hash, size: z.number().int().min(1).max(copyLimits.manifestBytes), offset, data: packed }),
  copyMissing: z.object({ task }),
  copyFiles: z.object({ task, offset, data: packed }),
  copyResult: z.object({ task }),
  copyRead: z.object({ task, part: z.enum(['list', 'files']), hash, offset }),
};
const received = z.object({ received: offset });
const missing = z.object({ missing: z.array(z.number().int().min(0).max(copyLimits.files)).max(copyLimits.files), received: offset, total: offset });
const result = z.discriminatedUnion('state', [
  z.object({ state: z.literal('collecting') }), z.object({ state: z.literal('failed'), problem: z.string().max(1000) }),
  z.object({ state: z.literal('ready'), hash, size: z.number().int().min(1).max(copyLimits.manifestBytes), left_out: z.number().int().min(0).max(1_000_000_000).optional() }),
]);
const piece = z.object({ data: packed });
export type CopyAnswer = z.infer<typeof result>;
type Content = Pick<CopyEntry, 'hash' | 'size'>;

const pack = async (data: Buffer) => (await deflate(data, { level: 4 })).toString('base64');
/** Never more than one piece, whatever the sender claims. */
async function unpack(data: string): Promise<Buffer> {
  try { return await inflate(Buffer.from(data, 'base64'), { maxOutputLength: pieceBytes }); } catch { throw new CopyProblem('A piece of the copy is not readable'); }
}
/** The contents of these files, each once, in order. */
export const distinct = (files: readonly CopyEntry[], without: ReadonlySet<string> = new Set()): Content[] => {
  const seen = new Set(without); return files.filter(file => !seen.has(file.hash) && seen.add(file.hash)).map(({ hash, size }) => ({ hash, size }));
};
/** Kept contents, read as if they were one long file. */
export class Joined {
  private ends: number[] = []; readonly total: number;
  constructor(private store: BlobStore, private contents: readonly Content[]) { let end = 0; for (const content of contents) this.ends.push(end += content.size); this.total = end; }
  async read(offset: number): Promise<Buffer> {
    let low = 0, high = this.ends.length;
    while (low < high) { const middle = (low + high) >> 1; if (this.ends[middle]! <= offset) low = middle + 1; else high = middle; }
    const data = Buffer.allocUnsafe(Math.min(pieceBytes, Math.max(0, this.total - offset))); let filled = 0;
    for (let index = low; filled < data.length; index++) {
      const { hash, size } = this.contents[index]!; if (!size) continue;
      const file = await this.store.open(hash).catch(() => { throw new CopyProblem('The files of this copy are no longer kept'); });
      try {
        for (let at = offset + filled - (this.ends[index]! - size); at < size && filled < data.length;) {
          const { bytesRead } = await file.read(data, filled, Math.min(size - at, data.length - filled), at);
          if (!bytesRead) throw new CopyProblem('A kept file is damaged');
          at += bytesRead; filled += bytesRead;
        }
      } finally { await file.close(); }
    }
    return data;
  }
}
/** Takes that long file apart again. Every content is kept only when its hash is right. */
export class Parts {
  offset = 0; readonly total: number;
  private index = 0; private left = 0; private current: { file: FileHandle; path: string; hash: Hash } | undefined;
  constructor(private store: BlobStore, private contents: readonly Content[]) { this.total = contents.reduce((sum, content) => sum + content.size, 0); }
  async write(data: Buffer): Promise<void> {
    if (this.offset + data.length > this.total) throw new CopyProblem('The copy is longer than announced');
    let at = 0;
    do {
      const content = this.contents[this.index]; if (!content) return;
      if (!this.current) { const path = await this.store.temporary(); this.current = { path, file: await open(path, 'wx', 0o600), hash: createHash('sha256') }; this.left = content.size; }
      const piece = data.subarray(at, at + this.left);
      this.current.hash.update(piece); await this.current.file.writeFile(piece); at += piece.length; this.left -= piece.length; this.offset += piece.length;
      if (!this.left) {
        const { file, path, hash } = this.current; await file.close(); this.current = undefined;
        if (hash.digest('hex') !== content.hash) { await rm(path, { force: true }); throw new CopyProblem('A file of the copy does not have the announced content'); }
        await this.store.adopt(path, content.hash); this.index++;
      }
    } while (at < data.length || this.contents[this.index]?.size === 0);
  }
  /** Files without content need no piece of their own. */
  async start(): Promise<this> { await this.write(Buffer.alloc(0)); return this; }
  async drop(): Promise<void> { const current = this.current; this.current = undefined; if (current) { await current.file.close().catch(() => {}); await rm(current.path, { force: true }); } }
}

/** Where links lead is only known once their contents are there. */
async function checkLinks(store: BlobStore, { files }: Manifest): Promise<void> {
  for (const file of files) if (file.kind === 'link') { const problem = linkProblem(file.path, (await store.read(file.hash, copyLimits.pathBytes)).toString('utf8')); if (problem) throw new CopyProblem(`A link in the copy is not allowed: ${problem}`); }
}

type Upload = { address: string; hash: string; store: BlobStore; list?: Parts; manifest?: Manifest; missing: number[]; parts?: Parts; touched: number; line: Promise<unknown> };
/** The side a copy is sent to. Every upload belongs to the environment that began it. */
export class CopyReceiver {
  private uploads = new Map<string, Upload>();
  constructor(private storeOf: (address: string) => BlobStore) {}
  private async inLine<T>(upload: Upload, key: string, work: () => Promise<T>): Promise<T> {
    upload.touched = Date.now();
    const turn = upload.line.then(work); upload.line = turn.catch(() => {});
    // A wrong piece ends the upload: what follows cannot be right.
    try { return await turn; } catch (error) { if (this.uploads.get(key) === upload) this.uploads.delete(key); await upload.list?.drop(); await upload.parts?.drop(); throw error; }
  }
  private find(address: string, task: string): { upload: Upload; key: string } {
    const key = `${address}\0${task}`, upload = this.uploads.get(key);
    if (!upload) throw new CopyProblem(unknownUpload); return { upload, key };
  }
  has(address: string, task: string): boolean { return this.uploads.has(`${address}\0${task}`); }
  async list(address: string, { task, hash, size, offset, data }: z.infer<typeof copyMethods.copyList>): Promise<{ received: number }> {
    const key = `${address}\0${task}`; let upload = this.uploads.get(key);
    if (!upload) {
      if ([...this.uploads.values()].filter(other => other.address === address).length >= 4) throw new CopyProblem(tooManyCopies);
      upload = { address, hash, store: this.storeOf(address), missing: [], touched: Date.now(), line: Promise.resolve() }; this.uploads.set(key, upload);
    } else if (upload.hash !== hash) throw new CopyProblem('This task already has another copy');
    const own = upload;
    return this.inLine(own, key, async () => {
      if (own.manifest) return { received: size };
      if (!own.list && await own.store.size(hash) === undefined) { await own.store.room(size); own.list = await new Parts(own.store, [{ hash, size }]).start(); }
      if (own.list) { if (own.list.offset === offset && data) await own.list.write(await unpack(data)); if (own.list.offset < own.list.total) return { received: own.list.offset }; }
      own.manifest = readManifest(await own.store.read(hash, copyLimits.manifestBytes)); delete own.list;
      const wanted = new Set<string>(), seen = new Set<string>();
      for (const file of own.manifest.files) if (!seen.has(file.hash)) { seen.add(file.hash); if (await own.store.size(file.hash) !== file.size) wanted.add(file.hash); }
      const contents: Content[] = []; own.manifest.files.forEach((file, index) => { if (wanted.delete(file.hash)) { own.missing.push(index); contents.push(file); } });
      await own.store.room(contents.reduce((sum, file) => sum + file.size, 0));
      own.parts = await new Parts(own.store, contents).start();
      return { received: size };
    });
  }
  missing(address: string, { task }: { task: string }): Promise<z.infer<typeof missing>> {
    const { upload, key } = this.find(address, task);
    return this.inLine(upload, key, async () => { if (!upload.parts) throw new CopyProblem('The list of files is not complete'); return { missing: upload.missing, received: upload.parts.offset, total: upload.parts.total }; });
  }
  files(address: string, { task, offset, data }: z.infer<typeof copyMethods.copyFiles>): Promise<{ received: number }> {
    const { upload, key } = this.find(address, task);
    return this.inLine(upload, key, async () => {
      if (!upload.parts) throw new CopyProblem('The list of files is not complete');
      // A piece that was sent twice, or too early, changes nothing; the answer says where to go on.
      if (upload.parts.offset === offset) await upload.parts.write(await unpack(data));
      return { received: upload.parts.offset };
    });
  }
  /** The finished copy of a task, for its worker. */
  take(address: string, task: string, hash: string): { manifest: Manifest; store: BlobStore } {
    const { upload, key } = this.find(address, task);
    if (upload.hash !== hash || !upload.manifest || !upload.parts || upload.parts.offset < upload.parts.total) throw new CopyProblem('The copy of the project has not arrived completely');
    this.uploads.delete(key); return { manifest: upload.manifest, store: upload.store };
  }
  async drop(matches: (address: string, task: string, touched: number) => boolean): Promise<void> {
    for (const [key, upload] of this.uploads) if (matches(upload.address, key.slice(upload.address.length + 1), upload.touched)) {
      this.uploads.delete(key); await upload.line; await upload.list?.drop(); await upload.parts?.drop();
    }
  }
}
export const unknownUpload = 'This copy is not known here';
export const tooManyCopies = 'Too many copies are being sent at once';

type Ask = (method: keyof typeof copyMethods, params: Record<string, unknown>) => Promise<unknown>;
/** Reads what the other computer answered; anything else than expected is its fault, not a reason to try again. */
function answer<T>(schema: z.ZodType<T>, value: unknown): T { const parsed = schema.safeParse(value); if (!parsed.success) throw new CopyProblem('The other computer gave an answer that cannot be right'); return parsed.data; }
/** Sends a state; goes on where the other side stopped, so it can simply be called again after a lost connection. */
export async function sendCopy(ask: Ask, store: BlobStore, task: string, hash: string): Promise<{ sent: number }> {
  const data = await store.read(hash, copyLimits.manifestBytes), { files } = readManifest(data), list = new Joined(store, [{ hash, size: data.length }]);
  // An empty first piece asks how much is there already.
  for (let at = 0, next = 0, first = true; first || at < list.total; first = false) {
    next = answer(received, await ask('copyList', { task, hash, size: list.total, offset: at, data: first ? '' : await pack(await list.read(at)) })).received;
    if (next > list.total || !first && next <= at) throw new CopyProblem('The other computer does not take the copy');
    at = next;
  }
  const wanted = answer(missing, await ask('copyMissing', { task })), contents = wanted.missing.map(index => files[index]);
  if (contents.some(file => !file)) throw new CopyProblem('The other computer asked for a file that is not in the copy');
  const joined = new Joined(store, contents as CopyEntry[]);
  for (let at = wanted.received; at < joined.total;) {
    const next = answer(received, await ask('copyFiles', { task, offset: at, data: await pack(await joined.read(at)) })).received;
    if (next > joined.total || next <= at) throw new CopyProblem('The other computer does not take the copy');
    at = next;
  }
  return { sent: joined.total };
}

/** The state a worker ended with, on the side it worked on. */
export class CopyResult {
  private contents: Joined; private list: Joined;
  constructor(store: BlobStore, readonly hash: string, readonly size: number, base: Manifest, ended: Manifest, readonly leftOut: number) {
    this.list = new Joined(store, [{ hash, size }]); this.contents = new Joined(store, distinct(ended.files, new Set(base.files.map(file => file.hash))));
  }
  async read({ part, hash, offset }: z.infer<typeof copyMethods.copyRead>): Promise<{ data: string }> {
    if (hash !== this.hash) throw new CopyProblem('The worker has a newer result');
    return { data: await pack(await (part === 'list' ? this.list : this.contents).read(offset)) };
  }
}
/** Progress of a result that is being fetched; kept between attempts so that a lost connection costs one piece. */
export type Fetching = { hash?: string; list?: Parts; manifest?: Manifest; parts?: Parts };
/** Fetches and checks what the worker ended with. Undefined while the other side is still collecting it. */
export async function fetchResult(ask: Ask, store: BlobStore, task: string, base: Manifest, state: Fetching): Promise<{ manifest: Manifest; leftOut: number } | undefined> {
  const ready = answer(result, await ask('copyResult', { task }));
  if (ready.state === 'collecting') return undefined;
  if (ready.state === 'failed') throw new CopyProblem(ready.problem);
  if (state.hash !== ready.hash) { await dropFetching(state); state.hash = ready.hash; }
  const take = async (part: 'list' | 'files', parts: Parts) => {
    while (parts.offset < parts.total) {
      const data = await unpack(answer(piece, await ask('copyRead', { task, part, hash: ready.hash, offset: parts.offset })).data);
      if (!data.length) throw new CopyProblem('The other computer sent an incomplete result');
      await parts.write(data);
    }
  };
  if (!state.manifest) {
    await store.room(ready.size); state.list ??= await new Parts(store, [{ hash: ready.hash, size: ready.size }]).start(); await take('list', state.list);
    state.manifest = readManifest(await store.read(ready.hash, copyLimits.manifestBytes));
  }
  if (!state.parts) {
    const sizes = new Map(base.files.map(file => [file.hash, file.size])); if (state.manifest.files.some(file => (sizes.get(file.hash) ?? file.size) !== file.size)) throw new CopyProblem('The result contradicts the copy');
    // Everything that was not sent is asked for, even when it is known here: whoever names a content must have it.
    const contents = distinct(state.manifest.files, new Set(sizes.keys()));
    await store.room(contents.reduce((sum, file) => sum + file.size, 0)); state.parts = await new Parts(store, contents).start();
  }
  await take('files', state.parts); await checkLinks(store, state.manifest);
  return { manifest: state.manifest, leftOut: ready.left_out ?? 0 };
}
export async function dropFetching(state: Fetching): Promise<void> { await state.list?.drop(); await state.parts?.drop(); delete state.hash; delete state.list; delete state.manifest; delete state.parts; }
