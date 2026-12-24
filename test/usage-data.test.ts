import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { quotaForecasts } from '../src/quota-forecast.js';
import { quotaRates } from '../src/quota-rates.js';
import { updateUsageData, usageData } from '../src/usage-data.js';

const hour = 3_600_000;
const now = Date.UTC(2026, 0, 10);

test('a reset restarts one subscription, keeps the records and can be undone', t => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-data-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.db.exec(`INSERT INTO chats(id,workspace,model,created_at) VALUES('c','/w','m',0);
    INSERT INTO prompts(id,chat_id,ts,original_text,status) VALUES('p','c',0,'','ok')`);
  const snapshot = store.db.prepare("INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) VALUES(?,?,'weekly',?,?,0,'cli')");
  const call = store.db.prepare('INSERT INTO calls(id,conversation_id,ts,duration_ms,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,estimated,outcome) VALUES(?,?,?,60000,1000000,0,0,0,0,?)');
  for (const cli of ['claude', 'codex']) {
    store.db.prepare("INSERT INTO conversations(id,prompt_id,cli,account,model,role,created_at,status) VALUES(?,'p',?,'default',?,'worker',0,'ok')").run(cli, cli, `${cli}-model`);
    for (let i = 0; i <= 10; i++) snapshot.run(now - (40 - 2 * i) * hour, cli === 'claude' ? 'claude/default' : cli, 10 + 4 * i, now + 60 * hour);
    for (let i = 0; i < 10; i++) call.run(`${cli}${i}`, cli, now - (39 - 2 * i) * hour, 'ok');
    // Readings right around each call, as the runtime takes them.
    for (let i = 0; i < 10; i++) for (const [offset, add] of [[-2, 0], [1, 4]] as const) {
      snapshot.run(now - (39 - 2 * i) * hour + offset * 60_000, cli === 'claude' ? 'claude/default' : cli, 10 + 4 * i + add, now + 60 * hour);
    }
  }
  const rated = () => quotaRates(store, now - 720 * hour, now).map(rate => rate.subscription);
  const forecast = () => quotaForecasts(store, now).map(row => row.subscription.replace('/default', ''));
  const view = (name: string) => usageData(store, now).subscriptions.find(row => row.subscription === name)!;
  assert.deepEqual(rated(), ['claude', 'codex']);
  assert.deepEqual(forecast().sort(), ['claude', 'codex']);
  assert.deepEqual(view('claude').models, [{ model: 'claude-model', calls: 10, tokens: 10_000_000 }]);

  updateUsageData(store, { subscription: 'claude', reset: true }, now);
  assert.deepEqual(rated(), ['codex']);
  assert.deepEqual(forecast(), ['codex']);
  assert.deepEqual(view('claude'), { subscription: 'claude', resetAt: now, readings: 0, firstReadingAt: null, models: [] });
  assert.equal(view('codex').models[0]!.calls, 10);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM calls').get()!.n, 20);

  updateUsageData(store, { subscription: 'claude', reset: false }, now);
  assert.deepEqual(rated(), ['claude', 'codex']);
  assert.throws(() => updateUsageData(store, { subscription: 'nobody', reset: true }, now), { status: 409 });
  assert.throws(() => updateUsageData(store, { subscription: 'claude' }, now), { status: 400 });
});
