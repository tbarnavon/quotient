import assert from 'node:assert/strict';
import test from 'node:test';
import { codexLoginFailure, hasCodexLogin, signInInteraction, nativeAuthRequest } from '../src/native-auth.js';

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
