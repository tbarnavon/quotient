import type { Store } from './store.js';
import { subscriptionKey, usageBaselines } from './usage-data.js';

export type QuotaForecast = {
  subscription: string; window: string; percent: number; resetsAt: number;
  /** When the window would be used up at the recent pace; null when it resets first. */
  reachesAt: number | null;
};

const hour = 3_600_000;
/** `lookback` is how much recent use sets the pace. Weekly windows need whole days, or nights would skew it. */
const windows: Record<string, { length: number; lookback: number; minimum: number }> = {
  five_hour: { length: 5 * hour, lookback: 1.5 * hour, minimum: hour / 3 },
  seven_day: { length: 168 * hour, lookback: 48 * hour, minimum: 12 * hour },
  weekly: { length: 168 * hour, lookback: 48 * hour, minimum: 12 * hour },
};
// resets_at jitters by minutes, and two sources can disagree by a percent or two.
const resetTolerance = hour / 2;
const percentTolerance = 3;

/** Extends the recent pace of each quota window to its limit. Omits windows with too little to go on. */
export function quotaForecasts(store: Store, now = Date.now()): QuotaForecast[] {
  const baselines = usageBaselines(store);
  return store.quotas(now).flatMap(({ subscription, window, percent, resetsAt, limited }) => {
    const shape = Object.hasOwn(windows, window) ? windows[window]! : undefined;
    if (!shape || percent === null || percent >= 100 || limited || resetsAt === null || resetsAt <= now) return [];
    const since = Math.max(now - shape.lookback, baselines.get(subscriptionKey(subscription)) ?? 0);
    const rows = store.db.prepare(`
      SELECT ts, percent_used AS percent, resets_at AS resetsAt FROM quota_snapshots
      WHERE subscription=? AND window=? AND ts BETWEEN ? AND ? AND percent_used IS NOT NULL ORDER BY ts DESC, id DESC
    `).iterate(subscription, window, since, now) as Iterable<{ ts: number; percent: number; resetsAt: number | null }>;
    let first = { ts: now, percent }, refilled = false;
    for (const row of rows) {
      if (row.resetsAt !== null && Math.abs(row.resetsAt - resetsAt) > resetTolerance) break;
      if (row.percent > first.percent + percentTolerance) { refilled = true; break; }
      first = row;
    }
    const opened = resetsAt - shape.length;
    if (!refilled && opened >= since && opened < first.ts) first = { ts: opened, percent: 0 };
    const elapsed = now - first.ts, rise = percent - first.percent;
    if (elapsed < shape.minimum) return [];
    const reachesAt = rise > 0 ? Math.round(now + (100 - percent) * elapsed / rise) : Infinity;
    return [{ subscription, window, percent, resetsAt, reachesAt: reachesAt < resetsAt ? reachesAt : null }];
  });
}
