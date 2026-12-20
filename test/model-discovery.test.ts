import assert from 'node:assert/strict';
import test from 'node:test';
import { parseClaudeLimits, parseCodexLimits, qoderPricedModels } from '../src/model-discovery.js';

test('reads live Qoder credit factors and excludes disabled and custom providers', () => {
  assert.deepEqual(qoderPricedModels({ models: [
    { value: 'efficient', displayName: 'Efficient', priceFactor: 0 },
    { value: 'auto', displayName: 'Auto', priceFactor: 0.3 },
    { value: 'free', displayName: 'Free', isFree: true },
    { value: 'unknown', displayName: 'Unknown' },
    { value: 'retired', displayName: 'Retired', isEnabled: false, priceFactor: 0.2 },
    { value: 'custom', displayName: 'Custom', outerProvider: 'provider', priceFactor: 4 },
  ] }), [
    { model: 'efficient', name: 'Efficient', creditMultiplier: 0 },
    { model: 'auto', name: 'Auto', creditMultiplier: 0.3 },
    { model: 'free', name: 'Free', creditMultiplier: 0 },
    { model: 'unknown', name: 'Unknown' },
  ]);
});

test('reads subscription quota percentages and resets from both native protocols', () => {
  const reset = Date.parse('2026-12-21T00:00:00.000Z');
  const now = reset - 60_000;
  assert.deepEqual(parseClaudeLimits({
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 50, resets_at: new Date(reset).toISOString() } },
  }, now), [{ subscription: 'claude', window: 'five_hour', percent: 50, resetsAt: reset, limited: false, source: 'native_usage' }]);
  assert.deepEqual(parseCodexLimits({
    rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset / 1000 }, secondary: null },
  }, now), [{ subscription: 'codex', window: 'five_hour', percent: 100, resetsAt: reset, limited: true, source: 'native_usage' }]);
  assert.deepEqual(parseClaudeLimits({ rate_limits_available: false, rate_limits: null }, now), []);
});
