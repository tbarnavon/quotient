import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { UserSettingsStore } from '../src/settings.js';

test('settings saved in the UI override the file, survive a restart and reset to the file', t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileConfig = () => configSchema.parse({ workspace_roots: [root], budget: { max_tokens: 5000, max_delegations: 3, timeout_ms: 60000, max_tool_calls: 10 } });
  const store = new Store(join(root, 'state'));
  t.after(() => store.close());
  const config = fileConfig();
  const settings = new UserSettingsStore(store, config);
  assert.equal(settings.view().customized, false);
  const values = { ...settings.view().values, budget: { ...config.budget, max_delegations: 6 }, quota: { ...config.quota, switch_percent: 98 } };
  settings.update(values);
  assert.equal(config.budget.max_delegations, 6);
  assert.equal(config.quota.switch_percent, 98);
  assert.throws(() => settings.update({ ...values, budget: { ...values.budget, max_delegations: 99 } }), /budget.max_delegations/);
  assert.equal(config.budget.max_delegations, 6);

  const restarted = fileConfig();
  const again = new UserSettingsStore(store, restarted);
  assert.equal(restarted.budget.max_delegations, 6);
  assert.equal(again.view().defaults.budget.max_delegations, 3);
  assert.equal(again.view().customized, true);
  again.reset();
  assert.equal(restarted.budget.max_delegations, 3);
  assert.equal(again.view().customized, false);
});
