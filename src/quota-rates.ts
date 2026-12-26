import type { Store } from './store.js';
import { tokenWeights } from './token-weights.js';
import { usageBaselines } from './usage-data.js';

/**
 * Estimated share of a subscription's quota window that one million tokens of a model uses, fitted
 * from the recorded quota snapshots and calls. See docs/08-usage-and-quota.md for the limits.
 */
export type QuotaRate = {
  subscription: string; window: string; model: string;
  /** Per million raw tokens, at this model's observed mix of token kinds. */
  percentPerMillion: number;
  percentPerMillionWeighted: number;
  tokens: number; cacheReadShare: number; intervals: number; percentObserved: number;
  confidence: 'low' | 'medium' | 'high';
};

const minute = 60_000;
const snapshotReach = 10 * minute;
// resets_at jitters by up to minutes; a real new period moves it by hours.
const resetTolerance = 30 * minute;
const poolPercent = 3;
// Below these a model is omitted.
const minIntervals = 3;
const minPercent = 3;
// [intervals, percent attributed to the model by the fit]
const high = [20, 30] as const;
const medium = [8, 10] as const;

type Tokens = { weighted: number; raw: number; cacheRead: number };
type Busy = { start: number; end: number; unknown: boolean; models: Map<string, Tokens> };
type Point = { ts: number; percent: number; period: number };
type Sample = { delta: number; intervals: number; period: number; key: string; models: Map<string, Tokens> };
type Call = {
  cli: string; account: string; model: string; ts: number; duration_ms: number;
  input: number; output: number; cacheRead: number; cacheWrite: number; estimated: number;
};

export function quotaRates(store: Store, from: number, to: number): QuotaRate[] {
  const busy = busyIntervals(store, from, to);
  const series = new Map<string, { subscription: string; window: string; points: Point[]; resetsAt: number | null }>();
  const snapshots = store.db.prepare(`
    SELECT ts, subscription, window, percent_used AS percent, resets_at AS resetsAt FROM quota_snapshots
    WHERE ts BETWEEN ? AND ? AND percent_used IS NOT NULL AND window IN ('five_hour','seven_day','weekly')
    ORDER BY ts, id
  `).iterate(from - snapshotReach, to + snapshotReach);
  for (const row of snapshots) {
    const { ts, percent, resetsAt, window } = row as { ts: number; percent: number; resetsAt: number | null; window: string };
    const subscription = String(row.subscription).replace(/\/default$/, '');
    const key = JSON.stringify([subscription, window]);
    let s = series.get(key);
    if (!s) series.set(key, s = { subscription, window, points: [], resetsAt: null });
    const last = s.points.at(-1);
    let period = last?.period ?? 0;
    if (last && (percent < last.percent - 0.5
      || (resetsAt !== null && s.resetsAt !== null && Math.abs(resetsAt - s.resetsAt) > resetTolerance))) {
      period++;
      s.resetsAt = null;
    }
    s.resetsAt = resetsAt ?? s.resetsAt;
    s.points.push({ ts, percent, period });
  }

  const rates: QuotaRate[] = [];
  const baselines = usageBaselines(store);
  for (const { subscription, window, points } of series.values()) {
    const samples = samplesFor(busy.get(subscription) ?? [], points, Math.max(from, baselines.get(subscription) ?? 0), to);
    rates.push(...fit(samples).map(rate => ({ subscription, window, ...rate })));
  }
  return rates.sort((a, b) => a.subscription.localeCompare(b.subscription) || a.window.localeCompare(b.window) || a.model.localeCompare(b.model));
}

/** Calls of one subscription overlap, so their rise can only be read over the merged busy time. */
function busyIntervals(store: Store, from: number, to: number) {
  const bySubscription = new Map<string, Busy[]>();
  const add = (cli: string, account: string, interval: Busy) => {
    const key = account === 'default' ? cli : `${cli}/${account}`;
    const list = bySubscription.get(key);
    if (list) list.push(interval); else bySubscription.set(key, [interval]);
  };
  // Calls are stamped when they end. Read a margin on both sides so that merging sees every overlap.
  const margin = 3 * 60 * minute;
  const calls = store.db.prepare(`
    SELECT v.cli, v.account, v.model, c.ts, c.duration_ms, c.input_tokens AS input, c.output_tokens AS output,
      c.cache_read_tokens AS cacheRead, c.cache_write_tokens AS cacheWrite, c.estimated
    FROM calls c JOIN conversations v ON v.id = c.conversation_id WHERE c.ts BETWEEN ? AND ?
  `).all(from - margin, to + margin) as Call[];
  for (const c of calls) {
    const raw = c.input + c.output + c.cacheRead + c.cacheWrite;
    const unknown = Boolean(c.estimated) || raw === 0;
    // An assumption, not a measurement: the model’s list-price ratios say what each kind of token weighs.
    const weights = tokenWeights(c.model);
    const weighted = c.input * weights.input + c.output * weights.output
      + c.cacheRead * weights.cacheRead + c.cacheWrite * weights.cacheWrite;
    add(c.cli, c.account, { start: c.ts - c.duration_ms, end: c.ts, unknown,
      models: new Map(unknown ? [] : [[c.model, { weighted, raw, cacheRead: c.cacheRead }]]) });
  }
  // A call still running has no tokens yet. Old 'running' rows are leftovers of a crash.
  const running = store.db.prepare("SELECT cli, account, created_at AS start FROM conversations WHERE status='running' AND created_at BETWEEN ? AND ?")
    .all(to - margin, to) as { cli: string; account: string; start: number }[];
  for (const { cli, account, start } of running) add(cli, account, { start, end: to + margin, unknown: true, models: new Map() });
  for (const [key, list] of bySubscription) {
    list.sort((a, b) => a.start - b.start);
    const merged: Busy[] = [];
    for (const next of list) {
      const last = merged.at(-1);
      if (last && next.start <= last.end) absorb(last, next); else merged.push(next);
    }
    bySubscription.set(key, merged);
  }
  return bySubscription;
}

function absorb(into: Busy, next: Busy) {
  into.end = Math.max(into.end, next.end);
  into.unknown ||= next.unknown;
  addTokens(into.models, next.models);
}

function addTokens(into: Map<string, Tokens>, from: Map<string, Tokens>) {
  for (const [model, t] of from) {
    const sum = into.get(model);
    into.set(model, sum ? { weighted: sum.weighted + t.weighted, raw: sum.raw + t.raw, cacheRead: sum.cacheRead + t.cacheRead } : { ...t });
  }
}

/** Percent rise around each busy interval, pooled where one rise is mostly rounding. */
function samplesFor(busy: Busy[], points: Point[], from: number, to: number) {
  // Each interval is bracketed by the last snapshot at or before it and the first at or after it.
  const spans: (Busy & { first: number; last: number })[] = [];
  let first = -1;
  let last = 0;
  for (const interval of busy) {
    while (first + 1 < points.length && points[first + 1]!.ts <= interval.start) first++;
    while (last < points.length && points[last]!.ts < interval.end) last++;
    const previous = spans.at(-1);
    // Intervals whose brackets overlap would count the same rise twice: treat them as one.
    if (previous && first < previous.last) {
      absorb(previous, interval);
      previous.last = last;
    } else spans.push({ ...interval, models: new Map(interval.models), first, last });
  }
  const samples: Sample[] = [];
  for (const span of spans) {
    const before = points[span.first];
    const after = points[span.last];
    if (span.unknown || !before || !after || span.start < from || span.end > to
      || span.start - before.ts > snapshotReach || after.ts - span.end > snapshotReach
      || before.period !== after.period || after.percent >= 100) continue;
    const delta = Math.max(0, after.percent - before.percent);
    const key = JSON.stringify([...span.models.keys()].sort());
    const pool = samples.at(-1);
    // Only the same set of models is pooled, which keeps them separable.
    if (pool && pool.period === after.period && pool.key === key && pool.delta < poolPercent) {
      pool.delta += delta;
      pool.intervals++;
      addTokens(pool.models, span.models);
    } else samples.push({ delta, intervals: 1, period: after.period, key, models: span.models });
  }
  return samples;
}

/** Non-negative least squares for delta = sum(rate × million weighted tokens), by coordinate descent. */
function fit(samples: Sample[]) {
  const columns = new Map<string, [sample: number, millions: number][]>();
  samples.forEach((sample, i) => {
    for (const [model, t] of sample.models) {
      let column = columns.get(model);
      if (!column) columns.set(model, column = []);
      column.push([i, t.weighted / 1e6]);
    }
  });
  const rate = new Map<string, number>();
  const residual = samples.map(sample => sample.delta);
  for (let pass = 0; pass < 500; pass++) {
    let moved = 0;
    for (const [model, column] of columns) {
      let dot = 0;
      let norm = 0;
      for (const [i, x] of column) { dot += x * residual[i]!; norm += x * x; }
      if (!norm) continue;
      const old = rate.get(model) ?? 0;
      const next = Math.max(0, old + dot / norm);
      for (const [i, x] of column) residual[i]! -= (next - old) * x;
      rate.set(model, next);
      moved = Math.max(moved, Math.abs(next - old) / (next || 1));
    }
    if (moved < 1e-6) break;
  }
  return [...columns.keys()].flatMap(model => {
    let weighted = 0, raw = 0, cacheRead = 0, intervals = 0, percentObserved = 0;
    for (const sample of samples) {
      const t = sample.models.get(model);
      if (!t) continue;
      weighted += t.weighted; raw += t.raw; cacheRead += t.cacheRead;
      intervals += sample.intervals; percentObserved += sample.delta;
    }
    const perWeighted = rate.get(model) ?? 0;
    const attributed = perWeighted * weighted / 1e6;
    if (intervals < minIntervals || percentObserved < minPercent || attributed < 1) return [];
    const confidence = intervals >= high[0] && attributed >= high[1] ? 'high' as const
      : intervals >= medium[0] && attributed >= medium[1] ? 'medium' as const : 'low' as const;
    return [{
      model, percentPerMillion: perWeighted * weighted / raw, percentPerMillionWeighted: perWeighted,
      tokens: raw, cacheReadShare: cacheRead / raw, intervals, percentObserved, confidence,
    }];
  });
}
