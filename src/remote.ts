// Remote workers between paired environments: settings, pairing and the protocol on top of the encrypted link.
// The peer is authenticated, but everything it sends is still untrusted input.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { BackupInbox, defaultReceiveLimit } from './backup-inbox.js';
import type { BlobStore } from './blob-store.js';
import { copyMethods, CopyReceiver, tooManyCopies, type CopyAnswer, type CopyResult } from './copy-link.js';
import type { Manifest } from './copy-paths.js';
import { answers, questions, SandboxApprovals, type SandboxAnswer } from './sandbox-approvals.js';
import { activityCursor, activityMatches, activityPage, RemoteActivity } from './remote-activity.js';
import { HttpError } from './http.js';
import { imageType } from './images.js';
import { forgetStoredEnvironment, Link, MAX_PLAINTEXT, relayUrl, storedEnvironments, type LinkTiming, type PairedEnvironment } from './link.js';
import type { Store } from './store.js';
import { imageLimits, imageTypes, type PromptImage, efforts, type Effort } from './types.js';

// A followed task holds one request open, and a message or an answer opens a second one for a moment.
const maxMessage = 1024 * 1024, maxRequests = 32, maxRunningPerPeer = 10, keptTasks = 100, shownTasks = 20;
// Tasks and messages whose images are held at a time, which bounds the memory they take. Messages to running
// tasks have room of their own: they are taken at once, while the others may wait for a place.
const maxImageUploads = 4;
// Large pieces go a few at a time, whatever the number of tasks: a relay keeps only 4 MiB waiting.
const maxLarge = 3, large: ReadonlySet<string> = new Set(['image', 'copyList', 'copyFiles', 'copyRead']);
const tooManyRequests = 'Too many requests at once';
/** How an environment without the `full` flag says that it has no place. */
const fullText = new RegExp(`^(Only \\d{1,3} tasks of one environment run at a time|${tooManyCopies})$`);
// A message holds 1 MiB and a relay keeps only 4 MiB waiting, so images go ahead of their task in pieces, one at a time.
const imageChunk = 256 * 1024;

export type RemoteSpec = { activity?: RemoteActivity; approvals?: SandboxApprovals; remoteKey?: string; project: string | null; model: string; title: string; brief: string; images?: PromptImage[]; omitted?: number; effort?: Effort; /** The project that was sent, for a folder of its own. */ copy?: { manifest: Manifest; store: BlobStore } };
export type RemoteKind = 'question' | 'redirect';
/** `images` is missing from environments that cannot receive them, `messageImages` from those that only take them at the start. */
export type RemoteDescription = { name: string; acceptsWork: boolean; images?: boolean | undefined; messageImages?: boolean | undefined; /** It takes a copy of a project. */ copies?: boolean | undefined; backups?: boolean | undefined; projects: { path: string; name: string }[]; models: { id: string; name: string; provider: string; vision?: boolean | undefined }[] };
/** A received task as the machine that runs it sees it. */
export interface RemoteRun {
  readonly running: boolean;
  report(): Omit<RemoteReport, 'revision' | 'activity'>;
  /** Steers the running work, or starts another turn when it is finished. Throws when the task cannot take it. */
  message(id: string, kind: RemoteKind, text: string, images?: PromptImage[]): void;
  stop(reason: string): void;
  /** What a finished worker left in its copy of a project. */
  collect?(): Promise<CopyResult>;
}
export interface RemoteHost {
  describeForRemote(): Promise<Pick<RemoteDescription, 'projects' | 'models'>>;
  runRemote(spec: RemoteSpec, changed: () => void): Promise<RemoteRun>;
  /** Where files of this peer are kept. Without it, no copies are taken. */
  copyStore?(address: string): BlobStore;
}

const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
/** A name from a peer: one line of bounded length. */
export const peerName = (text: string) => printable(text).slice(0, 100) || 'Unnamed environment';

const uuid = z.uuid();
const text = (max: number) => z.string().max(max);
const methods = {
  ...copyMethods,
  describe: z.object({}),
  image: z.object({ task: uuid, message: uuid.optional(), index: z.number().int().min(0).max(imageLimits.count - 1), offset: z.number().int().min(0).max(imageLimits.each),
    size: z.number().int().min(1).max(imageLimits.each), data: text(imageChunk).regex(/^[A-Za-z0-9+/=]+$/) }),
  start: z.object({ task: uuid, project: text(4096).min(1).nullable(), model: text(200).min(1), title: text(80), brief: text(600_000).min(1),
    images: z.array(z.enum(imageTypes)).max(imageLimits.count).optional(), omitted: z.number().int().min(0).max(1_000_000).optional(),
    // Older environments drop fields they do not know, so they run at their default.
    activity: z.literal(true).optional(), sandboxApprovals: z.boolean().optional(), copyProject: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    effort: z.enum(efforts).optional(), copy: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
  status: z.object({ task: uuid, after: activityCursor.optional(), answers: answers.optional(), since: z.number().int().nonnegative() }),
  message: z.object({ task: uuid, id: uuid, kind: z.enum(['question', 'redirect']), text: text(16_000).min(1), images: z.array(z.enum(imageTypes)).max(imageLimits.count).optional() }),
  stop: z.object({ task: uuid }),
  backup_begin: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }),
  backup_chunk: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), data: text(imageChunk).regex(/^[A-Za-z0-9+/=]+$/) }),
  backup_end: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }),
};
type Method = keyof typeof methods;
const envelope = z.discriminatedUnion('type', [
  z.object({ v: z.literal(1), type: z.literal('request'), id: uuid, method: text(40), params: z.unknown() }),
  z.object({ v: z.literal(1), type: z.literal('response'), id: uuid, ok: z.boolean(), result: z.unknown().optional(), error: text(2000).optional(), /** Refused only for now: there is no place. Missing from older environments. */ full: z.boolean().optional() }),
]);
const description = z.object({
  name: text(400), acceptsWork: z.boolean(), images: z.boolean().optional(), messageImages: z.boolean().optional(), copies: z.boolean().optional(), backups: z.boolean().optional(),
  projects: z.array(z.object({ path: text(4096), name: text(400) })).max(200),
  models: z.array(z.object({ id: text(200), name: text(200), provider: z.enum(['claude', 'codex', 'qoder', 'kimi']), vision: z.boolean().optional() })).max(256),
});
const report = z.object({
  activity: activityPage.optional(),
  approvals: questions.optional(),
  revision: z.number().int().nonnegative(),
  status: z.string().regex(/^(running|ok|error|cancelled|interrupted|timed_out|quota_hit|budget_exhausted|escalated:(blocked|needs_decision|scope_too_large))$/),
  step: text(2000), done: text(4000), next: text(4000), summary: text(100_000),
  tokens: z.number().int().nonnegative().max(1e9), /** Missing from older environments. */ steps: z.number().int().nonnegative().max(1e9).optional(), failures: z.number().int().nonnegative().max(1e6),
  recentTools: z.array(text(200)).max(20), changedFiles: z.array(text(500)).max(100), error: text(2000).optional(),
});
export type RemoteReport = z.infer<typeof report>;

/** The peer, or this environment's settings, said no: trying again cannot help. Anything else may pass. */
export class RemoteRefusal extends Error {}
/** There is no place now, so asking again later can help. */
export class RemoteFull extends RemoteRefusal {}
/** Too many requests are open at once; one of them ends soon. */
export class RemoteBusy extends Error {}

const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('configure'), name: z.string().trim().min(1).max(100).optional(), relay: text(2048).nullable().optional() }).strict(),
  z.object({ action: z.literal('enable'), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('invite') }).strict(),
  z.object({ action: z.literal('cancel_invitation') }).strict(),
  z.object({ action: z.literal('accept'), link: text(8192) }).strict(),
  z.object({ action: z.literal('forget'), address: text(100) }).strict(),
  z.object({ action: z.literal('allow_work'), address: text(100), allowed: z.boolean() }).strict(),
  z.object({ action: z.literal('reconnect') }).strict(),
  z.object({ action: z.literal('stop_task'), id: text(100) }).strict(),
]);
const saved = z.object({ enabled: z.boolean().optional(), name: z.string().optional(), relay: z.string().nullable().optional(), allowWork: z.array(z.string()).optional(), allowBackups: z.array(z.string()).optional() });
type Saved = z.infer<typeof saved>;

export interface RemoteTiming {
  /** Longest a status request is held open. */
  poll: number;
  retry: number;
  /** Without contact for this long, a caller gives up. */
  lost: number;
  /** Without a status request for this long, a received task is cancelled. */
  abandoned: number;
  request: number;
  describe: number;
  link?: Partial<LinkTiming>;
}
const defaults: RemoteTiming = { poll: 25_000, retry: 3000, lost: 600_000, abandoned: 600_000, request: 15_000, describe: 10_000 };

type Task = {
  id: string; address: string; remoteId: string; title: string; project: string | null; model: string; startedAt: number; finishedAt: number | null;
  activity?: RemoteActivity; approvals?: SandboxApprovals; run?: RemoteRun; starting?: Promise<void>; stopped?: string; revision: number; seen: number; waiters: Set<() => void>; messages: Set<string>;
  /** What it left in its copy, from the first question about it until it works again. */
  result?: Promise<CopyResult>;
};
/** Images that arrived for a task that has not started yet. */
type Upload = { address: string; images: { size: number; data: string }[]; seen: number; /** Images of a message, not of a task yet to start. */ followUp?: boolean };
type Pending = { address: string; resolve(value: unknown): void; reject(error: Error): void };

export class RemoteEnvironments {
  private link: Link | undefined;
  readonly timing: RemoteTiming;
  private readonly pending = new Map<string, Pending>();
  private readonly incoming = new Map<string, number>();
  private readonly partial = new Map<string, { parts: Buffer[]; size: number; dropped: boolean }>();
  private readonly tasks = new Map<string, Task>();
  private readonly uploads = new Map<string, Upload>();
  /** Workers this environment follows on others, so they can be cancelled with the pairing. */
  private readonly followers = new Set<{ address: string; task: string; cancel(reason: string): void }>();
  /** Large pieces under way to each environment, and who waits to send one. */
  private readonly lanes = new Map<string, { busy: number; waiting: Set<() => void> }>();
  /** Tasks an earlier run of this server followed and left behind, until the other side is told to stop them. */
  private orphans: { run: string; task: string; address: string; until: number; asked?: boolean }[] = [];
  private orphanTimer: NodeJS.Timeout | undefined;
  private readonly copies: CopyReceiver | undefined;
  private readonly sweeper: NodeJS.Timeout;
  /** Backups that paired computers were allowed to leave here. */
  readonly inbox: BackupInbox;

  constructor(private readonly store: Store, private readonly directory: string, private readonly host: RemoteHost,
    private readonly env: NodeJS.ProcessEnv = process.env, timing: Partial<RemoteTiming> = {}) {
    this.timing = { ...defaults, ...timing };
    const megabytes = Number(env.QUOTIENT_RECEIVED_BACKUP_MAX_MB);
    this.inbox = new BackupInbox(env.QUOTIENT_BACKUP_INBOX || join(directory, '..', 'received-backups'), megabytes > 0 ? megabytes * 1024 ** 2 : defaultReceiveLimit);
    this.copies = host.copyStore && new CopyReceiver(address => host.copyStore!(address));
    this.sweeper = setInterval(() => {
      this.dropCopies((_address, _task, touched) => Date.now() - touched > this.timing.abandoned);
      for (const task of this.tasks.values()) {
        if (Date.now() - task.seen <= this.timing.abandoned) continue;
        if (this.running(task)) this.cancelTask(task, 'The environment that started this task stopped asking about it');
        else task.activity?.discard();
      }
      for (const [key, upload] of this.uploads) if (Date.now() - upload.seen > this.timing.abandoned) this.uploads.delete(key);
    }, Math.min(this.timing.abandoned / 4, 30_000)).unref();
    if (this.settings().enabled) {
      try { this.open(); } catch (error) { console.error(`Links between environments are unavailable: ${(error as Error).message}`); }
    }
  }

  // Settings

  private load(): Saved {
    const value = this.store.db.prepare('SELECT value FROM server_preferences WHERE key=?').get('remote_environments')?.value;
    return value === undefined ? {} : saved.parse(JSON.parse(String(value)));
  }
  private save(change: Saved): void {
    this.store.db.prepare('INSERT INTO server_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('remote_environments', JSON.stringify({ ...this.load(), ...change }));
  }
  private settings() {
    const value = this.load();
    return {
      enabled: value.enabled ?? false,
      name: value.name ?? (printable(this.env.QUOTIENT_ENVIRONMENT_NAME ?? '').slice(0, 100) || 'Quotient'),
      relay: value.relay !== undefined ? value.relay : this.env.QUOTIENT_LINK_RELAY_URL || null,
      allowWork: value.allowWork ?? [],
      allowBackups: value.allowBackups ?? [],
    };
  }
  private dropCopies(matches: (address: string, task: string, touched: number) => boolean): void { void this.copies?.drop(matches).catch(error => console.error((error as Error).message)); }
  private allows(address: string): boolean { return this.settings().allowWork.includes(address); }
  private setAllowed(address: string, allowed: boolean): void {
    const others = this.settings().allowWork.filter(entry => entry !== address);
    this.save({ allowWork: allowed ? [...others, address] : others });
  }

  backupsAllowed(address: string): boolean { return this.settings().allowBackups.includes(address); }
  private setBackupsAllowed(address: string, allowed: boolean): void {
    const others = this.settings().allowBackups.filter(entry => entry !== address);
    this.save({ allowBackups: allowed ? [...others, address] : others });
    if (!allowed) void this.inbox.abandon(address).catch(error => console.error((error as Error).message));
  }
  /** Consent of this computer's user for one paired computer to keep its backups here. */
  allowBackups(address: string, allowed: boolean): void {
    this.requirePaired(address);
    this.setBackupsAllowed(address, allowed);
  }

  private open(): void {
    const { name, relay } = this.settings();
    const link = new Link({ directory: this.directory, relay, name, ...(this.timing.link ? { timing: this.timing.link } : {}) });
    link.on('message', (address, data) => { try { this.receive(address, data); } catch (error) { console.error(`A message from another environment could not be handled: ${(error as Error).message}`); } });
    link.on('change', () => this.changed());
    // Consent to work is given per pairing, so a new one starts without it.
    link.on('paired', address => { try { this.setAllowed(address, false); this.setBackupsAllowed(address, false); this.cancelFrom(address, 'The environments were paired again'); } catch (error) { console.error((error as Error).message); } });
    this.link = link;
  }
  private shut(): void {
    this.link?.close();
    this.link = undefined;
    for (const request of this.pending.values()) request.reject(new Error('The link was closed'));
    this.partial.clear();
  }
  private disable(): void {
    // Followers go first, so their stop requests still leave.
    for (const follower of [...this.followers]) follower.cancel('Links between environments were turned off');
    for (const task of this.tasks.values()) this.cancelTask(task, 'Links between environments were turned off');
    this.uploads.clear(); this.dropCopies(() => true);
    this.shut();
  }
  close(): void {
    clearInterval(this.sweeper); clearInterval(this.orphanTimer); this.orphans = [];
    this.disable();
  }

  view(invitation?: string) {
    const settings = this.settings();
    let paired: PairedEnvironment[] = [];
    try { paired = this.link?.list() ?? storedEnvironments(this.directory); }
    catch (error) { console.error((error as Error).message); }
    const expiresAt = this.link?.invitationExpires;
    return {
      enabled: settings.enabled, name: settings.name, relay: settings.relay, address: this.link?.address ?? null,
      relays: this.link?.relays() ?? [],
      invitation: expiresAt === undefined ? null : { expiresAt, ...(invitation ? { link: invitation } : {}) },
      environments: paired.map(peer => ({ address: peer.address, name: peerName(peer.name), relay: peer.relay, online: peer.online, open: peer.open, allowWork: settings.allowWork.includes(peer.address) })),
      tasks: [...this.tasks.values()].reverse().slice(0, shownTasks).map(task => ({
        id: task.id, address: task.address, environment: this.nameOf(task.address, paired), title: task.title, project: task.project, model: task.model,
        status: this.statusOf(task), startedAt: task.startedAt, finishedAt: this.running(task) ? null : task.finishedAt,
      })),
    };
  }
  private nameOf(address: string, paired: PairedEnvironment[]): string {
    const peer = paired.find(entry => entry.address === address);
    return peer ? peerName(peer.name) : 'Forgotten environment';
  }

  async apply(raw: unknown) {
    const request = action.parse(raw);
    switch (request.action) {
      case 'configure': {
        const before = this.settings();
        let relay = request.relay;
        if (typeof relay === 'string') {
          try { relay = relayUrl(relay); } catch (error) { throw new HttpError(400, (error as Error).message); }
        }
        this.save({ ...(request.name === undefined ? {} : { name: printable(request.name) || 'Quotient' }), ...(relay === undefined ? {} : { relay }) });
        const after = this.settings();
        if (after.enabled && (after.name !== before.name || after.relay !== before.relay)) { this.shut(); this.start(); }
        break;
      }
      case 'enable':
        if (request.enabled) { this.start(); this.save({ enabled: true }); }
        else { this.save({ enabled: false }); this.disable(); }
        break;
      case 'invite': {
        const link = this.requireLink();
        if (!this.settings().relay) throw new HttpError(409, 'Set a relay before inviting another environment');
        let invitation: string;
        try { invitation = await link.createInvitation(); } catch (error) { throw new HttpError(409, (error as Error).message); }
        return this.view(invitation);
      }
      case 'cancel_invitation': this.link?.cancelInvitation(); break;
      case 'accept': {
        const wasOff = !this.settings().enabled;
        this.start();
        this.save({ enabled: true });
        try { await this.link!.acceptInvitation(request.link); }
        catch (error) {
          if (wasOff) { this.save({ enabled: false }); this.disable(); }
          throw new HttpError(/not a Quotient link/.test((error as Error).message) ? 400 : 409, (error as Error).message);
        }
        break;
      }
      case 'forget':
        this.requirePaired(request.address);
        for (const follower of [...this.followers]) if (follower.address === request.address) follower.cancel('The environment was forgotten');
        this.cancelFrom(request.address, 'The environment was forgotten');
        this.setAllowed(request.address, false);
        this.setBackupsAllowed(request.address, false);
        if (this.link) this.link.forget(request.address); else forgetStoredEnvironment(this.directory, request.address);
        break;
      case 'allow_work':
        this.requirePaired(request.address);
        this.setAllowed(request.address, request.allowed);
        if (!request.allowed) this.cancelFrom(request.address, 'Its user turned off work from this environment');
        break;
      case 'reconnect': this.link?.reconnect(); break;
      case 'stop_task': {
        const task = [...this.tasks.values()].find(entry => entry.id === request.id);
        if (!task) throw new HttpError(404, 'Unknown task');
        this.cancelTask(task, 'Stopped by the user of the machine that ran it');
        break;
      }
    }
    return this.view();
  }
  private start(): void {
    if (this.link) return;
    try { this.open(); } catch (error) { throw new HttpError(409, (error as Error).message); }
  }
  private requireLink(): Link {
    if (!this.link) throw new HttpError(409, 'Turn on links between environments first');
    return this.link;
  }
  private requirePaired(address: string): void {
    if (!(this.link?.list() ?? storedEnvironments(this.directory)).some(peer => peer.address === address)) throw new HttpError(404, 'Unknown environment');
  }

  // The calling side

  /** Whether there is anything a remote worker could run on. */
  get usable(): boolean { return Boolean(this.link?.list().length); }
  environments(): PairedEnvironment[] { return (this.link?.list() ?? []).map(peer => ({ ...peer, name: peerName(peer.name) })); }
  resolve(wanted: string): PairedEnvironment {
    const all = this.environments();
    const matches = all.filter(peer => peer.address === wanted);
    if (!matches.length) matches.push(...all.filter(peer => peer.name === wanted));
    if (!matches.length) throw new HttpError(404, 'No paired environment has this address or name; see list_environments');
    if (matches.length > 1) throw new HttpError(409, 'Several environments have this name; use the address');
    return matches[0]!;
  }
  async describe(address: string, signal?: AbortSignal): Promise<RemoteDescription> {
    const value = description.safeParse(await this.request(address, 'describe', {}, signal, this.timing.describe));
    if (!value.success) throw new RemoteRefusal('The other environment sent a malformed description');
    const line = (entry: string) => printable(entry).slice(0, 200);
    return {
      name: peerName(value.data.name), acceptsWork: value.data.acceptsWork, ...(value.data.images ? { images: true } : {}), ...(value.data.messageImages ? { messageImages: true } : {}), ...(value.data.copies ? { copies: true } : {}), ...(value.data.backups ? { backups: true } : {}),
      projects: value.data.projects.filter(project => !/\p{Cc}/u.test(project.path)).map(project => ({ path: project.path, name: line(project.name) })),
      models: value.data.models.filter(model => !/\p{Cc}/u.test(model.id)).map(model => ({ ...model, name: line(model.name) })),
    };
  }
  async status(address: string, task: string, since: number, signal: AbortSignal, replies: SandboxAnswer[] = [], after?: number): Promise<RemoteReport> {
    const value = report.safeParse(await this.request(address, 'status', { task, since, ...(after === undefined ? {} : { after }), ...(replies.length ? { answers: replies } : {}) }, signal, this.timing.poll + this.timing.request));
    if (!value.success || (value.data.approvals && (value.data.approvals.task !== task || value.data.status !== 'running'))
      || (value.data.activity && (after === undefined || !activityMatches(value.data.activity, task, after)
        || (value.data.status !== 'running' && value.data.activity.last > after && !value.data.activity.skipped && !value.data.activity.entries.length)))) {
      throw new RemoteRefusal('The other environment sent a malformed status');
    }
    return value.data;
  }
  /**
   * Sends a task's images before it starts. `sent` counts the pieces the other side confirmed, so a retry
   * goes on where it stopped; a piece sent twice is recognised there.
   */
  async sendImages(address: string, task: string, images: readonly PromptImage[], sent: { pieces: number }, signal: AbortSignal, message?: string): Promise<void> {
    let piece = 0;
    for (const [index, { data }] of images.entries()) {
      for (let offset = 0; offset < data.length; offset += imageChunk, piece++) {
        if (piece < sent.pieces) continue;
        await this.request(address, 'image', { task, ...(message ? { message } : {}), index, offset, size: data.length, data: data.slice(offset, offset + imageChunk) }, signal);
        sent.pieces++;
      }
    }
  }
  /** Best effort: a task nobody asks about is cancelled there anyway. */
  stopRemote(address: string, task: string): void {
    void this.request(address, 'stop', { task }).catch(() => undefined);
  }
  follow(address: string, task: string, cancel: (reason: string) => void): () => void {
    const follower = { address, task, cancel };
    this.followers.add(follower);
    return () => { this.followers.delete(follower); };
  }
  /**
   * For the start of the server. Tasks that interrupted turns followed still hold places on other environments
   * until they are abandoned there; they are told to stop as soon as they can be reached.
   */
  recover(): void {
    this.orphans = this.store.interruptedRemoteWorkers(Date.now() - this.timing.abandoned)
      .map(({ seen, ...worker }) => ({ ...worker, until: seen + this.timing.abandoned }));
    if (!this.orphans.length) return;
    clearInterval(this.orphanTimer);
    this.orphanTimer = setInterval(() => this.stopOrphans(), this.timing.retry).unref();
    this.stopOrphans();
  }
  private stopOrphans(): void {
    this.orphans = this.orphans.filter(orphan => orphan.until > Date.now() && ![...this.followers].some(follower => follower.task === orphan.task));
    if (!this.orphans.length) return clearInterval(this.orphanTimer);
    const open = new Set(this.link?.list().filter(peer => peer.open).map(peer => peer.address));
    for (const orphan of this.orphans) {
      if (orphan.asked || !open.has(orphan.address)) continue;
      orphan.asked = true;
      const done = () => { this.orphans = this.orphans.filter(other => other !== orphan); this.store.forgetRemoteWorker(orphan.run, orphan.task); };
      // A refusal, such as an unknown task, is an answer too. Anything else is tried again.
      void this.request(orphan.address, 'stop', { task: orphan.task })
        .then(done, error => { if (error instanceof RemoteRefusal) done(); else orphan.asked = false; })
        .catch(() => undefined);
    }
  }
  request(address: string, method: Method, params: object, signal?: AbortSignal, timeout = this.timing.request): Promise<unknown> {
    if (!large.has(method)) return this.ask(address, method, params, signal, timeout);
    return this.inLane(address, signal, () => this.ask(address, method, params, signal, timeout));
  }
  private async inLane<T>(address: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const lane = this.lanes.get(address) ?? { busy: 0, waiting: new Set<() => void>() };
    this.lanes.set(address, lane);
    while (lane.busy >= maxLarge) {
      signal?.throwIfAborted();
      await new Promise<void>(resolve => {
        const go = () => { lane.waiting.delete(go); signal?.removeEventListener('abort', go); resolve(); };
        lane.waiting.add(go); signal?.addEventListener('abort', go, { once: true });
      });
    }
    signal?.throwIfAborted();
    lane.busy++;
    // All of them look again, in the order they came, so one that was aborted cannot hold up the rest.
    try { return await work(); } finally { lane.busy--; for (const go of [...lane.waiting]) go(); }
  }
  private ask(address: string, method: Method, params: object, signal: AbortSignal | undefined, timeout: number): Promise<unknown> {
    const link = this.link;
    if (!link) return Promise.reject(new RemoteRefusal('Links between environments are off'));
    if (!link.list().some(peer => peer.address === address)) return Promise.reject(new RemoteRefusal('This environment is no longer paired'));
    if ([...this.pending.values()].filter(entry => entry.address === address).length >= maxRequests) return Promise.reject(new RemoteBusy('Too many requests are waiting for this environment'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const done = () => { this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const entry: Pending = { address, resolve: value => { done(); resolve(value); }, reject: error => { done(); reject(error); } };
      const abort = () => entry.reject(signal!.reason as Error);
      const timer = setTimeout(() => entry.reject(new Error('The other environment did not answer')), timeout);
      this.pending.set(id, entry);
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      this.send(address, { v: 1, type: 'request', id, method, params }).catch(error => entry.reject(error as Error));
    });
  }

  // Framing

  private async send(address: string, message: object): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(message));
    if (bytes.length > maxMessage) throw new RemoteRefusal('The message to the other environment is over 1 MiB');
    const link = this.link;
    if (!link) throw new Error('The link is closed');
    const chunks: Promise<void>[] = [];
    // Each call sends before it returns, so the chunks of two messages never mix.
    for (let start = 0; start < bytes.length; start += MAX_PLAINTEXT - 1) {
      const last = start + MAX_PLAINTEXT - 1 >= bytes.length;
      chunks.push(link.send(address, Buffer.concat([Buffer.from([last ? 1 : 0]), bytes.subarray(start, start + MAX_PLAINTEXT - 1)])));
    }
    await Promise.all(chunks);
  }
  private changed(): void {
    const open = new Set(this.link?.list().filter(peer => peer.open).map(peer => peer.address));
    for (const address of this.partial.keys()) if (!open.has(address)) this.partial.delete(address);
    for (const request of [...this.pending.values()]) if (!open.has(request.address)) request.reject(new Error('The channel to the other environment closed'));
  }
  private receive(address: string, data: Buffer): void {
    const flag = data[0];
    if (flag !== 0 && flag !== 1) return;
    const buffer = this.partial.get(address) ?? { parts: [], size: 0, dropped: false };
    buffer.size += data.length - 1;
    if (buffer.size > maxMessage) { buffer.dropped = true; buffer.parts = []; }
    if (!buffer.dropped) buffer.parts.push(data.subarray(1));
    if (!flag) { this.partial.set(address, buffer); return; }
    this.partial.delete(address);
    if (buffer.dropped) return;
    let message: z.infer<typeof envelope>;
    try { message = envelope.parse(JSON.parse(Buffer.concat(buffer.parts).toString('utf8'))); } catch { return; }
    if (message.type === 'request') { void this.answer(address, message.id, message.method, message.params); return; }
    const request = this.pending.get(message.id);
    if (request?.address !== address) return;
    if (message.ok) request.resolve(message.result);
    else {
      const why = printable(message.error ?? '').slice(0, 500) || 'The other environment refused the request';
      request.reject(message.full || fullText.test(why) ? new RemoteFull(why) : why === tooManyRequests ? new RemoteBusy(why) : new RemoteRefusal(why));
    }
  }

  // The serving side

  private async answer(address: string, id: string, method: string, params: unknown): Promise<void> {
    const reply = (body: object) => this.send(address, { v: 1, type: 'response', id, ...body }).catch(() => undefined);
    const busy = this.incoming.get(address) ?? 0;
    if (busy >= maxRequests) return void await reply({ ok: false, error: tooManyRequests });
    this.incoming.set(address, busy + 1);
    try {
      if (!Object.hasOwn(methods, method)) throw new Error('Unknown method');
      const parsed = methods[method as Method].safeParse(params);
      if (!parsed.success) throw new Error('Invalid request');
      await reply({ ok: true, result: await this.serve(address, method as Method, parsed.data) });
    } catch (error) {
      const why = (error instanceof Error ? error.message : 'The request failed').slice(0, 500);
      await reply({ ok: false, error: why, ...(error instanceof RemoteFull || why === tooManyCopies ? { full: true } : {}) });
    } finally {
      const left = this.incoming.get(address)! - 1;
      if (left) this.incoming.set(address, left); else this.incoming.delete(address);
    }
  }
  private async serve(address: string, method: Method, params: unknown): Promise<unknown> {
    const refused = () => new Error('This environment does not accept work from you');
    if (method === 'describe') {
      const acceptsWork = this.allows(address);
      return { name: this.settings().name, acceptsWork, images: true, messageImages: true, ...(this.copies ? { copies: true } : {}), ...(this.backupsAllowed(address) ? { backups: true } : {}), ...(acceptsWork ? await this.host.describeForRemote() : { projects: [], models: [] }) };
    }
    if (method === 'backup_begin' || method === 'backup_chunk' || method === 'backup_end') {
      // Checked on every message, so turning it off stops a transfer that is under way.
      if (!this.backupsAllowed(address)) throw new Error('This computer does not accept backups from you');
      if (method === 'backup_begin') {
        const { id, size } = params as z.infer<typeof methods.backup_begin>;
        return this.inbox.begin(address, id, size);
      }
      if (method === 'backup_end') return this.inbox.end(address, (params as z.infer<typeof methods.backup_end>).id);
      const { id, offset, data } = params as z.infer<typeof methods.backup_chunk>;
      await this.inbox.chunk(address, id, offset, Buffer.from(data, 'base64'));
      return {};
    }
    if (method === 'start') {
      const spec = params as z.infer<typeof methods.start>;
      if (!this.allows(address)) throw refused();
      await this.startTask(address, spec);
      return {};
    }
    const id = (params as { task: string }).task, key = `${address}\0${id}`;
    if (method === 'copyList' || method === 'copyMissing' || method === 'copyFiles') {
      // Checked on every piece, so turning work off stops a copy that is under way.
      if (!this.copies || !this.allows(address)) throw refused();
      if (method === 'copyMissing') return this.copies.missing(address, { task: id });
      if (method === 'copyFiles') return this.copies.files(address, params as z.infer<typeof methods.copyFiles>);
      if (!this.copies.has(address, id) && !this.tasks.has(key)) this.checkCapacity(address);
      return this.copies.list(address, params as z.infer<typeof methods.copyList>);
    }
    if (method === 'image') {
      if (!this.allows(address)) throw refused();
      this.storeImage(address, key, params as z.infer<typeof methods.image>);
      return {};
    }
    const task = this.tasks.get(key);
    // A task stopped before it started leaves only its images.
    if (method === 'stop') {
      const images = this.uploads.delete(key), copy = this.copies?.has(address, id);
      // Images of a message that never followed go too.
      for (const other of this.uploads.keys()) if (other.startsWith(`${key}\0`)) this.uploads.delete(other);
      if (copy) this.dropCopies((from, sent) => from === address && sent === id);
      if (!task && (images || copy)) return {};
    }
    if (!task) throw new Error('Unknown task');
    await task.starting;
    if (method === 'stop') { this.cancelTask(task, 'Stopped by the environment that started it'); return {}; }
    task.seen = Date.now();
    if (method === 'copyResult') return this.copyResult(task);
    if (method === 'copyRead') {
      const result = this.running(task) ? undefined : await task.result;
      if (!result) throw new Error('This task has no result yet');
      return result.read(params as z.infer<typeof methods.copyRead>);
    }
    if (method === 'message') {
      const message = params as z.infer<typeof methods.message>;
      if (!this.allows(address)) throw refused();
      if (task.messages.has(message.id)) return {};
      if (!this.running(task)) this.checkCapacity(address);
      const images = message.images?.length ? this.takeImages(`${key}\0${message.id}`, message.images) : undefined;
      task.run!.message(message.id, message.kind, message.text, images);
      task.messages.add(message.id); delete task.result;
      task.finishedAt = null;
      this.bump(task);
      return {};
    }
    const { since, answers, after } = params as z.infer<typeof methods.status>;
    // The lookup above binds the task to the authenticated caller. Late and repeated answers do nothing.
    if (answers && task.approvals && !task.stopped && this.running(task)) {
      for (const answer of answers) task.approvals.answer(answer);
    }
    const activity = after === undefined ? undefined : task.activity;
    if (activity && after !== undefined) activity.acknowledge(after);
    const wait = activity && after !== undefined ? activity.wait(after, this.running(task)) : undefined;
    if (task.revision <= since && wait !== 0) {
      const stop = new AbortController(), wake = () => stop.abort();
      task.waiters.add(wake);
      await delay(Math.min(wait ?? this.timing.poll, this.timing.poll), undefined, { signal: stop.signal, ref: false }).catch(() => undefined);
      task.waiters.delete(wake);
      task.seen = Date.now();
    }
    // Another status may have acknowledged entries while this poll was held.
    return { revision: task.revision, ...task.run!.report(),
      ...(activity && after !== undefined ? { activity: activity.page(after, this.running(task)) } : {}),
      ...(task.approvals?.waiting && this.running(task) ? { approvals: task.approvals.report() } : {}) };
  }
  /** Comparing a large copy takes longer than a request may, so the other side asks again. */
  private async copyResult(task: Task): Promise<CopyAnswer> {
    if (!task.run?.collect) throw new Error('This task has no copy of a project');
    if (this.running(task)) return { state: 'collecting' };
    const result = task.result ??= task.run.collect(); result.catch(() => undefined);
    const wait = new AbortController();
    return await Promise.race([
      result.then(({ hash, size, leftOut }): CopyAnswer => {
        if (task.result === result) task.activity?.discard();
        return { state: 'ready', hash, size, ...(leftOut ? { left_out: leftOut } : {}) };
      }, (error): CopyAnswer => {
        if (task.result === result) delete task.result;
        return { state: 'failed', problem: (error instanceof Error ? error.message : 'The copy could not be read').slice(0, 500) };
      }),
      delay(this.timing.request / 2, { state: 'collecting' } as const, { signal: wait.signal, ref: false }),
    ]).finally(() => wait.abort());
  }
  private storeImage(address: string, key: string, piece: z.infer<typeof methods.image>): void {
    if (piece.message) {
      const task = this.tasks.get(key);
      if (!task) throw new Error('Unknown task');
      // A late retry: the message has arrived.
      if (task.messages.has(piece.message)) return;
      // One message at a time per task, which bounds what is held.
      for (const other of this.uploads.keys()) if (other.startsWith(`${key}\0`) && other !== `${key}\0${piece.message}`) this.uploads.delete(other);
      task.seen = Date.now();
    } else if (this.tasks.has(key)) return; // A late retry: the task has its images.
    const slot = piece.message ? `${key}\0${piece.message}` : key;
    let upload = this.uploads.get(slot);
    if (!upload) {
      if (!piece.message) this.checkCapacity(address);
      const held = [...this.uploads].filter(([, other]) => other.address === address), live = this.forRunning(slot);
      // The second bound holds when tasks end while messages to them are still arriving.
      if (held.filter(([name]) => this.forRunning(name) === live).length >= maxImageUploads || held.length >= 2 * maxImageUploads) throw new RemoteFull('Too many images are being sent at once');
      upload = { address, images: [], seen: Date.now(), ...(piece.message ? { followUp: true } : {}) };
    }
    const { index, offset, size, data } = piece, image = upload.images[index] ?? { size, data: '' };
    const repeated = offset + data.length <= image.data.length && image.data.startsWith(data, offset);
    if (index > upload.images.length || image.size !== size || offset + data.length > size || (!repeated && offset !== image.data.length)) throw new Error('The images arrived incomplete or out of order');
    if (upload.images.reduce((sum, other, at) => sum + (at === index ? 0 : other.size), size) > imageLimits.total) throw new Error('The images are too large together');
    if (!repeated) image.data += data;
    upload.images[index] = image;
    upload.seen = Date.now();
    this.uploads.set(slot, upload);
  }
  private forRunning(slot: string): boolean {
    const task = this.tasks.get(slot.split('\0', 2).join('\0'));
    return !!task && this.running(task);
  }
  /** The uploaded images of a task, once they are all there and are what they claim to be. */
  private takeImages(key: string, types: readonly PromptImage['mimeType'][]): PromptImage[] {
    const images = this.uploads.get(key)?.images ?? [];
    this.uploads.delete(key);
    if (images.length !== types.length) throw new Error('The images of this task are missing or expired');
    return images.map(({ size, data }, index) => {
      const bytes = Buffer.from(data, 'base64'), mimeType = types[index]!;
      if (data.length !== size || bytes.toString('base64') !== data || imageType(bytes) !== mimeType) throw new Error(`Image ${index + 1} is incomplete or not a valid ${mimeType}`);
      return { mimeType, data };
    });
  }
  private checkCapacity(address: string): void {
    const running = [...this.tasks.values()].filter(task => task.address === address && this.running(task)).length;
    // Tasks still receiving their images count too, which also bounds what they hold in memory.
    if (running + [...this.uploads.values()].filter(upload => upload.address === address && !upload.followUp).length >= maxRunningPerPeer) throw new RemoteFull(`Only ${maxRunningPerPeer} tasks of one environment run at a time`);
  }
  private async startTask(address: string, spec: z.infer<typeof methods.start>): Promise<void> {
    const key = `${address}\0${spec.task}`;
    // A retry after a lost answer gets the same task.
    const existing = this.tasks.get(key);
    if (existing) { existing.seen = Date.now(); this.dropCopies((from, id) => from === address && id === spec.task); return existing.starting; }
    const images = this.takeImages(key, spec.images ?? []);
    this.checkCapacity(address);
    if (spec.copy && (spec.project !== null || !this.copies)) throw new Error('A task has either a project or a copy');
    const copy = spec.copy ? this.copies!.take(address, spec.task, spec.copy) : undefined;
    const task: Task = { id: randomUUID(), address, remoteId: spec.task, title: printable(spec.title) || 'Worker', project: spec.project, model: spec.model,
      startedAt: Date.now(), finishedAt: null, revision: 1, seen: Date.now(), waiters: new Set(), messages: new Set() };
    this.tasks.set(key, task);
    for (const [old, entry] of this.tasks) { if (this.tasks.size <= keptTasks) break; if (!this.running(entry)) this.tasks.delete(old); }
    // A copy's content changes. Its namespace belongs to this authenticated sender and project.
    // Without both identifiers the sandbox belongs only to this task.
    const remoteKey = spec.project !== null ? undefined : copy && spec.copyProject
      ? 'remote-copy-' + createHash('sha256').update(JSON.stringify([address, spec.copyProject])).digest('hex')
      : 'remote-task-' + createHash('sha256').update(task.id).digest('hex');
    if (spec.activity) task.activity = new RemoteActivity(spec.task, () => this.bump(task));
    if (spec.sandboxApprovals) task.approvals = new SandboxApprovals(spec.task, () => this.bump(task));
    task.starting = this.host.runRemote({ ...(remoteKey ? { remoteKey } : {}), ...(task.approvals ? { approvals: task.approvals } : {}),
      ...(task.activity ? { activity: task.activity } : {}), project: spec.project, model: spec.model, title: task.title, brief: spec.brief,
      ...(images.length ? { images } : {}), ...(spec.omitted ? { omitted: spec.omitted } : {}), ...(spec.effort ? { effort: spec.effort } : {}), ...(copy ? { copy } : {}) }, () => this.bump(task)).then(run => {
      task.run = run;
      // Consent can be withdrawn while the task is being prepared.
      if (task.stopped) run.stop(task.stopped);
    }, error => { this.tasks.delete(key); throw error; });
    return task.starting;
  }
  private running(task: Task): boolean { return task.run ? task.run.running : true; }
  private statusOf(task: Task): 'running' | 'ok' | 'error' | 'cancelled' | 'escalated' {
    if (this.running(task)) return 'running';
    const status = task.run!.report().status;
    if (status === 'ok') return 'ok';
    if (status.startsWith('escalated')) return 'escalated';
    return status === 'cancelled' || status === 'interrupted' ? 'cancelled' : 'error';
  }
  private bump(task: Task): void {
    task.revision++;
    if (task.run && !task.run.running) task.finishedAt ??= Date.now();
    for (const wake of task.waiters) wake();
  }
  private cancelTask(task: Task, reason: string): void {
    if (!this.running(task)) { task.activity?.discard(); return; }
    task.activity?.close();
    task.stopped = reason;
    task.approvals?.cancel();
    task.run?.stop(reason);
  }
  private cancelFrom(address: string, reason: string): void {
    for (const [key, upload] of this.uploads) if (upload.address === address) this.uploads.delete(key);
    this.dropCopies(from => from === address);
    for (const task of this.tasks.values()) if (task.address === address) this.cancelTask(task, reason);
  }
}
