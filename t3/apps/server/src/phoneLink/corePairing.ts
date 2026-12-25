// Pairs this computer's Quotient core with the core of each paired computer, so either
// orchestrator can send the other work as far as `allowed` lets it. It uses the core's own
// actions through the Quotient provider instance, one at a time: the core has one invitation slot.
// The side with the smaller device address invites; the invitation goes only to that computer,
// and only while it says that it has a core and is not yet paired with this one.
// oxlint-disable effecttsgo/global-timers -- a plain module beside link.ts, outside any runtime.
import type {
  QuotientEnvironmentsChange,
  QuotientEnvironmentsView,
  QuotientLinkedTask,
} from "@t3tools/contracts";

import type { DeviceRecord } from "./deviceStore.ts";

/** The Quotient core, through the provider instance that offers its environment settings. */
export interface CoreEnvironments {
  readonly read: () => Promise<QuotientEnvironmentsView>;
  readonly update: (change: QuotientEnvironmentsChange) => Promise<QuotientEnvironmentsView>;
}

export interface CoreTiming {
  readonly retryMin: number;
  readonly retryMax: number;
  /** How often the core is read while nothing is pending, for tasks and changes made by hand. */
  readonly idle: number;
  /** How long a new pairing may take to show up in the core's list. */
  readonly settle: number;
}

const defaults: CoreTiming = { retryMin: 2000, retryMax: 300_000, idle: 15_000, settle: 10_000 };

export interface CorePairingContext {
  /** Undefined while this server has no Quotient core. */
  readonly core: () => Promise<CoreEnvironments | undefined>;
  /** This server's own device address; undefined without a link. */
  readonly ownAddress: () => string | undefined;
  readonly computers: () => ReadonlyArray<{
    readonly address: string;
    readonly record: DeviceRecord;
    readonly open: boolean;
  }>;
  readonly record: (address: string) => DeviceRecord | undefined;
  readonly update: (address: string, change: Partial<DeviceRecord>) => void;
  readonly name: () => string;
  readonly relay: () => string | null;
  /** Hands an invitation of this core to the other computer, which accepts it. */
  readonly sendInvitation: (address: string, link: string, core: string) => Promise<void>;
  /** Tells the other computer about this one again. */
  readonly announce: (address: string) => void;
  readonly changed: () => void;
  /** Whether anyone watches the status, so the tasks should stay fresh. */
  readonly watched: () => boolean;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CorePairing {
  /** The core's last view; null when there is no core, undefined while unknown. */
  private view: QuotientEnvironmentsView | null | undefined;
  private lock: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private failures = 0;
  private closed = false;
  /** The invitation this side made, by its expiry, so another's is never cancelled. */
  private ours: number | undefined;
  private readonly timing: CoreTiming;
  private readonly context: CorePairingContext;

  constructor(context: CorePairingContext, timing: Partial<CoreTiming> = {}) {
    this.context = context;
    this.timing = { ...defaults, ...timing };
  }

  /** Runs again soon, as after something changed. */
  poke(after = 0): void {
    if (this.closed) return;
    if (after === 0) this.failures = 0;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.exclusive(() => this.run()).catch(() => undefined);
    }, after);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  /** This core in a hello; null without one, undefined while it is not known or not on yet. */
  coreFor(
    record: DeviceRecord,
  ): { readonly address: string; readonly paired: boolean } | null | undefined {
    const view = this.view;
    if (view === null) return null;
    if (view === undefined || !view.enabled || view.address === null) return undefined;
    return {
      address: view.address,
      paired:
        record.core !== null && view.environments.some((env) => env.address === record.core!.address),
    };
  }

  tasks(): ReadonlyArray<QuotientLinkedTask> {
    return this.view?.tasks ?? [];
  }

  /** Whether the orchestrator here can send work to a computer. */
  state(record: DeviceRecord): "ready" | "pending" | "not-allowed" | "unavailable" {
    if (this.view === null || (record.coreKnown && record.core === null)) return "unavailable";
    if (record.removedByPeer || record.allowsThis === false) return "not-allowed";
    const paired =
      record.core !== null &&
      this.view !== undefined &&
      this.view.environments.some((env) => env.address === record.core!.address);
    return paired && record.allowsThis === true ? "ready" : "pending";
  }

  /** Lets the other computer's core send work here exactly when it is allowed. */
  async applyAllowed(address: string): Promise<void> {
    await this.exclusive(async () => {
      const core = await this.context.core();
      const record = this.context.record(address);
      if (core === undefined || record === undefined || record.core === null) return;
      await this.syncAllowed(core, await core.read(), record);
    });
  }

  /** Undoes what this server set up in the core for a device that is being removed. */
  async forget(address: string, record: DeviceRecord): Promise<void> {
    await this.exclusive(async () => {
      const core = await this.context.core();
      if (core === undefined || record.core === null) return;
      let view = await core.read();
      const env = view.environments.find((entry) => entry.address === record.core!.address);
      if (env === undefined) return;
      if (env.allowWork) {
        view = await core.update({ action: "allow_work", address: env.address, allowed: false });
      }
      // A pairing made by hand stays, without work from it.
      if (record.coreAuto) view = await core.update({ action: "forget", address: env.address });
      this.setView(view);
    });
  }

  async stopTask(id: string): Promise<void> {
    const core = await this.context.core();
    if (core === undefined) throw new Error("This computer has no Quotient orchestrator.");
    this.setView(await core.update({ action: "stop_task", id }));
  }

  /** The other computer hands over its core's invitation, for a pairing both sides want. */
  async accept(address: string, link: string, coreAddress: string): Promise<void> {
    await this.exclusive(async () => {
      const record = this.context.record(address);
      if (record === undefined || record.kind !== "computer" || record.removedByPeer) {
        throw new Error("Not paired with this computer.");
      }
      if (record.core?.address !== coreAddress) throw new Error("Unexpected orchestrator.");
      const core = await this.context.core();
      if (core === undefined) throw new Error("This computer has no Quotient orchestrator.");
      let view = await core.read();
      if (!view.enabled || view.address === null) throw new Error("The orchestrator is not ready.");
      if (view.environments.some((env) => env.address === coreAddress)) {
        throw new Error("The orchestrators are already paired.");
      }
      view = await core.update({ action: "accept", link });
      this.setView(view);
      await this.settled(core, address, coreAddress);
    });
    this.context.announce(address);
  }

  private exclusive<A>(run: () => Promise<A>): Promise<A> {
    const next = this.lock.then(run, run);
    this.lock = next.catch(() => undefined);
    return next;
  }

  private setView(view: QuotientEnvironmentsView | null): void {
    const before = JSON.stringify(this.view);
    this.view = view;
    if (JSON.stringify(view) !== before) this.context.changed();
  }

  private async run(): Promise<void> {
    if (this.closed) return;
    let pending = false;
    try {
      pending = await this.step();
      this.failures = pending ? this.failures + 1 : 0;
    } catch {
      pending = true;
      this.failures += 1;
    }
    if (this.closed) return;
    const computers = this.context.computers().length > 0;
    if (pending) {
      this.poke(
        Math.min(this.timing.retryMax, this.timing.retryMin * 2 ** Math.max(0, this.failures - 1)),
      );
    } else if (computers || this.context.watched()) {
      this.poke(this.timing.idle);
    }
  }

  /** One pass over every paired computer. True while something is still to be done. */
  private async step(): Promise<boolean> {
    const core = await this.context.core();
    if (core === undefined) {
      this.setView(null);
      return false;
    }
    const computers = this.context.computers().filter((entry) => !entry.record.removedByPeer);
    let view = await core.read();
    const before = this.view;
    if (computers.length > 0 && !view.enabled) {
      const relay = this.context.relay();
      view = await core.update({
        action: "configure",
        name: [...this.context.name()].slice(0, 100).join("").trim() || "Quotient",
        ...(view.relay === null && relay !== null ? { relay } : {}),
      });
      view = await core.update({ action: "enable", enabled: true });
    }
    this.setView(view);
    const addressChanged =
      before !== undefined &&
      (before === null ? null : before.enabled ? before.address : null) !==
        (view.enabled ? view.address : null);
    if (before === undefined || addressChanged) {
      for (const entry of computers) this.context.announce(entry.address);
    }
    let pending = false;
    for (const { address, open } of computers) {
      const record = this.context.record(address);
      if (record === undefined) continue;
      if (record.core === null) {
        pending ||= !record.coreKnown;
        continue;
      }
      view = await core.read();
      const coreAddress = record.core.address;
      if (view.environments.some((env) => env.address === coreAddress)) {
        await this.syncAllowed(core, view, record);
        continue;
      }
      if (!open || view.address === null) {
        pending = true;
        continue;
      }
      const own = this.context.ownAddress();
      if (own === undefined || !(own < address)) {
        // The other computer invites.
        pending = true;
        continue;
      }
      if (record.core.paired) {
        // It still lists this core: once it forgets it, a new pairing is wanted.
        pending = true;
        continue;
      }
      if (view.invitation !== null && view.invitation.expiresAt !== this.ours) {
        // Someone's own invitation is open; it is not replaced.
        pending = true;
        continue;
      }
      const invited = await core.update({ action: "invite" });
      const text = invited.invitation?.link;
      if (text === undefined) {
        pending = true;
        continue;
      }
      this.ours = invited.invitation?.expiresAt;
      try {
        await this.context.sendInvitation(address, text, view.address);
      } catch {
        pending = true;
      } finally {
        const after = await core.read().catch(() => undefined);
        if (after?.invitation !== null && after?.invitation?.expiresAt === this.ours) {
          await core.update({ action: "cancel_invitation" }).catch(() => undefined);
        }
        this.ours = undefined;
      }
      if (await this.settled(core, address, coreAddress)) this.context.announce(address);
      else pending = true;
    }
    return pending;
  }

  /** Waits for a new pairing to be listed, then marks it as made here and sets its permission. */
  private async settled(core: CoreEnvironments, address: string, coreAddress: string) {
    const until = Date.now() + this.timing.settle;
    while (Date.now() < until) {
      const view = await core.read();
      if (view.environments.some((env) => env.address === coreAddress)) {
        this.context.update(address, { coreAuto: true });
        const record = this.context.record(address);
        if (record !== undefined) await this.syncAllowed(core, view, record);
        return true;
      }
      await delay(100);
    }
    return false;
  }

  private async syncAllowed(
    core: CoreEnvironments,
    view: QuotientEnvironmentsView,
    record: DeviceRecord,
  ): Promise<void> {
    const env = view.environments.find((entry) => entry.address === record.core?.address);
    if (env === undefined) {
      this.setView(view);
      return;
    }
    // Work is allowed only through a pairing made here; one made by hand is only ever narrowed.
    const wanted = record.coreAuto ? record.allowed : env.allowWork && record.allowed;
    this.setView(
      env.allowWork === wanted
        ? view
        : await core.update({ action: "allow_work", address: env.address, allowed: wanted }),
    );
  }
}
