import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { quotaForecasts } from '../src/quota-forecast.js';

const hour = 3_600_000;
const now = Date.UTC(2026, 0, 10);

function forecasts(t: TestContext, window: string, resetsAt: number | null, points: [hoursAgo: number, percent: number, resetsAt?: number][]) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-forecast-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const insert = store.db.prepare("INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) VALUES(?,'claude',?,?,?,0,'cli')");
  for (const [ago, percent, reset] of points) insert.run(now - ago * hour, window, percent, reset ?? resetsAt);
  return quotaForecasts(store, now).map(({ percent, reachesAt }) => [percent, reachesAt === null ? null : Math.round((reachesAt - now) / hour)]);
}

test('extends the pace of the last two days to the weekly limit', t => {
  // 20 % in 48 hours leaves 48 hours for the other 20 %. The slow start of the week does not count.
  assert.deepEqual(forecasts(t, 'weekly', now + 72 * hour, [[90, 5], [48, 60], [24, 71], [0, 80]]), [[80, 48]]);
});
test('says nothing is reached when the window resets first or nothing was used', t => {
  assert.deepEqual(forecasts(t, 'weekly', now + 24 * hour, [[48, 60], [0, 80]]), [[80, null]]);
  assert.deepEqual(forecasts(t, 'seven_day', now + 72 * hour, [[48, 60], [0, 60]]), [[60, null]]);
});
test('counts idle time since the last snapshot', t => {
  assert.deepEqual(forecasts(t, 'weekly', now + 100 * hour, [[48, 60], [24, 80]]), [[80, 48]]);
});
test('starts from zero when the window opened within the lookback', t => {
  assert.deepEqual(forecasts(t, 'five_hour', now + 4 * hour, [[1.2, 90, now - hour], [0.5, 30], [0, 50]]), [[50, 1]]);
});
test('starts over after a refill that kept the reset time', t => {
  assert.deepEqual(forecasts(t, 'weekly', now + 90 * hour, [[40, 90], [20, 10], [0, 20]]), [[20, null]]);
});
test('leaves out windows without enough history, without a reset, or already used up', t => {
  assert.deepEqual(forecasts(t, 'weekly', now + 90 * hour, [[2, 10], [0, 20]]), []);
  assert.deepEqual(forecasts(t, 'weekly', null, [[48, 10], [0, 20]]), []);
  assert.deepEqual(forecasts(t, 'weekly', now + 90 * hour, [[48, 10], [0, 100]]), []);
  assert.deepEqual(forecasts(t, 'plan', now + 90 * hour, [[48, 10], [0, 20]]), []);
});
