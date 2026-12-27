import { createHash } from 'node:crypto';
import type { ProviderEvent, Usage } from './types.js';

/** What the chat's provider session had cached after its last call. Hashes only, never prompt text. */
export type CacheState = {
  session: string; model: string; instructions: string; tools: string; at: number;
  /** When a turn last called, where a compaction has moved `at` since. */
  turnAt?: number;
  /** Tokens in the context: exact where requests are reported one by one, else a lower bound. */
  context: number;
  /** Codex's running totals for the thread, which one turn's usage is the difference of. */
  totals?: { read: number; uncached: number };
};

// A false alarm is worse than a missed loss, so a loss must be large both ways.
const minimumLoss = 20_000;
/** Claude Code asks for the one-hour cache on subscriptions; the other CLIs give no lifetime to rely on. */
export const claudeCacheMs = 60 * 60_000;

export const cacheHash = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Watches one call of the main conversation and says when it had to read its context again. */
export class CacheWatch {
  private previous: CacheState | undefined;
  private session: string | undefined;
  private judged = false;
  private compacted = false;
  private steps = 0;
  private readonly started = Date.now();

  /** `resumed` is the session the call continues; a new session has no cache to lose. */
  constructor(saved: CacheState | undefined, private readonly resumed: string | undefined,
    /** `instructions` is the system prompt passed; `kept` says the session goes on with its recorded one instead. */
    private readonly call: { provider: string; model: string; instructions: string; tools: string; kept?: boolean }, private readonly save: (state: CacheState) => void) {
    if (saved && saved.session === resumed) this.previous = saved;
    this.session = resumed;
  }

  /** Returns the notice to show, at most once per call. */
  see(event: ProviderEvent): string | undefined {
    if (event.type === 'session') this.session = event.id;
    if (event.type === 'compacted') this.compacted = true;
    // Each may have taken a request of its own, which a sum does not tell.
    if (event.type === 'tool' || event.type === 'text') this.steps++;
    if (event.type !== 'usage' || !event.scope || event.usage.estimated || !this.session) return undefined;
    return event.scope === 'request' ? this.request(event.usage) : this.thread(event.usage);
  }

  private request(usage: Usage): string | undefined {
    const uncached = usage.input + usage.cacheWrite, context = uncached + usage.cacheRead;
    // A refused request reports zeros and caches nothing.
    if (!context) return undefined;
    const notice = this.judge(usage.cacheRead, uncached);
    this.keep(context);
    return notice;
  }

  private thread(usage: Usage): string | undefined {
    const totals = { read: usage.cacheRead, uncached: usage.input + usage.cacheWrite };
    const before = this.resumed === undefined ? { read: 0, uncached: 0 } : this.previous?.totals;
    const read = totals.read - (before?.read ?? 0), uncached = totals.uncached - (before?.uncached ?? 0);
    // Without the earlier totals this turn's share is unknown.
    if (!before || read < 0 || uncached < 0) { this.keep(0, totals); return undefined; }
    // A turn that read less than half of the earlier context proves its first request missed.
    const notice = this.judge(read, uncached);
    // The average request is no larger than the last one.
    this.keep(Math.floor((read + uncached) / (this.steps + 1)), totals);
    return notice;
  }

  private judge(read: number, uncached: number): string | undefined {
    const previous = this.previous;
    if (this.judged) return undefined;
    this.judged = true;
    // A much smaller context was compacted or rewound, not lost.
    if (!previous || this.compacted || read + uncached < previous.context * 0.7) return undefined;
    const lost = Math.min(previous.context - read, uncached);
    if (lost < minimumLoss || lost <= previous.context / 2) return undefined;
    const causes = [
      ...(previous.model !== this.call.model ? ['the model changed'] : []),
      // Codex and Kimi get the instructions as part of each message, so a change leaves the cache alone.
      ...(['claude', 'qoder'].includes(this.call.provider) && !this.call.kept && previous.instructions !== this.call.instructions ? ['Quotient’s instructions to the model changed'] : []),
      ...(previous.tools !== this.call.tools ? ['the list of tools changed'] : []),
      ...(this.call.provider === 'claude' && this.started - previous.at > claudeCacheMs ? ['more than an hour passed since the last message'] : []),
    ];
    return `Prompt cache lost: about ${Math.round(lost / 1000)}k tokens were read again at full price. ${causes.length ? `Likely cause: ${causes.join(' and ')}.` : 'Cause unknown.'}`;
  }

  private keep(context: number, totals?: CacheState['totals']): void {
    const { model, instructions, tools } = this.call;
    this.save({ session: this.session!, model, instructions, tools, at: Date.now(), context, ...(totals ? { totals } : {}) });
  }
}
