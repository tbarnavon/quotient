import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CacheWatch, type CacheState } from '../src/cache-notice.js';
import { Store } from '../src/store.js';
import type { ProviderEvent, Usage } from '../src/types.js';

const call = { provider: 'claude', model: 'opus', instructions: 'i1', tools: 't1' };
const saved = (patch: Partial<CacheState> = {}): CacheState => ({ session: 's', model: 'opus', instructions: 'i1', tools: 't1', at: Date.now(), context: 100_000, ...patch });
const usage = (cacheRead: number, cacheWrite: number, scope: 'request' | 'thread' = 'request', patch: Partial<Usage> = {}): ProviderEvent =>
  ({ type: 'usage', scope, usage: { input: 0, output: 1, cacheRead, cacheWrite, estimated: false, ...patch } });
function watch(previous: CacheState | undefined, patch: Partial<typeof call> = {}, resumed: string | undefined = previous?.session) {
  const states: CacheState[] = [];
  return { states, watch: new CacheWatch(previous, resumed, { ...call, ...patch }, state => states.push(state)) };
}
const lost = 'Prompt cache lost: about 100k tokens were read again at full price. ';

test('a lost cache is reported with its size and likely cause', () => {
  const cases: [CacheState, Partial<typeof call>, string][] = [
    [saved(), {}, 'Cause unknown.'],
    [saved(), { model: 'sonnet' }, 'Likely cause: the model changed.'],
    [saved(), { instructions: 'i2' }, 'Likely cause: Quotient’s instructions to the model changed.'],
    [saved(), { tools: 't2' }, 'Likely cause: the list of tools changed.'],
    [saved({ at: Date.now() - 2 * 3_600_000 }), {}, 'Likely cause: more than an hour passed since the last message.'],
    [saved(), { model: 'sonnet', tools: 't2' }, 'Likely cause: the model changed and the list of tools changed.'],
    // Codex gets the instructions with each message, and gives no cache lifetime.
    [saved({ at: 0 }), { provider: 'codex', instructions: 'i2' }, 'Cause unknown.'],
  ];
  for (const [previous, change, cause] of cases) assert.equal(watch(previous, change).watch.see(usage(0, 100_000)), lost + cause);
});

test('nothing is reported when there was no cache to lose or the loss cannot be told', () => {
  const quiet = (previous: CacheState | undefined, events: ProviderEvent[], resumed = previous?.session) => {
    const value = watch(previous, {}, resumed);
    assert.deepEqual(events.map(event => value.watch.see(event)).filter(Boolean), []);
    return value.states;
  };
  // A new session, and a session other than the one saved.
  quiet(undefined, [{ type: 'session', id: 'new' }, usage(0, 100_000)]);
  quiet(saved(), [usage(0, 100_000)], 'another');
  quiet(saved(), [usage(90_000, 10_000)]);
  quiet(saved({ context: 30_000 }), [usage(12_000, 19_000)]);
  quiet(saved(), [usage(55_000, 45_000)]);
  quiet(saved(), [{ type: 'compacted' }, usage(0, 100_000)]);
  quiet(saved(), [usage(0, 40_000)]);
  assert.deepEqual(quiet(saved(), [usage(0, 100_000, 'request', { estimated: true })]), []);
  assert.deepEqual(quiet(saved(), [{ type: 'usage', usage: { input: 100_000, output: 1, cacheRead: 0, cacheWrite: 0, estimated: false } }]), []);
  assert.deepEqual(quiet(saved(), [usage(0, 0)]), []);
});

test('one call reports a loss at most once', () => {
  const value = watch(saved());
  assert.equal(value.watch.see(usage(0, 100_000)), `${lost}Cause unknown.`);
  assert.equal(value.watch.see(usage(0, 100_000)), undefined);
  assert.equal(value.states.at(-1)!.context, 100_000);
});

test('thread totals are turned into the share of one turn', () => {
  const first = watch(undefined, { provider: 'codex' });
  first.watch.see({ type: 'session', id: 's' });
  assert.equal(first.watch.see(usage(0, 100_000, 'thread')), undefined);
  assert.deepEqual(first.states[0]!.totals, { read: 0, uncached: 100_000 });
  assert.equal(watch(first.states[0], { provider: 'codex' }).watch.see(usage(100_000, 101_000, 'thread')), undefined);
  assert.equal(watch(first.states[0], { provider: 'codex' }).watch.see(usage(0, 200_000, 'thread')), `${lost}Cause unknown.`);
  // Without earlier totals this turn's share is unknown.
  assert.equal(watch(saved(), { provider: 'codex' }).watch.see(usage(0, 200_000, 'thread')), undefined);
});

test('the cache state survives reopening the store, also after an upgrade from schema 16', t => {
  const root = mkdtempSync(join(process.env.QUOTIENT_TEST_TMP ?? tmpdir(), 'quotient-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let store = new Store(root);
  const chat = store.createChat(root, 'claude-opus'), state = saved({ totals: { read: 1, uncached: 2 } }), path = store.path;
  store.close();
  const db = new DatabaseSync(path); db.exec('DROP TABLE cache_state; PRAGMA user_version=16'); db.close();
  store = new Store(root);
  assert.equal(store.cacheState(chat.id), undefined);
  store.saveCacheState(chat.id, saved());
  store.saveCacheState(chat.id, state);
  store.close();
  store = new Store(root);
  assert.deepEqual(store.cacheState(chat.id), state);
  store.close();
});
