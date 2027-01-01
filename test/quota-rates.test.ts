import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { quotaRates } from '../src/quota-rates.js';

const minute = 60_000;
const base = Date.UTC(2026, 0, 1);

/** Writes calls and two-minute snapshots whose percent follows known rates per million input tokens. */
function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-rates-'));
  const store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const chat = store.createChat('/workspace', 'claude-opus');
  const prompt = store.prompt(chat.id, 'x');
  let now = 0, percent = 0, reset = base + 5 * 3_600_000, snapshots = 0;
  const snapshot = () => {
    // Jitter of up to 4 minutes, and no reset time at 0 %, as codex reports it.
    const resetsAt = percent === 0 ? null : reset + (snapshots++ % 5) * minute;
    store.db.prepare("INSERT INTO quota_snapshots(ts,subscription,window,percent_used,resets_at,limited,source) VALUES(?,?,?,?,?,0,'cli')")
      .run(base + now * minute, 'claude', 'five_hour', Math.floor(percent), resetsAt);
  };
  const wait = (minutes: number, rise = 0) => {
    for (let i = 0; i < minutes; i += 2) { now += 2; percent = Math.min(100, percent + rise * 2 / minutes); snapshot(); }
  };
  const record = (model: string, start: number, end: number, tokens: number, estimated = false, cacheRead = 0) => {
    const conversation = store.conversation(prompt, 'claude', model, 'worker');
    store.db.prepare('INSERT INTO calls VALUES(?,?,?,?,?,0,?,0,?,?,NULL,NULL)')
      .run(`${conversation}`, conversation, base + end * minute, (end - start) * minute, tokens, cacheRead, Number(estimated), 'ok');
    store.db.prepare("UPDATE conversations SET status='ok' WHERE id=?").run(conversation);
  };
  /** A call of `minutes` that raises the window by `rise`, after an idle gap. */
  const call = (model: string, tokens: number, rise: number, minutes = 4) => {
    wait(6);
    const start = now;
    wait(minutes, rise);
    record(model, start, now, tokens);
  };
  snapshot();
  return {
    store, call, wait, record, minute: () => now,
    reset: () => { percent = 0; reset += 5 * 3_600_000; },
    rates: () => quotaRates(store, base - minute, base + (now + 60) * minute),
  };
}

const close = (actual: number | undefined, expected: number, tolerance = 0.15) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= expected * tolerance, `${actual} is not near ${expected}`);

test('one model is recovered through reset jitter', t => {
  const w = world(t);
  for (let i = 0; i < 12; i++) w.call('a', 1_000_000, 4);
  const [rate, ...rest] = w.rates();
  assert.equal(rest.length, 0);
  close(rate?.percentPerMillionWeighted, 4);
  close(rate?.percentPerMillion, 4);
  assert.equal(rate?.intervals, 12);
  assert.equal(rate?.confidence, 'medium');
});

test('the raw rate follows the model own cache mix', t => {
  const w = world(t);
  for (let i = 0; i < 6; i++) {
    w.wait(6);
    const start = w.minute();
    w.wait(4, 4);
    // 0.5M input and 5M cache reads are 1M weighted tokens.
    w.record('a', start, w.minute(), 500_000, false, 5_000_000);
  }
  const [rate] = w.rates();
  close(rate?.percentPerMillionWeighted, 4);
  close(rate?.percentPerMillion, 4 / 5.5);
  close(rate?.cacheReadShare, 10 / 11, 0.001);
});

test('two overlapping models are separated', t => {
  const w = world(t);
  for (let i = 0; i < 12; i++) {
    // A long call of one model with a shorter call of the other inside it, in varying proportions.
    const long = 1_000_000 * (1 + i % 3), short = 1_000_000 * (i % 4);
    w.wait(6);
    const start = w.minute();
    w.wait(10, (long * 2 + short * 6) / 1e6);
    w.record('a', start, w.minute(), long);
    if (short) w.record('b', start + 2, start + 6, short);
    if (i === 5) w.reset();
  }
  const rates = w.rates();
  close(rates.find(r => r.model === 'a')?.percentPerMillion, 2, 0.25);
  close(rates.find(r => r.model === 'b')?.percentPerMillion, 6, 0.25);
});

test('crossed resets, capped intervals, idle rises and estimated calls are not evidence', t => {
  const w = world(t);
  for (let i = 0; i < 6; i++) w.call('a', 1_000_000, 5);
  // Idle rise: use outside any call.
  w.wait(20, 30);
  // An estimated call, with a rise that would distort the rate.
  w.wait(6);
  let start = w.minute();
  w.wait(4, 20);
  w.record('a', start, w.minute(), 1_000_000, true);
  // A call that crosses a reset.
  w.wait(6);
  start = w.minute();
  w.reset();
  w.wait(10, 3);
  w.record('a', start, w.minute(), 50_000_000);
  // A call that reaches the cap.
  w.wait(6, 80);
  w.call('a', 50_000_000, 40);
  const [rate] = w.rates();
  assert.equal(rate?.intervals, 6);
  close(rate?.percentPerMillion, 5);
});

test('a model with too little evidence is omitted', t => {
  const w = world(t);
  for (let i = 0; i < 6; i++) w.call('a', 1_000_000, 4);
  w.call('b', 1_000_000, 4);
  assert.deepEqual(w.rates().map(r => r.model), ['a']);
});
