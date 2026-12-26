import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { NetworkStore, UserSettingsStore } from '../src/settings.js';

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
  // Settings saved before CPU and memory options existed keep their other values.
  const { cpus: _cpus, memory_gb: _memory, ...workers } = values.workers;
  store.db.prepare("UPDATE server_preferences SET value=? WHERE key='user_settings'").run(JSON.stringify({ ...values, workers, runtime: { idle_timeout_ms: 120000 } }));
  const upgraded = fileConfig(); new UserSettingsStore(store, upgraded);
  assert.equal(upgraded.budget.max_delegations, 6);
  assert.deepEqual([upgraded.workers.cpus, upgraded.workers.memory_gb], [1, 1]);
  assert.deepEqual(upgraded.runtime, { idle_timeout_ms: 120000, cpus: 1, memory_gb: 1 });
  again.reset();
  assert.equal(restarted.budget.max_delegations, 3);
  assert.equal(again.view().customized, false);
});

test('a saved 60 s approval default is raised once, and other choices stay', t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileConfig = () => configSchema.parse({ workspace_roots: [root] });
  assert.equal(fileConfig().permissions.approval_timeout_ms, 600_000);
  for (const [saved, expected] of [[60_000, 600_000], [120_000, 120_000]] as const) {
    const store = new Store(join(root, `state-${saved}`));
    t.after(() => store.close());
    const values = new UserSettingsStore(store, fileConfig()).view().values;
    // As an install from before the marker left it.
    store.db.prepare("DELETE FROM server_preferences WHERE key='approval_timeout_default_raised'").run();
    const old = { ...values, permissions: { ...values.permissions, approval_timeout_ms: saved } };
    store.db.prepare("INSERT INTO server_preferences(key,value) VALUES('user_settings',?)").run(JSON.stringify(old));
    const upgraded = fileConfig();
    const settings = new UserSettingsStore(store, upgraded);
    assert.equal(upgraded.permissions.approval_timeout_ms, expected);
    // 60 s chosen afterwards is the user's own choice, and an hour is the new limit.
    settings.update({ ...old, permissions: { ...old.permissions, approval_timeout_ms: 60_000 } });
    const restarted = fileConfig(); new UserSettingsStore(store, restarted);
    assert.equal(restarted.permissions.approval_timeout_ms, 60_000);
    settings.update({ ...old, permissions: { ...old.permissions, approval_timeout_ms: 3_600_000 } });
    assert.throws(() => settings.update({ ...old, permissions: { ...old.permissions, approval_timeout_ms: 3_600_001 } }), /approval_timeout_ms/);
  }
});

test('approvals cannot add up to an entry that makes all saved network access unreadable', t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-network-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(join(root, 'state')); t.after(() => store.close());
  const network = new NetworkStore(store, configSchema.parse({ workspace_roots: [root] }));
  const names = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}.example.com`);
  network.add('scratch', { sources: ['npm'], domains: names(100, 'a') });
  assert.throws(() => network.add('scratch', { sources: [], domains: names(1, 'b') }), /At most 100 domains/);
  assert.equal(network.view(true).projects[0]!.domains.length, 100);
});

test('one entry can be removed from a project whose folder is gone', async t => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-network-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(join(root, 'state')); t.after(() => store.close());
  const network = new NetworkStore(store, configSchema.parse({ workspace_roots: [root] }));
  const project = join(root, 'gone'); mkdirSync(project);
  await network.update({ project, sources: ['npm', 'java'], domains: [] });
  rmSync(project, { recursive: true });
  await network.update({ project, sources: ['java'], domains: [] });
  assert.deepEqual(network.view(true).projects, [{ project, sources: ['java'], domains: [] }]);
  await assert.rejects(network.update({ project: join(root, 'never'), sources: ['java'], domains: [] }), /existing project folder/);
});
