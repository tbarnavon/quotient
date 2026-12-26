import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { CliProvider } from '../src/providers.js';
import { imageName, readGeneratedImage, readWorkspaceImage, newImages } from '../src/images.js';
import { pathInside, saveNewFile } from '../src/attached-files.js';
import { emptyUsage, orchestratorSelection, type Event, type PromptImage, type Provider, type ProviderEvent, type RunRequest, imageLimits } from '../src/types.js';

const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]), jpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.from('pixels')]);
const folder = (t: TestContext) => {
  const path = realpathSync(mkdtempSync(join(process.env.QUOTIENT_TEST_TMP ?? tmpdir(), 'quotient-images-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};
const collect = async (events: AsyncIterable<ProviderEvent>) => { const all = []; for await (const event of events) all.push(event); return all; };

test('a new file is written only inside the workspace, never over another and never through a link', async t => {
  const root = folder(t), work = join(root, 'work'), outside = join(root, 'outside'), gid = process.getgid!();
  mkdirSync(work); mkdirSync(outside); symlinkSync(outside, join(work, 'link'));
  await saveNewFile(work, 'assets/icons/a.png', png, gid);
  assert.deepEqual(readFileSync(join(work, 'assets/icons/a.png')), png);
  assert.equal(statSync(join(work, 'assets/icons/a.png')).mode & 0o777, 0o664);
  await assert.rejects(saveNewFile(work, 'assets/icons/a.png', jpeg, gid), /already exists/);
  assert.deepEqual(readFileSync(join(work, 'assets/icons/a.png')), png);
  await assert.rejects(saveNewFile(work, 'link/a.png', png, gid), /not a folder/);
  assert.ok(!existsSync(join(outside, 'a.png')));
  for (const path of ['../a.png', '/etc/a.png', '.', 'a/../../b.png', 'a\nb.png']) assert.throws(() => pathInside(work, path), /inside this chat/);
  assert.equal(pathInside(work, join(work, 'x/y.png')), 'x/y.png');
});

test('images are recognised by content, and references must be images inside the workspace', async t => {
  const root = folder(t), work = join(root, 'work'); mkdirSync(work);
  writeFileSync(join(root, 'secret.png'), png); writeFileSync(join(work, 'photo.txt'), jpeg); writeFileSync(join(work, 'fake.png'), 'password');
  symlinkSync(join(root, 'secret.png'), join(work, 'link.png'));
  assert.equal(imageName('a/logo', png), 'a/logo.png'); assert.equal(imageName('logo.JPEG', jpeg), 'logo.JPEG'); assert.equal(imageName('logo.jpg', png), 'logo.png');
  assert.throws(() => imageName('logo.png', Buffer.from('<html>')), /not an image/);
  assert.deepEqual(await readWorkspaceImage(work, 'photo.txt'), { mimeType: 'image/jpeg', data: jpeg.toString('base64') });
  await assert.rejects(readWorkspaceImage(work, 'fake.png'), /Not a PNG/);
  await assert.rejects(readWorkspaceImage(work, 'link.png'), /outside/);
  await assert.rejects(readWorkspaceImage(work, '../secret.png'), /outside/);
  await assert.rejects(readWorkspaceImage(work, 'none.png'), /No such image/);
});

test('the Codex adapter returns the image saved in the CLI home and leaves none behind', async t => {
  const root = folder(t), home = join(root, 'home'), executable = join(root, 'codex'), images = join(home, '.codex/generated_images');
  mkdirSync(join(images, 'old'), { recursive: true }); writeFileSync(join(images, 'old/ig_0.png'), jpeg);
  const script = (save: string) => writeFileSync(executable, `#!${process.execPath}
const fs=require('fs');process.stdin.resume();process.stdin.on('end',()=>{${save}
for(const e of [{type:'thread.started',thread_id:'t1'},{type:'turn.completed',usage:{input_tokens:5,output_tokens:2}}])console.log(JSON.stringify(e));});`, { mode: 0o755 });
  const sessions = { prepare: async (_r: RunRequest, command: string) => ({ command, args: [], env: process.env, home }) };
  const run = (generateImage: boolean) => collect(new CliProvider('codex', executable, sessions).run({ model: 'gpt', prompt: 'a cat', instructions: '', cwd: root, mcpUrl: 'http://localhost/tools', mcpToken: '', role: 'worker', signal: AbortSignal.timeout(10000), ...(generateImage ? { generateImage } : {}) }));
  script(`fs.mkdirSync('${images}/t1',{recursive:true});fs.writeFileSync('${images}/t1/ig_1.png',Buffer.from('${png.toString('hex')}','hex'));`);
  const made = (await run(true)).filter(event => event.type === 'image');
  assert.deepEqual(made.map(event => event.data), [png]);
  assert.ok(!existsSync(images));
  assert.ok(!(await run(false)).some(event => event.type === 'image'));
  rmSync(images, { recursive: true });
  script('');
  assert.deepEqual((await run(true)).map(event => event.type), ['session', 'usage', 'done']);
  // A link in place of the folder is not followed.
  symlinkSync(root, images);
  await assert.rejects(readGeneratedImage(home), /Unsafe/);
});

async function engine(t: TestContext, make: (request: RunRequest) => AsyncIterable<ProviderEvent>, options: { codex?: boolean; mode?: string } = {}) {
  const root = folder(t), project = join(root, 'projects/app'); mkdirSync(project, { recursive: true });
  const store = new Store(join(root, 'state'));
  const models = [{ id: 'claude-opus', provider: 'claude', model: 'opus', relative_cost: 2 }, ...(options.codex === false ? [] : [{ id: 'codex-sol', provider: 'codex', model: 'gpt-sol', relative_cost: 1 }])];
  const config = configSchema.parse({ models, sessions: { codex_binary: '/bin/true' }, workspace_roots: [join(root, 'projects')], scratch_root: join(root, 'scratch'), permissions: { default_mode: options.mode ?? 'full-access', approval_timeout_ms: 2000 } });
  config.spawner.gid = process.getgid!();
  const capabilities = { canOrchestrate: true, nativeFiles: true, nativeSubagents: false, compact: false, image: true, audio: false, embeddedContext: false, webSearch: true };
  let work: (request: RunRequest) => Promise<void> = async () => {};
  const auth = async () => ({ loggedIn: true, detail: 'test' });
  const claude: Provider = { capabilities, auth, run: async function* (request) { await work(request); yield { type: 'done' }; } };
  const codex: Provider = { capabilities: { ...capabilities, generatesImages: true }, auth, run: make };
  const value = new Orchestrator(config, store, options.codex === false ? { claude } : { claude, codex }, { create: async () => {}, exec: async () => { throw new Error('unused'); }, stop: async () => {} }, 'http://localhost/tools');
  value.taskListRequired = false;
  t.after(async () => { await value.close(); store.close(); });
  const chat = store.createChat(project, orchestratorSelection), events: Event[] = [];
  const turn = async (use: (tool: (args: object) => Promise<any>, request: RunRequest) => Promise<void>, attached?: PromptImage[]) => {
    let failure: unknown;
    work = async request => { try { await use(args => value.tool(request.mcpToken, 'generate_image', args), request); } catch (error) { failure = error; } };
    const status = await value.turn(chat.id, 'draw', event => {
      events.push(event);
      if (event.type === 'approval_required') queueMicrotask(() => value.approve(chat.id, event.id as string, false));
    }, undefined, 'general', undefined, undefined, false, undefined, attached ? { images: attached, omitted: 0 } : undefined);
    if (failure) throw failure;
    return status;
  };
  return { value, store, project, turn, events, config, chat };
}
const drawn: (data: Buffer) => AsyncIterable<ProviderEvent> = async function* (data) {
  yield { type: 'session', id: 's' }; yield { type: 'usage', usage: { ...emptyUsage(), input: 1000, output: 50 } }; yield { type: 'done' }; yield { type: 'image', data };
};

test('an orchestrator on another subscription makes an image, saves it and gets what shows it', async t => {
  const requests: RunRequest[] = [];
  const { project, turn, store } = await engine(t, request => { requests.push(request); return drawn(png); });
  writeFileSync(join(project, 'ref.jpg'), jpeg);
  await turn(async (tool, request) => {
    assert.ok(request.toolNames!.includes('generate_image'));
    const made = await tool({ prompt: 'a red fox', path: 'art/my fox (1).jpg', reference_paths: ['ref.jpg'], use_attached_images: true });
    assert.deepEqual(made, { path: 'art/my fox (1).png', bytes: png.length, markdown: '![image](art/my%20fox%20%281%29.png)' });
    const loose = await tool({ prompt: 'a red fox' });
    assert.match(loose.path, /^\.quotient-attachments\/[0-9a-f]{8}\/image\.png$/);
    assert.deepEqual(readFileSync(join(project, loose.path)), png);
    await assert.rejects(tool({ prompt: 'again', path: 'art/my fox (1).png' }), /already exists/);
    await assert.rejects(tool({ prompt: 'out', path: '../fox.png' }), /inside this chat/);
  }, [{ mimeType: 'image/png', data: png.toString('base64') }]);
  assert.deepEqual(readFileSync(join(project, 'art/my fox (1).png')), png);
  // The refused calls never reached the subscription.
  assert.equal(requests.length, 2);
  assert.ok(requests[0].generateImage); assert.equal(requests[0].mcpToken, ''); assert.equal(requests[0].provider, 'codex');
  assert.deepEqual(requests[0].images!.map(image => image.mimeType), ['image/png', 'image/jpeg']);
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) n FROM conversations WHERE cli='codex' AND status='ok'").get()!.n), 2);
});

test('no image: the reason reaches the model, a limit is remembered and a refused approval costs nothing', async t => {
  let calls = 0, events: ProviderEvent[] = [{ type: 'text', text: 'I cannot draw that.' }, { type: 'done' }];
  const { turn, project, events: seen } = await engine(t, async function* () { calls++; yield* events; });
  await turn(async tool => {
    await assert.rejects(tool({ prompt: 'x' }), /The model said: I cannot draw that/);
    events = [{ type: 'error', message: 'usage limit reached', rateLimited: true, resetAt: Date.now() + 3_600_000 }];
    await assert.rejects(tool({ prompt: 'x' }), /usage limit reached/);
    await assert.rejects(tool({ prompt: 'x' }), /at its limit/);
  });
  assert.equal(calls, 2);
  assert.ok(seen.some(event => event.type === 'done' && event.status === 'ok'));
  const asked = await engine(t, () => { throw new Error('must not run'); }, { mode: 'supervised' });
  await asked.turn(async tool => { await assert.rejects(tool({ prompt: 'x', path: 'x.png' }), /denied/); });
  assert.ok(!existsSync(join(project, 'x.png')));
});

test('the tool is absent without a model that makes images', async t => {
  const { turn } = await engine(t, () => drawn(png), { codex: false });
  await turn(async (tool, request) => {
    assert.ok(!request.toolNames!.includes('generate_image'));
    await assert.rejects(tool({ prompt: 'x' }), /unavailable/);
  });
});

test('images attached after a worker started go to it with the next message, once', async t => {
  const workers: RunRequest[] = [];
  const { value, turn, chat } = await engine(t, async function* (request) {
    workers.push(request);
    yield { type: 'session', id: 's' }; yield { type: 'done' };
  });
  const first: PromptImage = { mimeType: 'image/png', data: png.toString('base64') }, later: PromptImage = { mimeType: 'image/jpeg', data: jpeg.toString('base64') };
  let calls = 0, id = '';
  await turn(async (_tool, request) => {
    const tool = (name: string, args: object): Promise<any> => value.tool(request.mcpToken, name, args);
    if (++calls === 1) {
      id = (await tool('start_worker', { model: 'codex-sol', task: 'look', context: '' })).id;
      await tool('wait_worker', { id });
      value.steer(chat.id, 'and these', { images: [first, later], omitted: 1 });
      return;
    }
    if (calls > 2) return;
    const asked = await tool('ask_worker', { id, question: 'see?' });
    assert.equal(asked.images_sent, 1);
    assert.match(asked.images_not_sent, /1 attached image\(s\) cannot be sent/);
    await tool('wait_worker', { id });
    const again = await tool('redirect_worker', { id, instruction: 'go on' });
    assert.equal(again.images_sent ?? again.images_not_sent, undefined);
    await tool('wait_worker', { id });
  }, [first]);
  assert.deepEqual(workers.map(request => request.images), [[first], [later], undefined]);
  assert.match(workers[1]!.prompt, /1 attached image\(s\) are included/);
});

test('one worker is given no more images than a session may hold', () => {
  const image = (name: string, length = 4): PromptImage => ({ mimeType: 'image/png', data: name.padEnd(length, 'A') });
  const held = Array.from({ length: imageLimits.count - 1 }, (_, index) => image(`h${index}`));
  assert.deepEqual(newImages(held, [held[0]!, image('new'), image('new'), image('more')]), { images: [image('new')], over: 1 });
  assert.equal(newImages([image('big', imageLimits.total - 2)], [image('next')]).over, 1);
});
