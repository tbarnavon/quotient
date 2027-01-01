import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { configSchema } from '../src/config.js';
import { githubMissing } from '../src/github.js';
import { makeToolServer } from '../src/mcp-tools.js';
import { Orchestrator, directTools, orchestratorTools, remoteTools } from '../src/orchestrator.js';
import { allowedTools } from '../src/orchestrator/tool-schemas.js';
import type { Sandbox } from '../src/spawner.js';
import { Store } from '../src/store.js';
import { orchestratorSelection, type Provider, type ProviderEvent, type RunRequest } from '../src/types.js';

const left = ['github', 'wait_github_run', 'set_github_secret', 'install_packages', 'request_network'];

/** Today's list: everything is offered and nothing marks a tool as withheld. */
const full = (names: readonly string[]) => {
  for (const name of [...orchestratorTools, ...left]) assert.ok(names.includes(name), name);
  assert.ok(!names.some(name => name.startsWith('-')));
};

function setup(t: TestContext, options: { feature?: boolean; gateway?: boolean; sandbox?: Partial<Sandbox> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quotient-tools-')), dir = join(root, 'project'); mkdirSync(dir);
  const store = new Store(join(root, 'state'));
  const config = configSchema.parse({ workspace_roots: [dir], permissions: { default_mode: 'full-access' }, token_features: { task_tools: options.feature ?? true },
    ...(options.gateway ? { gateway: { directory: '/gateway' } } : {}) });
  const sandbox: Sandbox = { create: async () => {}, stop: async () => {}, exec: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }), ...options.sandbox };
  const requests: RunRequest[] = [];
  let script: (request: RunRequest) => Promise<void> = async () => {};
  const provider: Provider = { capabilities: { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: false, audio: false, embeddedContext: false, webSearch: true },
    auth: async () => ({ loggedIn: true, detail: 'test' }),
    run: async function* (request): AsyncIterable<ProviderEvent> { requests.push(request); await script(request); yield { type: 'session', id: 'session-1' }; yield { type: 'text', text: 'ok' }; yield { type: 'done' }; } };
  const engine = new Orchestrator(config, store, { claude: provider }, sandbox, 'http://localhost/tools'); engine.taskListRequired = false;
  t.after(async () => { await engine.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const chat = store.createChat(dir, orchestratorSelection);
  return { engine, store, requests, chat,
    async turn(run?: typeof script) { script = run ?? (async () => {}); assert.equal(await engine.turn(chat.id, 'go', () => {}), 'ok'); return requests.at(-1)!.toolNames!; } };
}

test('only a certainly missing sign-in counts as no GitHub', () => {
  const none = { installed: true, account: null, error: null, signIn: null };
  assert.equal(githubMissing(none), true);
  assert.equal(githubMissing({ ...none, installed: false }), true);
  assert.equal(githubMissing({ ...none, account: 'someone' }), false);
  assert.equal(githubMissing({ ...none, error: 'Could not read the GitHub sign-in.' }), false);
  assert.equal(githubMissing({ ...none, signIn: { userCode: 'A', url: 'u', expiresAt: 'e' } }), false);
});

test('tools this server cannot serve are left out when a session starts, and stay out when it resumes', async t => {
  const s = setup(t);
  let signedIn = false;
  s.engine.githubSignedIn = async () => signedIn;
  const first = await s.turn(async request => {
    await assert.rejects(s.engine.tool(request.mcpToken, 'github', { args: ['pr', 'list'], timeout_ms: 1000 }), /unavailable/);
    await assert.rejects(s.engine.tool(request.mcpToken, '-request_network', {}), /unavailable/);
  });
  for (const name of left) assert.ok(!first.includes(name), name);
  assert.ok(first.includes('github_git') && first.includes('exec') && first.includes('-request_network'));
  assert.deepEqual(s.store.withheldTools('session-1'), ['github', 'wait_github_run', 'set_github_secret', 'install_packages', 'request_network']);
  // Signing in later changes nothing for this session: its cached prompt holds the list.
  signedIn = true;
  assert.deepEqual(await s.turn(), first);
  assert.equal(s.requests.at(-1)!.sessionId, 'session-1');
});

test('nothing is left out without certainty, without a stored list or with the switch off', async t => {
  const able: Partial<Sandbox> = { network: async () => ({ available: false }), packages: async () => ({ installed: [] }), install: async () => ({ status: 'installed', packages: [] }) };
  // A configured gateway may answer later, and an unknown sign-in may work.
  const s = setup(t, { gateway: true, sandbox: able });
  s.engine.githubSignedIn = async () => { throw new Error('gh hangs'); };
  full(await s.turn());
  // A gateway that answers counts even when this configuration does not name one.
  const answering = setup(t, { sandbox: { ...able, network: async () => ({ available: true }) } });
  full(await answering.turn());
  for (const stored of [undefined, 'not JSON']) {
    const old = setup(t);
    old.engine.githubSignedIn = async () => false;
    old.store.session(old.chat.id, 'earlier', 'claude/default');
    if (stored) old.store.db.prepare('INSERT INTO session_tools(session,withheld) VALUES(?,?)').run('earlier', stored);
    full(await old.turn());
  }
  const off = setup(t, { feature: false });
  off.engine.githubSignedIn = async () => false;
  off.store.saveWithheldTools('session-1', ['exec']);
  full(await off.turn());
  full(await off.turn());
});

test('a stored list only takes away, and never changes what other kinds of turns get', () => {
  const list = (turn: object, withheld?: string[]) => allowedTools({ role: 'orchestrator', turn, ...(withheld ? { withheld } : {}) } as unknown as Parameters<typeof allowedTools>[0], { images: () => false, environments: () => false });
  assert.deepEqual(list({ orchestratorMode: false }, []), directTools);
  assert.deepEqual(list({ orchestratorMode: false }, ['github', 'generate_image', 'start_worker']), directTools.filter(name => name !== 'github'));
  assert.deepEqual(list({ orchestratorMode: true, remote: {} }, left), remoteTools);
});

test('no description points to a tool that was left out', async () => {
  const listed = async (names: string[]) => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = makeToolServer(names, async () => ({})), reader = new Client({ name: 'test', version: '1' });
    await mcp.connect(server); await reader.connect(client);
    const tools = (await reader.listTools()).tools;
    await reader.close();
    return tools;
  };
  const without = await listed(['exec', 'install_packages', '-request_network']);
  assert.deepEqual(without.map(tool => tool.name), ['exec', 'install_packages']);
  for (const tool of without) assert.doesNotMatch(tool.description!, /request_network/);
  for (const tool of await listed(['exec', 'install_packages'])) assert.doesNotMatch(tool.description!, /request_network/);
  for (const tool of await listed(['exec', 'install_packages', 'request_network'])) if (tool.name !== 'request_network') assert.match(tool.description!, /request_network/);
});
