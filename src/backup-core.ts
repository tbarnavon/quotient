/**
 * The core's side of backups (docs/19-backup.md): what the app shows and changes, and sending the encrypted copy to
 * the chosen computer. The backup itself is made by the backup container.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { newRecoveryCode, keyId } from './backup-crypto.js';
import { newestCopy, offsiteFile, outboxName, readJson, readOffsite, requestFile, statusFile, writeJson, type Offsite, type Published } from './backup-service.js';
import { HttpError } from './http.js';
import type { RemoteEnvironments } from './remote.js';

const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('now') }).strict(),
  z.object({ action: z.literal('enable'), address: z.string().min(1).max(100) }).strict(),
  z.object({ action: z.literal('disable') }).strict(),
  z.object({ action: z.literal('receive'), address: z.string().min(1).max(100), allowed: z.boolean() }).strict(),
]);

const chunkSize = 192 * 1024, chunkTimeout = 120_000, firstRetry = 60_000, longestRetry = 30 * 60_000;
type Sent = { sent?: { file: string; at: number; size: number }; failure?: { at: number; error: string } };
/** Whether the service said anything lately. */
const alive = 2 * 60_000;

export class CoreBackups {
  private timer?: NodeJS.Timeout;
  private sending: Promise<void> | undefined;
  private progress: number | null = null;
  private retryAt = 0;
  private attempts = 0;
  private wasOpen = false;
  private closing = new AbortController();

  constructor(private readonly control: string, private readonly share: string, private readonly remote: RemoteEnvironments) {}

  start(every = 15_000): void {
    this.timer ??= setInterval(() => void this.send(), every).unref();
  }
  async close(): Promise<void> {
    clearInterval(this.timer);
    this.closing.abort(new Error('Quotient is stopping'));
    await this.sending;
  }

  private async state(): Promise<Sent> { return await readJson(join(this.control, 'offsite-state.json')).catch(() => undefined) as Sent | undefined ?? {}; }
  private async saveState(state: Sent): Promise<void> {
    await mkdir(this.control, { recursive: true, mode: 0o700 });
    await writeJson(join(this.control, 'offsite-state.json'), state);
  }
  private async published(): Promise<Published | undefined> {
    return await readJson(join(this.share, statusFile)).catch(() => undefined) as Published | undefined;
  }

  async view(recoveryCode?: string) {
    const status = await this.published(), offsite = await readOffsite(this.control), state = await this.state();
    const environments = this.remote.environments();
    const time = (value: string | undefined) => value ? Date.parse(value) : null;
    const peer = offsite && environments.find(entry => entry.address === offsite.address);
    const newest = offsite && await newestCopy(this.share, keyId(Buffer.from(offsite.key, 'base64')));
    const sent = state.sent && state.sent.file === newest;
    return {
      available: Boolean(status && Date.now() - status.seen < alive),
      running: status?.running ?? false,
      lastSuccessAt: time(status?.lastSuccess),
      size: status?.size ?? null,
      lastFailure: status?.lastFailure ? { at: Date.parse(status.lastFailure.at), error: status.lastFailure.error } : null,
      offsite: offsite ? {
        address: offsite.address,
        name: peer?.name ?? offsite.name,
        state: this.progress !== null ? 'sending' as const
          : status?.copyError || (state.failure && !sent) ? 'failed' as const
          : sent ? 'sent' as const
          : !newest ? 'preparing' as const
          : 'waiting' as const,
        progress: this.progress,
        sentAt: state.sent?.at ?? null,
        size: state.sent?.size ?? null,
        error: status?.copyError ?? (sent ? null : state.failure?.error ?? null),
      } : null,
      computers: await Promise.all(environments.map(async entry => ({
        address: entry.address, name: entry.name, online: entry.online,
        receiveAllowed: this.remote.backupsAllowed(entry.address),
        received: await this.remote.inbox.summary(entry.address),
      }))),
      ...(recoveryCode ? { recoveryCode } : {}),
    };
  }

  private async requestBackup(): Promise<void> {
    await mkdir(this.control, { recursive: true, mode: 0o700 });
    await writeJson(join(this.control, requestFile), { at: Date.now() });
  }

  async apply(raw: unknown) {
    const request = action.parse(raw);
    switch (request.action) {
      case 'now':
        if (!(await this.view()).available) throw new HttpError(409, 'No backup service is running on this server');
        this.retryAt = 0;
        await this.requestBackup();
        break;
      case 'enable': {
        if (await readOffsite(this.control)) throw new HttpError(409, 'Backups on another computer are already on. Turn them off first.');
        if (!(await this.view()).available) throw new HttpError(409, 'No backup service is running on this server');
        const peer = this.remote.environments().find(entry => entry.address === request.address);
        if (!peer) throw new HttpError(404, 'Unknown environment');
        const { code, key } = newRecoveryCode();
        await mkdir(this.control, { recursive: true, mode: 0o700 });
        await rm(join(this.control, 'offsite-state.json'), { force: true });
        const offsite: Offsite = { version: 1, address: peer.address, name: peer.name, key: key.toString('base64') };
        await writeJson(join(this.control, offsiteFile), offsite);
        this.retryAt = 0; this.attempts = 0;
        await this.requestBackup();
        return this.view(code);
      }
      case 'disable':
        await rm(join(this.control, offsiteFile), { force: true });
        await rm(join(this.control, 'offsite-state.json'), { force: true });
        break;
      case 'receive':
        this.remote.allowBackups(request.address, request.allowed);
        break;
    }
    return this.view();
  }

  /** Sends the newest copy if it has not arrived yet. A computer that is off is simply tried again later. */
  send(): Promise<void> {
    this.sending ??= this.attempt().catch(error => console.error(`Sending the backup failed: ${(error as Error).message}`)).finally(() => { this.sending = undefined; });
    return this.sending;
  }

  private async attempt(): Promise<void> {
    const offsite = await readOffsite(this.control);
    if (!offsite) return;
    const isOpen = this.remote.environments().some(entry => entry.address === offsite.address && entry.open);
    // Back after being away: no reason to wait.
    if (isOpen && !this.wasOpen) this.retryAt = 0;
    this.wasOpen = isOpen;
    const name = await newestCopy(this.share, keyId(Buffer.from(offsite.key, 'base64')));
    const state = await this.state();
    if (!isOpen || !name || state.sent?.file === name || Date.now() < this.retryAt) return;
    try {
      const size = await this.transfer(offsite, name);
      if (size === undefined) return;
      this.attempts = 0;
      await this.saveState({ sent: { file: name, at: Date.now(), size } });
    } catch (error) {
      this.retryAt = Date.now() + Math.min(firstRetry * 2 ** Math.min(this.attempts++, 20), longestRetry);
      // The newer copy that replaced this one is sent next.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.retryAt = 0; return; }
      if ((await readOffsite(this.control))?.key !== offsite.key) return;
      await this.saveState({ ...state, failure: { at: Date.now(), error: (error as Error).message.slice(0, 500) } });
    } finally { this.progress = null; }
  }

  /** Undefined when the user turned the feature off meanwhile. */
  private async transfer(offsite: Offsite, name: string): Promise<number | undefined> {
    const signal = this.closing.signal, { address } = offsite;
    if (!(await this.remote.describe(address, signal)).backups) {
      throw new Error('The other computer does not accept backups from this one. Allow it in the backup settings there.');
    }
    // One handle for the whole transfer: a newer copy may replace the file meanwhile.
    const file = await open(join(this.share, outboxName, name), 'r');
    try {
      const size = (await file.stat()).size, hash = createHash('sha256');
      for await (const part of createReadStream('', { fd: file.fd, autoClose: false, start: 0 })) hash.update(part as Buffer);
      const id = hash.digest('hex');
      const begun = z.object({ offset: z.number().int().min(0).max(size), done: z.boolean() }).parse(await this.remote.request(address, 'backup_begin', { id, size }, signal));
      if (begun.done) return size;
      this.progress = 0;
      const buffer = Buffer.alloc(chunkSize);
      for (let offset = begun.offset; offset < size;) {
        if ((await readOffsite(this.control))?.key !== offsite.key) return undefined;
        const { bytesRead } = await file.read(buffer, 0, chunkSize, offset);
        if (!bytesRead) throw new Error('The encrypted copy changed while it was sent');
        await this.remote.request(address, 'backup_chunk', { id, offset, data: buffer.subarray(0, bytesRead).toString('base64') }, signal, chunkTimeout);
        offset += bytesRead;
        this.progress = Math.floor(offset / size * 100);
      }
      // The receiver reads it all again to check it.
      await this.remote.request(address, 'backup_end', { id }, signal, chunkTimeout * 5);
      return size;
    } finally { await file.close(); }
  }
}
