import type { Config } from '../config.js';
import { HttpError } from '../http.js';
import { NetworkStore } from '../settings.js';
import type { Sandbox } from '../spawner.js';
import { workspaceOf, type Turn, type Context } from './types.js';
import { TurnLog } from './turn-log.js';

/** The sandboxes of chats and workers, and the network policy they run under. */
export class Runtimes {
  constructor(private readonly config: Config, private readonly sandbox: Sandbox, readonly network: NetworkStore, private readonly log: TurnLog) {}
  live = new Map<string, number>();
  idleTimers = new Map<string, NodeJS.Timeout>();
  closures = new Map<string, Promise<void>>();
  async close(id: string): Promise<void> {
    const timer = this.idleTimers.get(id); if (timer) clearTimeout(timer); this.idleTimers.delete(id);
    const pending = this.closures.get(id); if (pending) return await pending;
    if (!this.live.has(id)) return;
    const closing = this.sandbox.stop(id).then(() => { this.live.delete(id); }).finally(() => { this.closures.delete(id); });
    this.closures.set(id, closing); await closing;
  }
  private keeping?: NodeJS.Timeout;
  /** The spawner deletes a home that no sandbox used for a day, and cannot see that its worker is still at work. */
  keepHomes(working: () => string[], every = 60_000): void {
    this.keeping = setInterval(() => {
      const ids = working();
      // One that fails is made up for by the next.
      if (ids.length) this.sandbox.keep?.(ids).catch(() => {});
    }, every).unref();
  }
  stopKeeping(): void { clearInterval(this.keeping); }
  /** Sandboxes that started before a package install. Each is replaced just before its next command, never during one, and keeps its `$HOME`. */
  stale = new Set<string>();
  /** Settings size worker sandboxes apart from a chat's own, which the orchestrator or a directly chosen model uses. */
  resources(role: 'orchestrator' | 'worker') {
    const { cpus, memory_gb } = role === 'worker' ? this.config.workers : this.config.runtime;
    return { cpus, memory_gb };
  }
  /** Tools this server certainly cannot serve. A configured gateway that does not answer may answer later. */
  async unsupported(): Promise<string[]> {
    const network = this.sandbox.network !== undefined && (this.config.gateway !== undefined
      || await this.sandbox.network().then(state => state.available, () => true));
    return [...(this.sandbox.packages && this.sandbox.install ? [] : ['install_packages']), ...(network ? [] : ['request_network'])];
  }
  async open(ctx: Context): Promise<string> {
    const t = ctx.turn, runtimeId = ctx.worker?.snapshot.id ?? t.chat.id;
    await this.closures.get(runtimeId);
    const live = this.live.has(runtimeId), renew = this.stale.delete(runtimeId) && live;
    if (live && !renew) return runtimeId;
    const checkpoint = ctx.worker?.checkpoint ?? t.run;
    if (checkpoint) { checkpoint.sandboxUsed = true; this.log.saveRun(t, false); }
    this.live.set(runtimeId, ctx.uid); t.sandboxes.add(runtimeId);
    try { await this.pushNetwork(); await this.sandbox.create(runtimeId, workspaceOf(t, ctx.worker), { chatId: t.chat.id, role: ctx.role, uid: ctx.uid,
      // The project decides the image and the network; of its files only the packages are mounted, read-only.
      ...(ctx.worker?.copy ? { project: ctx.worker.copy.project, packages: ctx.worker.copy.packages } : {}),
      resources: this.resources(ctx.role), ...(renew ? { renew } : {}) }, ctx.signal); }
    catch (error) { await this.close(runtimeId); t.sandboxes.delete(runtimeId); throw error; }
    return runtimeId;
  }
  /** Drops a sandbox that the spawner removed. If that fails, the next command replaces it, so the result still reaches the model. */
  async discard(t: Turn, id: string): Promise<void> {
    try { await this.close(id); t.sandboxes.delete(id); }
    catch (error) { this.log.emit(t, { type: 'runtime_cleanup_failed', id, message: String(error) }); }
  }
  /**
   * A restarted spawner forgets its sandboxes, and one whose removal failed stays refused until it is created again.
   * Both are refused before the command runs, so a retry cannot repeat work. `sandbox_replaced` in the result says that
   * the sandbox this chat had is gone, with its `/tmp` and processes; the new one gets its `$HOME` again.
   */
  async exec(ctx: Context, runtimeId: string, command: string, timeout: number): Promise<Awaited<ReturnType<Sandbox['exec']>>> {
    // A change the spawner missed, above all a removal, reaches it before the next command.
    if (this.networkStale) await this.pushNetwork();
    let result: Awaited<ReturnType<Sandbox['exec']>>, renewed = false;
    try { result = await this.sandbox.exec(runtimeId, command, timeout, ctx.signal); }
    catch (error) {
      if (!(error instanceof HttpError && ((error.status === 404 && error.message.includes('Unknown sandbox')) || (error.status === 409 && error.message.includes('Sandbox requires cleanup'))))) throw error;
      ctx.signal.throwIfAborted();
      this.live.delete(runtimeId);
      await this.open(ctx);
      renewed = true;
      result = await this.sandbox.exec(runtimeId, command, timeout, ctx.signal);
    }
    if (result.sandbox_replaced) await this.discard(ctx.turn, runtimeId);
    return renewed ? { ...result, sandbox_replaced: true } : result;
  }
  /** Empty received workspaces keep grants in the task only, including across follow-up messages. */
  readonly temporary = new Set<{ project: string; domains: string[] }>();
  private networkPush: Promise<unknown> = Promise.resolve();
  networkStale = false;
  /** Sends the current policy, one at a time so an older one cannot arrive last. False when no gateway answers. */
  pushNetwork(): Promise<boolean> {
    if (!this.sandbox.network) return Promise.resolve(false);
    const next = this.networkPush.then(() => {
      const policy = this.network.policy();
      for (const { project, domains } of this.temporary) if (domains.length) policy.projects[project] = domains;
      return this.sandbox.network!(policy);
    });
    this.networkPush = next.then(() => { this.networkStale = false; }, () => { this.networkStale = true; });
    return next.then(result => result.available, () => false);
  }
  async networkView() {
    const available = await this.sandbox.network?.().then(result => result.available, () => false) ?? false;
    return this.network.view(available);
  }
  async updateNetwork(raw: unknown) {
    await this.network.update(raw);
    return this.network.view(await this.pushNetwork());
  }
}
