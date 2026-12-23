import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ClaudeLogins } from '../src/claude-login.js';

const hour = 3_600_000;
const login = (refreshToken: string, expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: `a-${refreshToken}`, refreshToken, expiresAt } });

/** A stand-in for the CLI: like the real one it renews a login that is due, saves it, then answers. */
function setup(t: TestContext, works = true) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-claude-login-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, 'claude'), calls = join(root, 'calls');
  writeFileSync(calls, '');
  writeFileSync(command, `#!${process.execPath}
const fs = require('fs'), file = process.env.HOME + '/.claude/.credentials.json';
const old = JSON.parse(fs.readFileSync(file)).claudeAiOauth;
fs.appendFileSync(${JSON.stringify(calls)}, old.refreshToken + '\\n');
setTimeout(() => {
  if (${works} && old.expiresAt < Date.now()) fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'new', refreshToken: 'renewed', expiresAt: Date.now() + 8 * ${hour} } }));
  console.log('{"type":"control_response"}');
}, 100);
`, { mode: 0o755 });
  const home = (name: string, text: string) => {
    const path = join(root, name);
    mkdirSync(join(path, '.claude'), { recursive: true });
    writeFileSync(join(path, '.claude/.credentials.json'), text, { mode: 0o600 });
    return path;
  };
  const token = (path: string) => JSON.parse(readFileSync(join(path, '.claude/.credentials.json'), 'utf8')).claudeAiOauth.refreshToken;
  return { logins: new ClaudeLogins(command), home, token, calls: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
}
// Only root may give a file to a group it is not in, so use this user's own group.
const uid = process.getuid!(), gid = process.getgid!();

test('a login close to its end is renewed once, however many ask', async t => {
  const s = setup(t), shared = s.home('shared', login('old', Date.now() + 10 * 60_000));
  await Promise.all([s.logins.fresh(shared), s.logins.fresh(shared), s.logins.fresh(shared)]);
  await s.logins.fresh(shared);
  assert.deepEqual(s.calls(), ['old']);
  assert.equal(s.token(shared), 'renewed');
});

test('a login with time left, or none at all, is left alone', async t => {
  const s = setup(t), shared = s.home('shared', login('old', Date.now() + hour)), empty = s.home('empty', '{}');
  await s.logins.fresh(shared); await s.logins.fresh(empty); await s.logins.fresh(join(shared, 'missing'));
  assert.deepEqual(s.calls(), []);
  assert.equal(s.token(shared), 'old');
});

test('a failed renewal keeps the login and is not repeated at once', async t => {
  t.mock.method(console, 'error', () => {});
  const s = setup(t, false), shared = s.home('shared', login('old', Date.now() + 60_000));
  await s.logins.fresh(shared); await s.logins.fresh(shared);
  assert.deepEqual(s.calls(), ['old']);
  assert.equal(s.token(shared), 'old');
});

test('running sessions receive the renewed login', async t => {
  const s = setup(t), old = login('old', Date.now() + 60_000);
  const shared = s.home('shared', old), one = s.home('one', old), two = s.home('two', old);
  const finish = s.logins.track(one, shared, uid, gid);
  s.logins.track(two, shared, uid, gid);
  await s.logins.tick([shared]);
  assert.deepEqual([one, two].map(s.token), ['renewed', 'renewed']);
  await finish();
});

test('a login a session renewed itself is adopted, not renewed again', async t => {
  const s = setup(t), shared = s.home('shared', login('old', Date.now() + 60_000)), one = s.home('one', login('mine', Date.now() + 8 * hour));
  s.logins.track(one, shared, uid, gid);
  await s.logins.fresh(shared);
  assert.deepEqual(s.calls(), []);
  assert.equal(s.token(shared), 'mine');
});
