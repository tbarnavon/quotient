import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { loginEmail, NativeAuth } from '../src/native-auth.js';
import { Orchestrator } from '../src/orchestrator.js';
import { apiServer, listen } from '../src/server.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Event, type Provider } from '../src/types.js';

const token = 'x'.repeat(40);
const sandbox: Sandbox = { create: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), stop: async () => {} };
const saveClaude = (home: string, email: string) => {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude/.credentials.json'), '{"claudeAiOauth":{}}', { mode: 0o600 });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } }), { mode: 0o600 });
};

async function setup(t: any) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-accounts-')), dir = join(root, 'project'), home = join(root, 'home');
  mkdirSync(dir); mkdirSync(home); chmodSync(home, 0o700);
  const limited = new Set<string>(), ran: string[] = [];
  const provider: Provider = {
    capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async account => ({ loggedIn: existsSync(join(account ? join(home, '.quotient-accounts', account) : home, '.claude/.credentials.json')), detail: 'test' }),
    listModels: async () => [{ model: 'claude-opus-5-6', name: 'Opus 5.6' }],
    async *run(r) {
      const account = r.account ?? 'main'; ran.push(account);
      if (limited.has(account)) { yield { type: 'error', message: 'usage limit', rateLimited: true, resetAt: Date.now() + 60_000 }; return; }
      yield { type: 'text', text: 'ok' }; yield { type: 'done' };
    },
  };
  const open = () => {
    const store = new Store(join(root, 'state'));
    const config = configSchema.parse({ workspace_roots: [dir], sessions: { credential_home: home }, permissions: { default_mode: 'full-access' } });
    const engine = new Orchestrator(config, store, { claude: provider }, sandbox); engine.taskListRequired = false;
    return { store, config, engine };
  };
  const s = open();
  const auth = new NativeAuth(s.config, (p, fresh, account) => s.engine.loggedIn(p, fresh, account), (p, account) => s.engine.signedIn(p, account));
  const server = apiServer(s.engine, token, undefined, auth); await listen(server, 0, '127.0.0.1');
  const post = async (path: string, body: object) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/settings/${path}`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  t.after(async () => { await s.engine.close(); await auth.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); s.store.close(); rmSync(root, { recursive: true, force: true }); });
  const dashboard = async () => await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/usage/dashboard`, { headers: { Authorization: `Bearer ${token}` } })).json() as any;
  const status = async (instance: string) => (await post('native-auth/claude', { action: 'status', owner: '', instance })).body;
  const register = async (instance: string) => (await post('native-provider', { provider: 'claude', instance })).body;
  /** What a finished sign-in of this entry leaves behind. */
  const signIn = (instance: string, email: string) => {
    const account = s.engine.nativeAccount('claude', instance);
    saveClaude(account?.credential_home ?? home, email); s.engine.signedIn('claude', account?.id);
    return account?.id;
  };
  return { ...s, dashboard, post, status, register, signIn, open, limited, ran, home, dir };
}

test('each provider entry has its own login, and says whose it is', async t => {
  const s = await setup(t);
  s.signIn('claude', 'one@example.com');
  assert.deepEqual([(await s.status('claude')).signedIn, (await s.status('claude')).email], [true, 'one@example.com']);
  // The second entry used to answer with the first one's login.
  assert.equal((await s.status('claude-two')).signedIn, false);
  assert.deepEqual((await s.register('claude-two')).instance.models, []);

  const account = s.signIn('claude-two', 'two@example.com')!;
  assert.equal((await s.status('claude-two')).email, 'two@example.com');
  assert.equal((await s.status('claude')).email, 'one@example.com');
  const first = await s.register('claude'), second = await s.register('claude-two');
  assert.equal(first.instance.account, null);
  assert.equal(second.instance.account, account);
  assert.equal(second.instance.models.length, 1);
  assert.ok(!first.instance.models.includes(second.instance.models[0]));
  assert.deepEqual(second.emails, { claude: 'one@example.com', [`claude/${account}`]: 'two@example.com' });
  assert.deepEqual((await s.dashboard()).emails, second.emails);
  assert.equal((await s.post('native-auth/claude', { action: 'status', owner: '', instance: '../claude' })).status, 400);

  const again = s.open();
  try {
    assert.equal(again.engine.nativeAccount('claude', 'claude-two')?.id, account);
    assert.ok(again.config.models.some(model => model.id === second.instance.models[0]));
  } finally { await again.engine.close(); again.store.close(); }
});

test('an account at its limit hands the Orchestrator to the other account', async t => {
  const s = await setup(t);
  s.signIn('claude', 'one@example.com'); await s.register('claude');
  const account = s.signIn('claude-two', 'two@example.com')!; await s.register('claude-two');
  const opus = s.config.models.find(model => model.model === 'claude-opus-5-6' && !model.account)!;
  s.engine.setOrchestratorModel(opus.id);
  const chat = s.store.createChat(s.dir, orchestratorSelection), events: Event[] = [];
  s.limited.add('main');
  assert.equal(await s.engine.turn(chat.id, 'go', event => events.push(event)), 'ok');
  assert.deepEqual(s.ran, ['main', account]);
  assert.match(JSON.stringify(events), /Your other account \(claude-two-/);

  // None is a choice, so nothing takes over.
  s.engine.setBackupOrchestratorModel(null); s.ran.length = 0;
  assert.notEqual(await s.engine.turn(chat.id, 'go', () => {}), 'ok');
  assert.deepEqual(s.ran, ['main']);
});

test('signing out an added entry removes its login and models only', async t => {
  const s = await setup(t);
  s.signIn('claude', 'one@example.com'); await s.register('claude');
  const account = s.signIn('claude-two', 'two@example.com')!; await s.register('claude-two');
  assert.equal((await s.post('native-auth/claude', { action: 'logout', owner: '', instance: 'claude' })).status, 400);
  assert.equal((await s.post('native-auth/claude', { action: 'logout', owner: '', instance: 'claude-two' })).status, 200);
  assert.equal(existsSync(join(s.home, '.quotient-accounts', account)), false);
  assert.equal((await s.status('claude-two')).signedIn, false);
  assert.equal((await s.status('claude')).signedIn, true);
  assert.deepEqual((await s.register('claude-two')).instance.models, []);
  assert.ok(s.config.models.length > 0 && s.config.models.every(model => !model.account));
});

test('reads the email of a ChatGPT login and none from a broken one', async t => {
  const home = mkdtempSync(join(tmpdir(), 'quotient-email-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.codex'));
  const save = (id_token: string) => writeFileSync(join(home, '.codex/auth.json'), JSON.stringify({ tokens: { id_token } }), { mode: 0o600 });
  save(`h.${Buffer.from(JSON.stringify({ email: 'gpt@example.com' })).toString('base64url')}.s`);
  assert.equal(await loginEmail('codex', home), 'gpt@example.com');
  save('broken');
  assert.equal(await loginEmail('codex', home), undefined);
  assert.equal(await loginEmail('claude', home), undefined);
});

test('a deleted Claude entry loses its stored login, and nothing else does', async t => {
  const s = await setup(t);
  s.signIn('claude', 'main@example.com');
  const second = s.signIn('claude-two', 'two@example.com')!, third = s.signIn('claude-three', 'three@example.com')!;
  const stored = (account: string) => existsSync(join(s.home, '.quotient-accounts', account, '.claude/.credentials.json'));
  const report = (instances: unknown, named: string[] = ['claude-two', 'claude-three']) => s.post('native-accounts', { provider: 'claude', instances, named });
  const deleted = (instances: string[], removed: string[]) => s.post('native-accounts', { provider: 'claude', instances, removed });
  // A reset settings file names no added account: nothing is removed.
  assert.deepEqual((await report(['claude'], [])).body, { removed: [] });
  assert.deepEqual((await report(['claude'], ['claude'])).body, { removed: [] });
  assert.ok(stored(second) && stored(third));

  // A list that could not be read must not look like "everything was deleted".
  for (const list of [[], undefined, null]) assert.equal((await report(list)).status, 400);
  assert.ok(stored(second) && stored(third));

  assert.deepEqual((await deleted(['claude', 'claude-three'], ['claude-two'])).body, { removed: ['claude-two'] });
  assert.equal(stored(second), false);
  assert.ok(stored(third) && existsSync(join(s.home, '.claude/.credentials.json')));
  assert.equal(s.engine.instanceModels('claude', second).models.length, 0);

  // The main login stays even when its entry is gone.
  assert.deepEqual((await report(['something-else', 'claude-two'], ['claude-two'])).body, { removed: ['claude-three'] });
  assert.ok(existsSync(join(s.home, '.claude/.credentials.json')));
  assert.equal(stored(third), false);

  // The core's own list cannot be read: nothing is touched.
  const fourth = s.signIn('claude-four', 'four@example.com')!;
  s.store.db.prepare("UPDATE server_preferences SET value='[{' WHERE key='native_accounts'").run();
  assert.notEqual((await report(['claude'])).status, 200);
  assert.ok(stored(fourth));
});
