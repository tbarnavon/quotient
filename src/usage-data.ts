import { z } from 'zod';
import { HttpError } from './http.js';
import type { Store } from './store.js';

const preference = 'usage_baselines';
const change = z.object({ subscription: z.string().min(1).max(300), reset: z.boolean() }).strict();
const dayMs = 86_400_000;

/** Quota snapshots may name the default account; calls do not. */
export const subscriptionKey = (subscription: string) => subscription.replace(/\/default$/, '');

/**
 * When the user last restarted the estimates of each subscription. A provider that changes its limits,
 * for a promotion say, makes older evidence wrong; what was used and when stays true, so nothing is deleted.
 */
export function usageBaselines(store: Store): Map<string, number> {
  const value = store.db.prepare('SELECT value FROM server_preferences WHERE key=?').get(preference)?.value;
  return new Map(value === undefined ? [] : Object.entries(z.record(z.string(), z.number()).parse(JSON.parse(String(value)))));
}

/** Restarts one subscription's estimates now, or lets them use the whole history again. */
export function updateUsageData(store: Store, raw: unknown, now = Date.now()): void {
  const parsed = change.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'Name a subscription and whether to reset it');
  const { subscription, reset } = parsed.data;
  if (!usageData(store, now).subscriptions.some(known => known.subscription === subscription)) throw new HttpError(409, 'This subscription has no recorded usage');
  const baselines = usageBaselines(store);
  if (reset) baselines.set(subscription, now); else baselines.delete(subscription);
  store.db.prepare('INSERT INTO server_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(preference, JSON.stringify(Object.fromEntries(baselines)));
}

/** What the estimates of each subscription rest on: 30 days of records, or those since its reset. */
export function usageData(store: Store, now = Date.now()) {
  const from = now - 30 * dayMs;
  const baselines = usageBaselines(store);
  const names = new Set<string>();
  const calls = store.db.prepare(`
    SELECT CASE v.account WHEN 'default' THEN v.cli ELSE v.cli||'/'||v.account END AS subscription, v.model, c.ts,
      c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens AS tokens
    FROM calls c JOIN conversations v ON v.id=c.conversation_id WHERE c.ts BETWEEN ? AND ?
  `).all(from, now) as { subscription: string; model: string; ts: number; tokens: number }[];
  const snapshots = store.db.prepare(`SELECT subscription, ts FROM quota_snapshots
    WHERE ts BETWEEN ? AND ? AND percent_used IS NOT NULL`).all(from, now) as { subscription: string; ts: number }[];
  for (const row of [...calls, ...snapshots]) names.add(subscriptionKey(row.subscription));
  return {
    subscriptions: [...names].sort().map(subscription => {
      const resetAt = baselines.get(subscription) ?? null;
      const mine = (row: { subscription: string; ts: number }) => subscriptionKey(row.subscription) === subscription && row.ts >= (resetAt ?? from);
      const models = new Map<string, { model: string; calls: number; tokens: number }>();
      for (const { model, tokens } of calls.filter(mine)) {
        const sum = models.get(model) ?? { model, calls: 0, tokens: 0 };
        models.set(model, { model, calls: sum.calls + 1, tokens: sum.tokens + tokens });
      }
      const readings = snapshots.filter(mine);
      return {
        subscription, resetAt, readings: readings.length,
        firstReadingAt: readings.length ? readings.reduce((first, row) => Math.min(first, row.ts), now) : null,
        models: [...models.values()].sort((a, b) => b.tokens - a.tokens),
      };
    }),
  };
}
