import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, opendir, readFile, rename, rm, stat, statfs, utimes, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { CopyProblem } from './copy-paths.js';

/** Room that stays free on the disk, whatever the limit of the store says. */
const keepFree = 512 * 1024 ** 2;
const small = 1024 ** 2;
/** The content is not there, as opposed to an error while reading it. */
export class Gone extends CopyProblem { constructor() { super('The files of this copy are no longer kept'); } }
const missing = (error: NodeJS.ErrnoException): undefined => { if (error.code === 'ENOENT') return undefined; throw error; };
const isHash = (hash: string) => /^[0-9a-f]{64}$/.test(hash);

/** File contents under their SHA-256, in a folder only the core can read. Equal contents are kept once. */
export class BlobStore {
  private bytes: number | undefined;
  private ready: Promise<void> | undefined;
  constructor(readonly folder: string, readonly limit: number) {}

  private prepare(): Promise<void> {
    return this.ready ??= (async () => {
      await mkdir(join(this.folder, 'blobs'), { recursive: true, mode: 0o700 }); await chmod(this.folder, 0o700);
      // Nothing is being written at the start: these are leftovers.
      await rm(join(this.folder, 'tmp'), { recursive: true, force: true }); await mkdir(join(this.folder, 'tmp'), { mode: 0o700 });
      let bytes = 0; for await (const blob of this.blobs()) bytes += blob.size;
      this.bytes = bytes;
    })().catch(error => { this.ready = undefined; throw error; });
  }
  path(hash: string): string {
    if (!isHash(hash)) throw new CopyProblem('Not a content hash');
    return join(this.folder, 'blobs', hash.slice(0, 2), hash);
  }
  async temporary(): Promise<string> { await this.prepare(); return join(this.folder, 'tmp', randomUUID()); }
  /** The size of a kept content, and a sign that it is in use. */
  async size(hash: string): Promise<number | undefined> {
    await this.prepare();
    const info = await stat(this.path(hash)).catch(missing);
    if (info && info.mtimeMs < Date.now() - 10 * 60_000) { const now = new Date(); await utimes(this.path(hash), now, now); }
    return info?.size;
  }
  /** Refuses early when this many more bytes do not fit. */
  async room(extra: number): Promise<void> {
    await this.prepare();
    if (this.bytes! + extra > this.limit) throw new CopyProblem(`The storage for project copies is full (${Math.round(this.limit / 1024 ** 3 * 10) / 10} GiB)`);
    const disk = await statfs(this.folder);
    if (disk.bavail * disk.bsize < extra + keepFree) throw new CopyProblem('There is not enough free space on the disk for a project copy');
  }
  /** Keeps a finished temporary file under its hash. */
  async adopt(temporary: string, hash: string): Promise<void> {
    const target = this.path(hash), { size } = await stat(temporary);
    if (await this.size(hash) !== undefined) { await rm(temporary, { force: true }); return; }
    if (this.bytes! + size > this.limit) { await rm(temporary, { force: true }); await this.room(size); }
    await mkdir(join(this.folder, 'blobs', hash.slice(0, 2)), { recursive: true, mode: 0o700 });
    await rename(temporary, target); this.bytes! += size;
  }
  async put(data: Buffer): Promise<{ hash: string; size: number }> {
    const hash = createHash('sha256').update(data).digest('hex');
    if (await this.size(hash) === undefined) {
      const temporary = await this.temporary(), file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(data); } finally { await file.close(); }
      await this.adopt(temporary, hash);
    }
    return { hash, size: data.byteLength };
  }
  /** Keeps what an open file holds. The hash is that of the bytes kept, even when the file changes meanwhile. */
  async putFile(file: FileHandle, expected: number, maxBytes: number): Promise<{ hash: string; size: number }> {
    const buffer = Buffer.allocUnsafe(Math.min(small, expected + 1));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    // All of it in one read, as with almost every file.
    if (bytesRead < buffer.length) return this.put(buffer.subarray(0, bytesRead));
    const pass = async (each: (piece: Buffer) => Promise<void>) => {
      const hash = createHash('sha256'); let size = 0;
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
        if (!bytesRead) return { hash: hash.digest('hex'), size };
        size += bytesRead; if (size > maxBytes) throw new CopyProblem('A file grew past the limit while it was being copied');
        const piece = buffer.subarray(0, bytesRead); hash.update(piece); await each(piece);
      }
    };
    const first = await pass(async () => {});
    if (await this.size(first.hash) !== undefined) return first;
    const temporary = await this.temporary(), output = await open(temporary, 'wx', 0o600);
    try {
      const kept = await pass(async piece => { await output.writeFile(piece); });
      await output.close(); await this.adopt(temporary, kept.hash); return kept;
    } catch (error) { await output.close().catch(() => {}); await rm(temporary, { force: true }); throw error; }
  }
  async read(hash: string, maxBytes: number): Promise<Buffer> {
    await this.prepare();
    const data = await readFile(this.path(hash)).catch(missing); if (!data) throw new Gone();
    if (data.byteLength > maxBytes) throw new CopyProblem('A kept file is larger than expected');
    return data;
  }
  open(hash: string): Promise<FileHandle> { return open(this.path(hash), constants.O_RDONLY); }

  private async *blobs(): AsyncGenerator<{ hash: string; size: number; used: number }> {
    for await (const group of await opendir(join(this.folder, 'blobs'))) {
      if (!group.isDirectory()) continue;
      for await (const entry of await opendir(join(this.folder, 'blobs', group.name))) {
        const info = await stat(join(this.folder, 'blobs', group.name, entry.name)).catch(() => undefined);
        if (info && isHash(entry.name)) yield { hash: entry.name, size: info.size, used: info.mtimeMs };
      }
    }
  }
  /** Removes contents nobody refers to, except those used since `before`. */
  async sweep(kept: ReadonlySet<string>, before: number): Promise<void> {
    await this.prepare();
    for await (const blob of this.blobs()) if (!kept.has(blob.hash) && blob.used < before) {
      await rm(this.path(blob.hash), { force: true }); this.bytes! -= blob.size;
    }
  }
}
