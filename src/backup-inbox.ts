/**
 * Backups received from paired computers (docs/19-backup.md). The sender is paired, not trusted: it names nothing
 * here, and size and number are bounded. Whether it may send at all is the caller's to check.
 */
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const receivedKept = 7;
const receivedPattern = /^backup-\d{8}T\d{9}Z-[a-f0-9]{16}\.qtbk$/;
export const defaultReceiveLimit = 4 * 1024 ** 3;

export type Received = { count: number; bytes: number; lastAt: number | null };

export class BackupInbox {
  private readonly queue = new Map<string, Promise<unknown>>();
  constructor(readonly directory: string, private readonly limit = defaultReceiveLimit) {}

  /** A folder per computer, named by us. */
  folder(address: string): string { return join(this.directory, createHash('sha256').update(address).digest('hex').slice(0, 16)); }

  private serial<T>(address: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queue.get(address) ?? Promise.resolve()).then(work, work);
    this.queue.set(address, next.catch(() => undefined));
    return next;
  }
  private async names(address: string): Promise<string[]> {
    const names = await readdir(this.folder(address)).catch(error => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
    return names.filter(name => receivedPattern.test(name)).sort();
  }
  private async unfinished(address: string): Promise<{ id: string; size: number; at: number } | undefined> {
    try {
      const { id, size } = JSON.parse(await readFile(join(this.folder(address), '.partial.json'), 'utf8'));
      return { id, size, at: (await stat(join(this.folder(address), '.partial'))).size };
    } catch { return undefined; }
  }

  /** Says how much of this backup is already here, so an interrupted transfer goes on where it stopped. */
  begin(address: string, id: string, size: number): Promise<{ offset: number; done: boolean }> {
    return this.serial(address, async () => {
      if (size > this.limit) throw new Error(`The backup is larger than this computer accepts (${Math.floor(this.limit / 1024 ** 2)} MB)`);
      const folder = this.folder(address);
      if ((await this.names(address)).some(name => name.endsWith(`-${id.slice(0, 16)}.qtbk`))) return { offset: size, done: true };
      const current = await this.unfinished(address);
      if (current?.id === id && current.size === size && current.at <= size) return { offset: current.at, done: false };
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await rm(join(folder, '.partial'), { force: true });
      await writeFile(join(folder, '.partial'), '', { mode: 0o600, flag: 'wx' });
      await writeFile(join(folder, '.partial.json'), JSON.stringify({ id, size }), { mode: 0o600 });
      return { offset: 0, done: false };
    });
  }

  chunk(address: string, id: string, offset: number, data: Buffer): Promise<void> {
    return this.serial(address, async () => {
      const current = await this.unfinished(address);
      if (current?.id !== id) throw new Error('This backup was not started');
      // A repeat after a lost answer.
      if (offset + data.length <= current.at) return;
      if (offset !== current.at || offset + data.length > current.size) throw new Error('The backup arrived out of order');
      const file = await open(join(this.folder(address), '.partial'), constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
      try { await file.writeFile(data); } finally { await file.close(); }
    });
  }

  end(address: string, id: string, now = new Date()): Promise<{ name: string }> {
    return this.serial(address, async () => {
      const current = await this.unfinished(address);
      const done = (await this.names(address)).find(name => name.endsWith(`-${id.slice(0, 16)}.qtbk`));
      if (current?.id !== id) { if (done) return { name: done }; throw new Error('This backup was not started'); }
      const folder = this.folder(address), partial = join(folder, '.partial');
      const hash = createHash('sha256');
      for await (const part of createReadStream(partial)) hash.update(part as Buffer);
      const digest = hash.digest('hex');
      if (current.at !== current.size || digest !== id) {
        await rm(partial, { force: true }); await rm(join(folder, '.partial.json'), { force: true });
        throw new Error('The backup arrived damaged');
      }
      const name = `backup-${now.toISOString().replace(/[-:.]/g, '')}-${digest.slice(0, 16)}.qtbk`;
      const file = await open(partial, 'r+');
      try { await file.sync(); } finally { await file.close(); }
      await rename(partial, join(folder, name));
      await rm(join(folder, '.partial.json'), { force: true });
      // Never the one just written, even if the clock went backwards.
      for (const old of (await this.names(address)).filter(other => other !== name).reverse().slice(receivedKept - 1)) await rm(join(folder, old), { force: true });
      return { name };
    });
  }

  /** Drops a transfer that is under way; what was received whole stays. */
  abandon(address: string): Promise<void> {
    return this.serial(address, async () => {
      for (const name of ['.partial', '.partial.json']) await rm(join(this.folder(address), name), { force: true });
    });
  }

  async summary(address: string): Promise<Received> {
    const names = await this.names(address);
    let bytes = 0, lastAt: number | null = null;
    for (const name of names) {
      const info = await stat(join(this.folder(address), name));
      bytes += info.size; lastAt = Math.max(lastAt ?? 0, info.mtimeMs);
    }
    return { count: names.length, bytes, lastAt };
  }
}
