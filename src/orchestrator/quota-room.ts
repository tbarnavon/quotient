import type { Config, Model } from '../config.js';
import { qoderAccountWindow, qoderCreditPools } from '../usage-lookup.js';
import { Store } from '../store.js';
import { subscriptionOf, quotaApplies, type Turn, type Context } from './types.js';
import { ModelCatalog } from './catalog.js';

/** Work the orchestrator does itself in a turn before it is reminded that workers exist. */
export const ownWorkBeforeDelegating = 12;
const maxDelegationReminders = 2;
/** How much room each subscription has, and what that means for routing. */
export class QuotaRouting {
  constructor(private readonly config: Config, private readonly store: Store, private readonly models: ModelCatalog, private readonly turns: ReadonlyMap<string, Turn>) {}
  blocking(model: Model) {
    // A free model spends no credits, so only a provider's own rate-limit refusal can block it.
    const free = this.models.creditMultiplier(model) === 0;
    const subscription = model.account ? `${model.provider}/${model.account}` : model.provider;
    const quotas = this.store.quotas(), switchPercent = this.config.quota.switch_percent;
    // Qoder's account figure blends every pool, so it can pass the threshold while one still has room.
    const poolWithRoom = model.provider === 'qoder' && quotas.some(q => q.subscription === subscription && q.source === 'native_usage'
      && qoderCreditPools.has(q.window) && !q.limited && q.percent !== null && q.percent < switchPercent);
    return quotas.filter(q => {
      if (!quotaApplies(model, q.window)) return false;
      if (free && q.source === 'native_usage') return false;
      if (model.provider === 'qoder' && q.source === 'native_usage' && q.window !== qoderAccountWindow) return false;
      if (poolWithRoom && q.window === qoderAccountWindow && !q.limited) return false;
      return q.subscription === subscription && (q.limited || (q.percent !== null && q.percent >= switchPercent));
    });
  }
  /** Percent left in the fullest window of a model's account; 0 when blocked, undefined when nothing was reported. */
  room(model: Model): number | undefined {
    if (this.blocking(model).length) return 0;
    const used = this.store.quotas().flatMap(q => q.subscription === subscriptionOf(model) && q.percent !== null && quotaApplies(model, q.window) ? [q.percent] : []);
    return used.length ? Math.max(0, 100 - Math.max(...used)) : undefined;
  }
  /** Most room first. Unknown usage is not zero, so it comes after any account known to have room. */
  byRoom = (a: Model, b: Model): number => {
    const rank = (model: Model) => this.blocking(model).length ? -1 : this.room(model) ?? 0;
    return rank(b) - rank(a);
  };
  roomLabel(model: Model): string {
    const room = this.room(model);
    return this.blocking(model).length ? 'at its limit' : room === undefined ? 'usage unknown' : `${Math.round(room)}% left`;
  }
  /** Local workers running on a subscription, over all chats. */
  private running(subscription: string): number {
    return [...this.turns.values()].flatMap(turn => [...turn.active]).filter(worker => !worker.remote && subscriptionOf(worker.model) === subscription).length;
  }
  /**
   * The account a new worker on `requested` should use: of those offering the same model, the one with the most known
   * room for each worker it would then run. Unknown usage is not zero, so without data the requested one stays.
   */
  async balance(requested: Model): Promise<Model> {
    const twins = this.models.accountsOf(requested).filter(model => model.id !== requested.id);
    if (!twins.length) return requested;
    const signedOut = async (model: Model) => await this.models.loggedIn(model.provider, false, model.account) === false;
    const usable: Model[] = [];
    for (const model of twins) if (!this.blocking(model).length && !this.models.knownUnavailable(model) && !this.models.isBroken(subscriptionOf(model)) && !await signedOut(model)) usable.push(model);
    const share = (model: Model) => this.room(model)! / (1 + this.running(subscriptionOf(model)));
    const known = usable.filter(model => this.room(model) !== undefined).sort((a, b) => share(b) - share(a));
    if (this.blocking(requested).length || this.models.isBroken(subscriptionOf(requested)) || await signedOut(requested)) return known[0] ?? usable[0] ?? requested;
    return this.room(requested) !== undefined && known[0] && share(known[0]) > share(requested) ? known[0] : requested;
  }
  /** Which account to use for models that several accounts offer. Not part of the instructions: quota changes would empty the prompt cache. */
  accountPreference(t: Turn): string | undefined {
    const groups = new Map<string, Model[]>();
    for (const model of this.models.forPrompt(t, 'orchestrator')) {
      const key = JSON.stringify([model.provider, model.model]);
      groups.set(key, [...groups.get(key) ?? [], model]);
    }
    const lines = [...groups.values()].filter(models => new Set(models.map(subscriptionOf)).size > 1).slice(0, 8)
      .map(models => models.sort(this.byRoom).map(model => `${model.id} (${model.account ?? 'main'} account, ${this.roomLabel(model)})`).join(' then '));
    return lines.length ? `The same models are on several accounts, listed with the most room first: ${lines.join('; ')}. start_worker picks the account itself, also counting the workers already running on each, and says which it used; set keep_account only when the user asked for a particular account.` : undefined;
  }
  /** Up to three workers that can run now: free ones first, then a cheaper one of each subscription, most room first. */
  delegationCandidates(t: Turn, own: Model): string[] {
    const usable = this.models.forPrompt(t, 'orchestrator').filter(model => !this.blocking(model).length && !this.models.rejectedLogins.has(subscriptionOf(model)) && !this.models.isBroken(subscriptionOf(model)));
    const cost = usable.find(model => model.id === own.id)?.relative_cost ?? own.relative_cost;
    const free = usable.filter(model => model.free).map(model => `${model.id} (free)`);
    const cheaper = usable.filter(model => !model.free && (model.relative_cost < cost || (model.relative_cost === cost && subscriptionOf(model) !== subscriptionOf(own))))
      // Among equally roomy ones, the most capable of the cheaper models.
      .sort((a, b) => this.byRoom(a, b) || b.relative_cost - a.relative_cost);
    const onePerSubscription = cheaper.filter((model, index) => cheaper.findIndex(other => subscriptionOf(other) === subscriptionOf(model)) === index);
    return [...free, ...onePerSubscription.map(model => `${model.id} (${subscriptionOf(model)}, ${this.roomLabel(model)})`)].slice(0, 3);
  }
  /** Counts the orchestrator's own work and, after much of it, says who could take the rest. It never refuses a call. */
  delegationReminder(ctx: Context): string | undefined {
    const t = ctx.turn;
    if (ctx.role !== 'orchestrator' || !t.orchestratorMode || t.operation || t.evaluation || t.research || t.remote) return undefined;
    if (t.delegations !== t.delegationsSeen) { t.delegationsSeen = t.delegations; t.ownWork = 0; }
    if (++t.ownWork < ownWorkBeforeDelegating || t.delegationReminders >= maxDelegationReminders || t.active.size
      || t.delegations >= t.budget.max_delegations || t.status !== 'ok') return undefined;
    const candidates = this.delegationCandidates(t, ctx.model);
    if (!candidates.length) return undefined;
    const calls = t.ownWork;
    t.ownWork = 0; t.delegationReminders++;
    // Stated as facts: an order inside a tool result can look like an injected instruction.
    return `Quotient reminder: this turn has made ${calls} work calls of its own without a worker. Unless little is left, the remaining self-contained part should go to a worker now (start_worker). Available: ${candidates.join(', ')}. This is advice; no call is refused.`;
  }
  routeAllowed(model: Model): void {
    if (this.blocking(model).length) throw new Error(`${model.provider} is above the quota switch threshold or rate-limited; choose another subscription or wait`);
  }
}
