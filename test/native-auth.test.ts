import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema } from '../src/config.js';
import { NativeAuth, codexLoginFailure, hasCodexLogin, signInInteraction, nativeAuthRequest } from '../src/native-auth.js';

const id = 'login';

test('requires a complete ChatGPT credential cache to report a saved Codex login', () => {
  const cache = (value: unknown) => Buffer.from(JSON.stringify(value));
  assert.equal(hasCodexLogin(cache({ auth_mode: 'chatgpt' })), false);
  assert.equal(hasCodexLogin(cache({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture' } })), false);
  assert.equal(hasCodexLogin(cache({ auth_mode: 'apikey' })), false);
  assert.equal(hasCodexLogin(cache({ auth_mode: 'chatgpt', tokens: { access_token: 'access-fixture', refresh_token: 'refresh-fixture' } })), true);
});

test('explains Codex device failures without exposing native output', () => {
  assert.match(codexLoginFailure('Device code login is not enabled. raw-fixture'), /enable device code authorization/i);
  assert.match(codexLoginFailure('Device auth timed out'), /expired/i);
  assert.doesNotMatch(codexLoginFailure('Device code exchange failed: raw-fixture'), /raw-fixture/);
});

test('extracts interactions from the supported native CLIs', () => {
  const claude = 'https://claude.ai/oauth/authorize?code_challenge=test';
  assert.deepEqual(signInInteraction('claude', id, `Open this link:\n${claude}\n`), {
    type: 'browser', id, url: claude, requiresConsent: false,
    acceptsCallback: true, callbackKind: 'code',
  });
  const codex = 'https://auth.openai.com/codex/device';
  assert.deepEqual(signInInteraction('codex', id, `Open ${codex}\nEnter \x1b[1mABCDE-FGHI\x1b[0m\n`), {
    type: 'deviceCode', id, url: codex, userCode: 'ABCDE-FGHI',
  });
  const qoder = 'https://qoder.com/device/selectAccounts?request=test';
  assert.deepEqual(signInInteraction('qoder', id, `Please open the following URL in your browser to sign in:\n  ${qoder}\n`), {
    type: 'browser', id, url: qoder, requiresConsent: false,
  });
  const kimi = 'https://www.kimi.com/code/authorize_device';
  assert.deepEqual(signInInteraction('kimi', id, `Opening browser for Kimi device login: ${kimi}\nIf the browser did not open, paste the URL above and enter code: ABCD-1234\n`), {
    type: 'deviceCode', id, url: kimi, userCode: 'ABCD-1234',
  });
});

test('rejects untrusted URLs, incomplete device prompts and terminal control input', () => {
  assert.equal(signInInteraction('qoder', id, 'https://qoder.com.example.org/device\n'), undefined);
  assert.equal(signInInteraction('claude', id, 'https://claude.ai@evil.example/oauth\n'), undefined);
  assert.equal(signInInteraction('claude', id, 'https://claude.ai/oauth/author'), undefined);
  assert.equal(signInInteraction('kimi', id, 'https://www.kimi.com/code/authorize_device\n'), undefined);
  assert.equal(nativeAuthRequest.safeParse({
    action: 'complete', owner: 'client', flowId: '23b71cfb-572f-4adb-a312-ccc025bc439e', code: 'code\nsecond command',
  }).success, false);
});

test('creates a writable private Codex home before launching device sign-in', { skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotient-codex-login-test-'));
  const credentialHome = join(root, 'credentials');
  const binary = join(root, 'codex');
  const signedIn: string[] = [];
  const auth = new NativeAuth(configSchema.parse({
    workspace_roots: [root],
    sessions: { codex_binary: binary, credential_home: credentialHome },
  }), undefined, provider => signedIn.push(provider));
  try {
    await mkdir(credentialHome);
    // The core may drop privileges before running Codex.
    await writeFile(binary, `#!/bin/sh
set -eu
test -d "$CODEX_HOME"
test -w "$CODEX_HOME"
umask 077
printf '%s' '{"auth_mode":"chatgpt","tokens":{"access_token":"fixture","refresh_token":"fixture"}}' > "$CODEX_HOME/auth.json"
`, { mode: 0o755 });
    const owner = 'fixture';
    // Keep the mock executable accessible to the login process.
    await chmod(root, 0o755);
    let status = await auth.handle('codex', { action: 'start', owner });
    for (let attempt = 0; attempt < 100 && ['starting', 'verifying'].includes(status.phase); attempt++) {
      await delay(10);
      status = await auth.handle('codex', { action: 'status', owner });
    }
    assert.equal(status.phase, 'succeeded', status.message ?? undefined);
    assert.deepEqual(signedIn, ['codex']);
    const account = { id: 'second', credential_home: join(credentialHome, '.quotient-accounts/second') };
    const missing = await auth.handle('codex', { action: 'status', owner: '' }, account);
    assert.ok('signedIn' in missing && !missing.signedIn);
    await auth.handle('codex', { action: 'start', owner }, account);
    for (let attempt = 0; attempt < 100 && signedIn.length < 2; attempt++) await delay(10);
    const second = await auth.handle('codex', { action: 'status', owner: '' }, account);
    assert.ok('signedIn' in second && second.signedIn);
    const saved = await auth.handle('codex', { action: 'status', owner: '' });
    assert.ok('signedIn' in saved && saved.signedIn);
  } finally {
    await auth.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a saved login the CLI no longer accepts asks for a new sign-in', { skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'quotient-expired-login-'));
  let accepted: boolean | null = false;
  const checks: boolean[] = [];
  const auth = new NativeAuth(configSchema.parse({ workspace_roots: [root], sessions: { credential_home: root } }),
    async (_provider, fresh) => { checks.push(fresh); return accepted; });
  try {
    await mkdir(join(root, '.claude'));
    await writeFile(join(root, '.claude/.credentials.json'), '{"claudeAiOauth":{}}', { mode: 0o600 });
    const shared = await auth.handle('claude', { action: 'status', owner: '' });
    assert.ok('signedIn' in shared && shared.signedIn === false);
    const own = await auth.handle('claude', { action: 'status', owner: 'fixture' });
    assert.equal(own.phase, 'failed');
    assert.match(own.message ?? '', /stopped working\. Sign in again/);
    accepted = null;
    const unknown = await auth.handle('claude', { action: 'status', owner: '' });
    assert.ok('signedIn' in unknown && unknown.signedIn === true);
    assert.deepEqual(checks, [false, false, false]);
  } finally {
    await auth.close();
    await rm(root, { recursive: true, force: true });
  }
});
