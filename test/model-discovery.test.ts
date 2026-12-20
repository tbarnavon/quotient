import assert from 'node:assert/strict';
import test from 'node:test';
import { qoderPricedModels } from '../src/model-discovery.js';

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
