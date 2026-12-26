import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { checkGithubArgs, GitHub, randomSecret, readSecretFile, secretSchema } from '../src/github.js';
import { Orchestrator } from '../src/orchestrator.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Event, type Provider } from '../src/types.js';

const signal = () => AbortSignal.timeout(10_000);
function folder(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-secret-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the github tool cannot set secrets, and the new one takes a file or a length, never a value', () => {
  for (const args of [['secret', 'set', 'A', '--body', 'x'], ['secret', 'set', 'A', '--body=x'], ['secret', 'set', 'A'], ['secret', 'list']]) {
    assert.throws(() => checkGithubArgs(args), /set_github_secret/, args.join(' '));
  }
  const base = { repo: 'a/b', name: 'TOKEN' };
  assert.ok(secretSchema.safeParse({ ...base, file: 'key' }).success && secretSchema.safeParse({ ...base, random_length: 32 }).success);
  for (const value of [base, { ...base, file: 'key', random_length: 32 }, { ...base, value: 'x' }, { ...base, name: '--body', file: 'k' }, { ...base, random_length: 4 }]) {
    assert.equal(secretSchema.safeParse(value).success, false, JSON.stringify(value));
  }
  assert.match(randomSecret(40).toString(), /^[A-Za-z0-9]{40}$/);
  assert.notDeepEqual(randomSecret(40), randomSecret(40));
});

test('the value is read only from a regular file of the workspace, through no link', async t => {
  const root = folder(t), workspace = join(root, 'workspace'); mkdirSync(join(workspace, 'keys'), { recursive: true });
  writeFileSync(join(workspace, 'keys/a'), 's3cret-value\n'); writeFileSync(join(root, 'outside'), 'other');
  assert.equal((await readSecretFile(workspace, 'keys/a')).toString(), 's3cret-value\n');
  symlinkSync(join(root, 'outside'), join(workspace, 'out')); symlinkSync('keys', join(workspace, 'alias')); symlinkSync('keys/a', join(workspace, 'same'));
  linkSync(join(root, 'outside'), join(workspace, 'hard'));
  writeFileSync(join(workspace, 'big'), 'x'.repeat(48 * 1024 + 1)); writeFileSync(join(workspace, 'blank'), '\n\n'); writeFileSync(join(workspace, '.credentials.json'), '{}');
  for (const path of ['../outside', join(root, 'outside'), 'out', 'alias/a', 'same', 'hard', 'big', 'blank', 'keys', 'missing', '.credentials.json']) {
    await assert.rejects(readSecretFile(workspace, path), Error, path);
  }
});

test('gh gets the value on its input only, and its errors never show it', async t => {
  const root = folder(t), command = join(root, 'gh');
  writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' "$@" > ${root}/args\ncat > ${root}/input\nif [ -e ${root}/fail ]; then echo "bad value: $(cat ${root}/input)" >&2; exit 1; fi\n`);
  chmodSync(command, 0o755);
  const github = new GitHub({ secretCommand: command }), value = Buffer.from('s3cret-first\nsecond-line\n');
  await github.setSecret({ repo: 'a/b', name: 'KEY', environment: '--body' }, value, signal());
  assert.equal(readFileSync(join(root, 'input'), 'utf8'), value.toString());
  assert.equal(readFileSync(join(root, 'args'), 'utf8'), 'secret\nset\nKEY\n--repo=a/b\n--app=actions\n--env=--body\n');
  writeFileSync(join(root, 'fail'), '');
  await assert.rejects(github.setSecret({ repo: 'a/b', name: 'KEY' }, value, signal()), (error: Error) => /bad value: \[REDACTED\]/.test(error.message) && !/s3cret|second/.test(error.message));
});

test('the tool asks like other GitHub changes, and nothing kept or returned holds the value', async t => {
  const root = folder(t), project = join(root, 'project'); mkdirSync(project);
  const secret = 'kept-out-of-everything-1234';
  writeFileSync(join(project, 'token.txt'), secret);
  const store = new Store(join(root, 'state')), config = configSchema.parse({ workspace_roots: [project], permissions: { default_mode: 'auto-edits' } });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => { throw new Error('unused'); } };
  const sent: string[] = [], results: unknown[] = [], events: Event[] = [];
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (r) {
      assert.ok(r.toolNames!.includes('set_github_secret'));
      results.push(await engine.tool(r.mcpToken, 'set_github_secret', { repo: 'a/b', name: 'TOKEN', environment: 'prod', file: 'token.txt' }));
      results.push(await engine.tool(r.mcpToken, 'set_github_secret', { repo: 'a/b', name: 'SALT', random_length: 32 }));
      yield { type: 'done' };
    } };
  const engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); });
  engine.github = Object.assign(new GitHub(), { setSecret: async (_args: unknown, value: Buffer) => { sent.push(value.toString()); } });
  const chat = store.createChat(project, orchestratorSelection);
  assert.equal(await engine.turn(chat.id, 'set them', event => {
    events.push(event);
    if (event.type === 'approval_required') queueMicrotask(() => engine.approve(chat.id, event.id as string, true));
  }), 'ok');
  assert.equal(sent[0], secret);
  assert.deepEqual(events.filter(event => event.type === 'approval_required').map(event => (event.detail as { detail: unknown }).detail), [
    { repo: 'a/b', secret: 'TOKEN', environment: 'prod', source: 'token.txt' }, { repo: 'a/b', secret: 'SALT', source: 'Random value, 32 characters' },
  ]);
  const kept = JSON.stringify([events, results, store.db.prepare('SELECT * FROM approvals').all(), store.recentConversation(chat.id)]);
  assert.ok(!kept.includes(secret) && !kept.includes(sent[1]!));
});
