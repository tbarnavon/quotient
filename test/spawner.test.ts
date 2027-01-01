import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readdir, symlink, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { configSchema } from '../src/config.js';
import { containerArgs, gatewaySource, DockerSpawner, SpawnerClient, spawnerServer, installationId, workspace, protectWorkspace, markExec, killExecScript, type CommandResult, type DockerRunner } from '../src/spawner.js';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LinuxSessions, sessionEnv, syncClaudeLogin } from '../src/sessions.js';
import { Store } from '../src/store.js';
import { CliProvider } from '../src/providers.js';
import type { GatewayControl, GatewayState } from '../src/gateway.js';

const ok: CommandResult = { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
const noImage: CommandResult = { ...ok, exitCode: 1, stderr: 'Error response from daemon: No such image: quotient-project' };
async function root(t: any): Promise<string> { const dir = await mkdtemp(join(tmpdir(), 'quotient-sandbox-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }

test('workspace rejects sibling prefixes, symlink escapes, root and mount metacharacters', async t => {
  const dir = await root(t); const project = join(dir, 'project'); const sibling = join(dir, 'project-other');
  await mkdir(project); await mkdir(sibling); await symlink(sibling, join(project, 'escape'));
  assert.equal(await workspace(project, [project]), project);
  await assert.rejects(workspace(sibling, [project]), /outside/);
  await assert.rejects(workspace(join(project, 'escape'), [project]), /outside/);
  await assert.rejects(workspace('/', ['/']), /Unsafe/);
  const comma = join(project, 'bad,name'); await mkdir(comma); await assert.rejects(workspace(comma, [project]), /Unsafe/);
  const alias = join(dir, 'alias'); await symlink(project, alias);
  await assert.rejects(protectWorkspace(project, configSchema.parse({ workspace_roots: [project], data_dir: join(alias, 'future-state') })), /protected/);
  assert.equal(await workspace(project, [join(dir, 'missing'), project]), project);
});

test('container policy is unprivileged, networkless, bounded and credential-free', () => {
  const config = configSchema.parse({ workspace_roots: ['/projects'] });
  const args = containerArgs(config, randomUUID(), '/projects/foo', 200001);
  assert.ok(args.includes('--init')); assert.ok(args.includes('--read-only')); assert.ok(args.includes('ALL')); assert.ok(args.includes('no-new-privileges'));
  assert.equal(args[args.indexOf('--network') + 1], 'none');
  assert.equal(args[args.indexOf('--user') + 1], '200001:1000');
  assert.ok(!args.includes('--privileged'));
  assert.doesNotMatch(args.join(' '), /docker.sock|\.claude|ANTHROPIC|QUOTIENT_TOKEN/);
});

test('git in a sandbox trusts the mounted workspace and nothing else', async t => {
  const dir = await root(t), workspacePath = join(dir, 'project'), elsewhere = join(dir, 'other'), nested = join(workspacePath, 'nested');
  for (const repo of [workspacePath, nested, elsewhere]) { await mkdir(repo); execFileSync('git', ['init', '-q', repo]); }
  const args = containerArgs(configSchema.parse({ workspace_roots: [dir] }), randomUUID(), workspacePath, 200001);
  const env = Object.fromEntries(args.flatMap((arg, i) => arg === '--env' && args[i + 1]!.startsWith('GIT_CONFIG_') ? [args[i + 1]!.split('=')] : []));
  // Git's own switch for a repository that belongs to another user.
  const status = (repo: string) => spawnSync('git', ['-C', repo, 'status'], { env: { ...env, PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } }).status;
  assert.equal(status(workspacePath), 0);
  assert.equal(status(nested), 0);
  assert.notEqual(status(elsewhere), 0);
});

test('a copy gets the installed packages of its project read-only, and only from a named volume', async t => {
  const dir = await root(t), projects = join(dir, 'projects'), scratch = join(dir, 'scratch'), project = join(projects, 'app'), copy = join(scratch, 'copy-1');
  for (const path of [join(project, 'node_modules/dep'), join(project, 'lib'), copy]) await mkdir(path, { recursive: true });
  await symlink('../node_modules', join(project, 'lib/node_modules'));
  const config = configSchema.parse({ workspace_roots: [projects], scratch_root: scratch });
  const run = async (type: string, packages: string[], origin = project) => {
    const calls: string[][] = [], id = randomUUID();
    const spawner = new DockerSpawner(config, async args => {
      calls.push(args);
      if (args[0] === 'image') return noImage;
      return args[0] === 'inspect' ? { ...ok, stdout: JSON.stringify([{ Type: type, Source: projects, Destination: projects, Name: 'stack-projects', RW: true }, { Type: 'volume', Destination: scratch, Name: 'stack-scratch', RW: true }]) } : ok;
    }, 'test', 'abcdef123456');
    await spawner.recover();
    try { await spawner.action({ action: 'create', id, chat_id: id, role: 'worker', workspace: copy, uid: 200001, project: origin, packages }); } finally { await spawner.close(); }
    const args = calls.find(args => args[0] === 'run')!; return args.flatMap((arg, index) => arg === '--mount' ? [args[index + 1]!] : []).filter(mount => mount.includes(copy) || mount.includes(project));
  };
  const mounts = await run('volume', ['node_modules', 'lib/node_modules', 'gone/node_modules']);
  assert.equal(mounts.length, 2, mounts.join('\n'));
  assert.equal(mounts[1], `type=volume,src=stack-projects,dst=${copy}/node_modules,volume-nocopy,volume-subpath=app/node_modules,readonly`);
  for (const bad of ['../app/node_modules', '/etc', 'lib', '.git', 'lib/../node_modules']) await assert.rejects(run('volume', [bad]), /Unsafe package folder/);
  await assert.rejects(run('volume', ['node_modules'], dir));
  assert.equal((await run('bind', ['node_modules']).catch((error: Error) => { assert.match(error.message, /volume/i); return [0]; })).length, 1);
});

test('sandboxes get the CPU and memory from Settings, up to what the host has, and nothing else changes', async t => {
  const dir = await root(t), calls: string[][] = [];
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => {
    calls.push(args);
    if (args[0] === 'info') return { ...ok, stdout: `{"cpus":8,"memory":${15.5 * 1024 ** 3}}` };
    return args[0] === 'image' ? noImage : ok;
  });
  const limits = async (uid: number, resources?: object) => {
    const id = randomUUID();
    await spawner.action({ action: 'create', uid, id, chat_id: randomUUID(), role: 'worker', workspace: dir, ...(resources ? { resources } : {}) });
    const args = calls.findLast(args => args[0] === 'run')!;
    return [...['--cpus', '--memory', '--memory-swap', '--pids-limit', '--tmpfs'].map(flag => args[args.indexOf(flag) + 1])];
  };
  assert.deepEqual(await limits(200001), ['1', '1g', '1g', '128', '/tmp:rw,nosuid,nodev,size=256m']);
  assert.ok(!calls.some(args => args[0] === 'info'));
  assert.deepEqual(await limits(200002, { cpus: 4, memory_gb: 8 }), ['4', '8g', '8g', '512', '/tmp:rw,nosuid,nodev,size=2048m']);
  assert.deepEqual(await limits(200003, { cpus: 64, memory_gb: 256 }), ['8', '15g', '15g', '1024', '/tmp:rw,nosuid,nodev,size=3840m']);
  await assert.rejects(limits(200004, { cpus: 0, memory_gb: 1 }));
  await spawner.close();
});

test('spawner uses Docker-assigned volume names and mounts only the selected directory', async t => {
  const dir = await root(t);
  const projects = join(dir, 'projects'), scratch = join(dir, 'scratch');
  const project = join(projects, 'team', 'repo');
  await mkdir(project, { recursive: true });
  await mkdir(scratch);
  const config = configSchema.parse({ workspace_roots: [projects], scratch_root: scratch });
  const calls: string[][] = [];
  const mounts = [
    { Type: 'volume', Destination: projects, Name: 'stack-projects', RW: true },
    { Type: 'volume', Destination: scratch, Name: 'stack-scratch', RW: true },
    { Type: 'bind', Destination: '/var/run/docker.sock', RW: true },
  ];
  const spawner = new DockerSpawner(config, async args => {
    calls.push(args);
    if (args[0] === 'image') return noImage;
    return args[0] === 'inspect' ? { ...ok, stdout: JSON.stringify(mounts) } : ok;
  }, 'test', 'abcdef123456');
  const id = randomUUID();
  const request = { action: 'create', id, chat_id: id, role: 'orchestrator', workspace: project, uid: 200001 };
  await assert.rejects(spawner.action(request), /volumes have not been initialized/);
  await spawner.recover();
  await spawner.action(request);
  const args = calls.find(args => args[0] === 'run')!;
  assert.equal(args[args.indexOf('--mount') + 1], `type=volume,src=stack-projects,dst=${project},volume-nocopy,volume-subpath=team/repo`);
  assert.equal(args.filter(arg => arg === '--mount').length, 1);
  await spawner.close();
  mounts[1].Type = 'bind';
  await assert.rejects(spawner.recover(), /Expected a writable Docker volume at .*scratch/);
});

test('a bind-mounted project root needs the opt-in, and only the chat’s folder of it is mounted', async t => {
  const dir = await root(t), projects = join(dir, 'projects'), scratch = join(dir, 'scratch'), project = join(projects, 'my team', 'repo');
  await mkdir(project, { recursive: true }); await mkdir(scratch);
  const config = configSchema.parse({ workspace_roots: [projects], scratch_root: scratch });
  const calls: string[][] = [];
  let source = '/run/desktop/mnt/host/c/Users/Jean Dupont/Quotient', readable = true;
  const mounts = () => [{ Type: 'bind', Destination: projects, Source: source, RW: true }, { Type: 'volume', Destination: scratch, Name: 's', RW: true }];
  const make = (bind?: string) => new DockerSpawner(config, async args => {
    calls.push(args);
    if (args[0] === 'exec' && args.includes('test')) {
      // The marker exists while Docker is asked for it.
      assert.ok(statSync(args.at(-1)!).isFile());
      return readable ? ok : { ...ok, exitCode: 1 };
    }
    return args[0] === 'image' ? noImage : args[0] === 'inspect' ? { ...ok, stdout: JSON.stringify(mounts()) } : ok;
  }, 'test', 'abcdef123456', undefined, bind);
  await assert.rejects(make().recover(), /Expected a writable Docker volume at .*projects/);
  await assert.rejects(make(join(dir, 'elsewhere')).recover(), /Expected a writable Docker volume/);
  const mounted = async (path: string) => {
    calls.length = 0;
    const spawner = make(projects), id = randomUUID();
    await spawner.recover();
    await spawner.action({ action: 'create', id, chat_id: id, role: 'orchestrator', workspace: path, uid: 200001 });
    const args = calls.find(args => args[0] === 'run')!;
    await spawner.close();
    return args[args.indexOf('--mount') + 1];
  };
  assert.equal(await mounted(project), `type=bind,src=${source}/my team/repo,dst=${project}`);
  assert.deepEqual(await readdir(project), []);
  assert.equal(await mounted(projects), `type=bind,src=${source},dst=${projects}`);
  assert.ok(!calls.some(args => args[0] === 'exec'));
  source = '/host_mnt/Users/Dupont, "JD"/Quotient';
  assert.equal(await mounted(project), `type=bind,"src=/host_mnt/Users/Dupont, ""JD""/Quotient/my team/repo",dst=${project}`);
  source = 'C:\\Users\\me\\Quotient';
  assert.equal(await mounted(project), `type=bind,src=C:\\Users\\me\\Quotient\\my team\\repo,dst=${project}`);
  readable = false;
  await assert.rejects(mounted(project), /another folder was mounted/);
  assert.ok(calls.some(args => args[0] === 'rm'));
  assert.deepEqual(await readdir(project), []);
  // Scratch is always a volume, even when it is the folder named.
  const bound = [{ Type: 'bind', Destination: projects, Source: source, RW: true }, { Type: 'bind', Destination: scratch, Source: '/x', RW: true }];
  await assert.rejects(new DockerSpawner(config, async () => ({ ...ok, stdout: JSON.stringify(bound) }), 'test', 'abcdef123456', undefined, scratch).recover(), /volume at .*(scratch|projects)/);
  const readonly = [{ Type: 'bind', Destination: projects, Source: source, RW: false }, { Type: 'volume', Destination: scratch, Name: 's', RW: true }];
  await assert.rejects(new DockerSpawner(config, async () => ({ ...ok, stdout: JSON.stringify(readonly) }), 'test', 'abcdef123456', undefined, projects).recover(), /writable bind mount/);
});

test('spawner accepts only whitelisted operations and rejects concurrent exec', async t => {
  const dir = await root(t); const config = configSchema.parse({ workspace_roots: [dir] });
  const calls: string[][] = []; let release: (() => void) | undefined;
  const spawner = new DockerSpawner(config, async args => {
    calls.push(args);
    if (args[0] === 'image') return noImage;
    if (args[0] === 'exec') await new Promise<void>(r => { release = r; });
    return ok;
  });
  const id = randomUUID();
  await assert.rejects(spawner.action({ action: 'create', uid: 200001, id: '../oops', workspace: dir }));
  await assert.rejects(spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'orchestrator', workspace: dir, image: 'evil' }));
  await spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'orchestrator', workspace: dir });
  const running = spawner.action({ action: 'exec', id, command: 'echo hi' });
  await assert.rejects(spawner.action({ action: 'exec', id, command: 'pwd' }), /already running/);
  release!(); await running;
  await spawner.action({ action: 'stop', id });
  assert.equal(calls.at(-1)?.[0], 'rm');
  await assert.rejects(spawner.action({ action: 'exec', id, command: 'pwd' }), /Unknown sandbox/);
});

test('spawner reserves per-chat worker slots up to its ceiling during creation and keeps other chats independent', async t => {
  const dir = await root(t), chat = randomUUID(); const ids = Array.from({ length: 11 }, () => randomUUID());
  let unblock!: () => void; const gate = new Promise<void>(resolve => { unblock = resolve; });
  let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => {
    if (args[0] === 'run' && args.some(arg => arg.startsWith(`quotient-${ids[0]}-`))) { started(); await gate; }
    return args[0] === 'image' ? noImage : ok;
  });
  const create = (index: number) => spawner.action({ action: 'create', uid: 200001 + index, id: ids[index], chat_id: chat, role: 'worker', workspace: dir });
  const first = create(0);
  await ready;
  for (let index = 1; index < 10; index++) await create(index);
  await assert.rejects(create(10), /sandbox limit/);
  const otherChat = { action: 'create', uid: 200001, id: randomUUID(), chat_id: randomUUID(), role: 'worker', workspace: dir };
  await assert.rejects(spawner.action(otherChat), /UID belongs to another conversation/);
  await spawner.action({ ...otherChat, uid: 200100 });
  unblock(); await first;
  await spawner.action({ action: 'stop', id: ids[0] });
  await create(10);
  await spawner.close();
});

test('Docker timeout removes the container rather than leaving background execution', async t => {
  const dir = await root(t); const calls: string[][] = [];
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => { calls.push(args); return args[0] === 'image' ? noImage : args[0] === 'exec' ? { ...ok, timedOut: true, exitCode: null } : ok; });
  const id = randomUUID(); await spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'orchestrator', workspace: dir });
  await spawner.action({ action: 'exec', id, command: 'sleep 100', timeout_ms: 100 });
  const create = calls.find(args => args[0] === 'run')!;
  const command = calls.find(args => args[0] === 'exec')!;
  assert.equal(command[command.indexOf('--signal=KILL') + 1], '0.1s');
  assert.equal(command.at(-1), 'sleep 100');
  assert.deepEqual(calls.at(-1), ['rm', '-f', '-v', create[create.indexOf('--name') + 1]]);
  await assert.rejects(spawner.action({ action: 'stop', id }), /Unknown sandbox/);
});

/** A spawner with one sandbox, whose `docker exec` calls `respond` answers. */
async function execSandbox(t: any, respond: (args: string[]) => CommandResult | Promise<CommandResult>) {
  const dir = await root(t), calls: string[][] = [], id = randomUUID();
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => { calls.push(args); return args[0] === 'image' ? noImage : args[0] === 'exec' ? await respond(args) : ok; });
  await spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'orchestrator', workspace: dir });
  const exec = (command: string, signal?: AbortSignal) => spawner.action({ action: 'exec', id, command, timeout_ms: 100 }, signal) as Promise<CommandResult>;
  return { calls, exec, removals: () => calls.filter(args => args[0] === 'rm').length, cleanups: () => calls.filter(args => args.includes('quotient-cleanup')) };
}
const pastLimit = async () => { await new Promise(resolve => setTimeout(resolve, 130)); return { ...ok, stdout: 'partial', exitCode: 137 }; };

test('a timeout stops only that command: the sandbox stays, and stays busy until the command is gone', async t => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), cleaning = new Promise<void>(resolve => { started = resolve; });
  const s = await execSandbox(t, async args => {
    if (args.includes('quotient-cleanup')) { started(); await gate; return ok; }
    return args.at(-1) === 'slow' ? await pastLimit() : ok;
  });
  const slow = s.exec('slow');
  await Promise.race([cleaning, slow.then(() => assert.fail('The command was not cleaned up'))]);
  await assert.rejects(s.exec('next'), /already running/);
  release();
  const result = await slow;
  assert.equal(result.timedOut, true); assert.equal(result.stdout, 'partial'); assert.ok(!('sandbox_replaced' in result));
  assert.equal(s.removals(), 0);
  const mark = (args: string[]) => args.find(arg => arg.startsWith('QUOTIENT_EXEC='))!.split('=')[1]!;
  const command = s.calls.find(args => args.at(-1) === 'slow')!, cleanup = s.cleanups()[0]!;
  assert.equal(cleanup[cleanup.indexOf('quotient-cleanup') + 1], mark(command));
  assert.equal((await s.exec('next')).exitCode, 0);
  assert.notEqual(mark(s.calls.findLast(args => args.at(-1) === 'next')!), mark(command));
});

test('past the limit, 124 is a timeout like 137', async t => {
  const dir = await root(t), id = randomUUID();
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => args[0] === 'image' ? noImage : args.includes('timeout') ? { ...await pastLimit(), exitCode: 124 } : ok);
  await spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'orchestrator', workspace: dir });
  const result = await spawner.action({ action: 'exec', id, command: 'sleep 30', timeout_ms: 100 }) as CommandResult;
  assert.deepEqual([result.timedOut, result.exitCode, result.sandbox_replaced], [true, 124, undefined]);
});

test('a command that exits 124 or 137 by itself before the limit is not a timeout', async t => {
  let code = 0;
  const s = await execSandbox(t, args => args.at(-1) === 'own' ? { ...ok, exitCode: code } : ok);
  for (code of [124, 137]) {
    const result = await s.exec('own');
    assert.equal(result.timedOut, false, String(code)); assert.equal(result.exitCode, code); assert.ok(!('sandbox_replaced' in result));
  }
  assert.equal(s.removals(), 0); assert.equal(s.cleanups().length, 0);
});

test('a sandbox is replaced, and says so, when nothing shows that the command is gone', async t => {
  const failures: [string, (args: string[]) => CommandResult | Promise<CommandResult>][] = [
    ['processes left', args => args.includes('quotient-cleanup') ? { ...ok, exitCode: 1 } : pastLimit()],
    ['cleanup hangs', args => args.includes('quotient-cleanup') ? { ...ok, exitCode: null, timedOut: true } : pastLimit()],
    ['cleanup cannot start', args => { if (args.includes('quotient-cleanup')) throw new Error('spawn docker ENOENT'); return pastLimit(); }],
    ['Docker did not answer', () => ({ ...ok, exitCode: null, timedOut: true })],
    ['the command killed the container', args => args.at(-1) === 'true' ? { ...ok, exitCode: 1, stderr: 'Error response from daemon: container abc is not running\n' } : { ...ok, exitCode: 137 }],
  ];
  for (const [name, respond] of failures) {
    const s = await execSandbox(t, respond);
    const result = await s.exec('slow');
    assert.equal(result.sandbox_replaced, true, name); assert.equal(s.removals(), 1, name);
    await assert.rejects(s.exec('next'), /Unknown sandbox/, name);
  }
  const abort = new AbortController(), s = await execSandbox(t, () => { abort.abort(); return { ...ok, exitCode: null }; });
  assert.equal((await s.exec('slow', abort.signal)).sandbox_replaced, true);
  assert.equal(s.removals(), 1); assert.equal(s.cleanups().length, 0);
});

const linux = process.platform === 'linux' && spawnSync('setsid', ['true']).status === 0;
const running = (pid: number) => { try { return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
async function until(done: () => boolean) { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(done()); }
/** Runs a script as the spawner runs a command; every `record NAME` in it notes the process started last. */
async function marked(dir: string, mark: string, script: string, names: string[]): Promise<Record<string, number>> {
  const child = spawn('bash', ['-c', `${markExec}\nrecord() { echo $! >"$DIR/$1"; }\n${script}\nwait`], { env: { PATH: process.env.PATH, DIR: dir, QUOTIENT_EXEC: mark }, stdio: 'ignore', detached: true });
  child.unref();
  const pid = (name: string) => { try { return Number(readFileSync(join(dir, name), 'utf8')); } catch { return 0; } };
  await until(() => names.every(name => pid(name) > 0));
  return { shell: child.pid!, ...Object.fromEntries(names.map(name => [name, pid(name)])) };
}
const cleanup = (mark: string, seconds: number) => spawnSync('bash', ['-c', killExecScript, 'quotient-cleanup', mark, String(seconds)], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10000 });

test('the cleanup kills all a command started, in any process group, and nothing else', { skip: !linux }, async t => {
  const dir = await root(t), mark = randomUUID(), pids: number[] = [];
  t.after(() => { for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } });
  const earlier = await marked(dir, randomUUID(), 'setsid sleep 30 & record earlier', ['earlier']);
  const unmarked = spawn('sleep', ['30'], { stdio: 'ignore' });
  const own = await marked(dir, mark, [
    'setsid sleep 30 & record session',
    'nohup sleep 30 >/dev/null 2>&1 & record nohup',
    'setsid env -i sleep 30 & record emptied',
    `setsid bash -c 'exec 199<&-; exec sleep 30' & record closed`,
    // Neither mark, but the child of a marked process.
    `setsid bash -c 'exec 199<&-; env -i sleep 30 & echo $! >"$DIR/child"; wait' & record parent`,
  ].join('\n'), ['session', 'nohup', 'emptied', 'closed', 'parent', 'child']);
  pids.push(...Object.values(own), ...Object.values(earlier), unmarked.pid!);
  const commandLine = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  await until(() => ['session', 'nohup', 'emptied', 'closed', 'child'].every(name => commandLine(own[name]!).startsWith('sleep')));
  const result = cleanup(mark, 5);
  assert.equal(result.status, 0, result.stderr);
  for (const [name, pid] of Object.entries(own)) assert.equal(running(pid), false, name);
  assert.equal(running(earlier.earlier!), true); assert.equal(running(earlier.shell!), true); assert.equal(running(unmarked.pid!), true);
});

/** Runs what `docker exec` would run as local processes. Like dockerd, it drops open output soon after the exit. */
const localDocker = (home: string): DockerRunner => async (args, timeout) => {
  if (args[0] !== 'exec') return args[0] === 'image' ? noImage : ok;
  const env: Record<string, string> = { PATH: '/usr/bin:/bin', HOME: home };
  let at = 1, cwd = home;
  for (; args[at]!.startsWith('--'); at += 2) {
    if (args[at] === '--workdir') cwd = args[at + 1]!;
    if (args[at] === '--env') { const [name, ...value] = args[at + 1]!.split('='); env[name!] = value.join('='); }
  }
  const child = spawn(args[at + 1]!, args.slice(at + 2), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', timedOut = false;
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  child.on('exit', () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 200).unref());
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
  // A process killed by a signal reaches Docker as 128 and the signal's number.
  const exitCode = await new Promise<number | null>(resolve => child.on('close', (code, signal) => resolve(signal === 'SIGKILL' ? 137 : code)));
  clearTimeout(timer);
  return { stdout, stderr, exitCode, timedOut, truncated: false };
};

test('a real timeout ends only its own processes, and a real exit 124 or 137 before the limit is no timeout', { skip: !linux }, async t => {
  const dir = await root(t), id = randomUUID(), pids: number[] = [];
  t.after(() => { for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } });
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), localDocker(dir));
  await spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'orchestrator', workspace: dir });
  const exec = (command: string, timeout_ms = 5000) => spawner.action({ action: 'exec', id, command, timeout_ms }) as Promise<CommandResult>;
  const pid = (name: string) => Number(readFileSync(join(dir, name), 'utf8'));
  await exec('setsid sleep 30 >/dev/null 2>&1 & echo $! >earlier');
  // Its output stays open in a process group of its own, which `timeout` does not reach.
  const slow = await exec('echo before; setsid sleep 30 & echo $! >session; sleep 30', 1000);
  pids.push(pid('earlier'), pid('session'));
  assert.deepEqual([slow.timedOut, slow.stdout, slow.sandbox_replaced], [true, 'before\n', undefined]);
  // GNU or Rust `timeout`.
  assert.ok(slow.exitCode === 137 || slow.exitCode === 124, String(slow.exitCode));
  assert.equal(running(pid('session')), false); assert.equal(running(pid('earlier')), true);
  for (const [command, code] of [['timeout 0.1 sleep 5', 124], ['exit 137', 137], ['kill -9 $$', 137]] as const) {
    const result = await exec(command);
    assert.deepEqual([result.timedOut, result.exitCode, result.sandbox_replaced], [false, code, undefined], command);
  }
});

const python = linux && spawnSync('python3', ['-c', 'import ctypes']).status === 0;
test('the cleanup does not vouch for a new process that hides its environment', { skip: !python }, async t => {
  const hidden = spawn('python3', ['-c', 'import ctypes, time; ctypes.CDLL(None).prctl(4, 0); print(flush=True); time.sleep(30)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => hidden.kill('SIGKILL'));
  await new Promise(resolve => hidden.stdout!.once('data', resolve));
  assert.equal(cleanup(randomUUID(), 5).status, 1);
  // One that was there before the command cannot be its own.
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(cleanup(randomUUID(), 0).status, 0);
  assert.equal(running(hidden.pid!), true);
});

test('Docker recovery and container names are scoped to one installation', async t => {
  const dir = await root(t), calls: string[][] = [];
  const config = configSchema.parse({ workspace_roots: [dir] });
  const first = installationId(config, 'quotient-first'), second = installationId(config, 'quotient-second');
  const id = randomUUID(), args = containerArgs(config, id, dir, 200001, first), other = containerArgs(config, id, dir, 200001, second);
  assert.notEqual(args[args.indexOf('--name') + 1], other[other.indexOf('--name') + 1]);
  const label = args.find(arg => arg.startsWith('quotient.installation='))!;
  await new DockerSpawner(config, async request => { calls.push(request); return { ...ok, stdout: request[0] === 'ps' ? 'abcdef123456\n' : '' }; }, first).recover();
  assert.deepEqual(calls, [['ps', '-aq', '--filter', 'label=quotient.managed=true', '--filter', `label=${label}`], ['rm', '-f', '-v', 'abcdef123456'],
    ['volume', 'ls', '-q', '--filter', 'label=quotient.managed=true', '--filter', `label=${label}`]]);
  await assert.rejects(new DockerSpawner(config, async request => ({ ...ok, stdout: request[0] === 'ps' ? 'invalid-container' : '' }), second).recover(), /Invalid Docker container/);
});

test('a failed container cleanup cannot turn a failed create into a successful retry', async t => {
  const dir = await root(t), id = randomUUID();
  let attempts = 0;
  const calls: string[] = [];
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async ([command]) => {
    if (command === 'image') return noImage;
    calls.push(command);
    if (command === 'run' && ++attempts === 1) return { ...ok, exitCode: 125 };
    if (command === 'rm' && calls.length === 2) return { ...ok, exitCode: 1, stderr: 'daemon unavailable' };
    return ok;
  });
  const request = { action: 'create', id, chat_id: id, role: 'orchestrator', workspace: dir, uid: 200001 };
  await assert.rejects(spawner.action(request), /cleanup failed/);
  await assert.rejects(spawner.action({ action: 'exec', id, command: 'pwd' }), /requires cleanup/);
  await spawner.action(request);
  assert.deepEqual(calls, ['run', 'rm', 'rm', 'run']);
});

test('slow removals are retried, keep the command result, and hold the next request until they finish', async t => {
  const dir = await root(t), id = randomUUID(), removals: string[] = []; let slow = true, failing = false;
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => {
    if (args[0] === 'image') return noImage;
    if (args[0] === 'exec') return args.at(-1) === 'slow' ? { ...ok, stdout: 'partial', exitCode: null, timedOut: true } : { ...ok, stdout: 'done' };
    if (args[0] !== 'rm') return ok;
    if (failing) return { ...ok, exitCode: 1, stderr: 'daemon unavailable' };
    removals.push('rm'); if (!slow) return ok;
    if (removals.length === 1) return { ...ok, exitCode: null, timedOut: true };
    if (removals.length === 2) return { ...ok, exitCode: 1, stderr: 'Error response from daemon: removal of container x is already in progress' };
    return ok;
  });
  const secret = 'x'.repeat(40), server = spawnerServer(spawner, secret);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new SpawnerClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`, secret);
  const create = () => client.create(id, dir, { chatId: id, role: 'orchestrator', uid: 200001 });
  await create();
  const first = client.exec(id, 'slow', 1000);
  while (!removals.length) await new Promise(resolve => setTimeout(resolve, 5));
  const second = create();
  const result = await first; assert.equal(result.timedOut, true); assert.equal(result.stdout, 'partial');
  await second; assert.equal(removals.length, 3);
  assert.equal((await client.exec(id, 'next', 1000)).stdout, 'done');
  slow = false; failing = true;
  assert.equal((await client.exec(id, 'slow', 1000)).stdout, 'partial');
  await assert.rejects(client.exec(id, 'next', 1000), /requires cleanup/);
  failing = false; await create();
  assert.equal((await client.exec(id, 'next', 1000)).stdout, 'done');
});

test('packages install without workspace access and later sandboxes use the saved project image', async t => {
  const dir = await root(t), project = join(dir, 'project'), other = join(dir, 'other'), scratch = join(dir, 'scratch');
  for (const path of [project, other, join(scratch, 'a'), join(scratch, 'b')]) await mkdir(path, { recursive: true });
  const config = configSchema.parse({ workspace_roots: [project, other], scratch_root: scratch });
  const images = new Map([[config.spawner.image, { id: 'sha256:base1', labels: null as Record<string, string> | null }]]);
  const calls: string[][] = []; let installExit = 0, gate: Promise<void> | undefined;
  const spawner = new DockerSpawner(config, async args => {
    calls.push(args);
    if (args[0] === 'image' && args[1] === 'inspect') { const image = images.get(args.at(-1)!); return image ? { ...ok, stdout: JSON.stringify(image) } : noImage; }
    if (args[0] === 'run' && args.includes('quotient-install')) { await gate; return { ...ok, exitCode: installExit, stderr: installExit ? 'E: Unable to locate package' : '' }; }
    if (args[0] === 'commit') {
      const labels = Object.fromEntries(args.filter(arg => arg.startsWith('LABEL ')).map(arg => /^LABEL ([^=]+)="(.*)"$/.exec(arg)!.slice(1)));
      images.set(args.at(-1)!, { id: `sha256:project${calls.length}`, labels });
    }
    return ok;
  }, 'test');
  const install = (workspace: string, packages: string[], wait_ms = 1000) => spawner.action({ action: 'install', workspace, packages, wait_ms });
  const packages = (workspace: string) => spawner.action({ action: 'packages', workspace });
  const installs = () => calls.filter(args => args.includes('quotient-install'));
  const tail = (args: string[]) => args.slice(args.indexOf('quotient-install') + 1);
  const from = (args: string[]) => args[args.indexOf('bash') - 1];
  for (const name of ['sudo-', '-o', 'a b', 'x;id', 'Foo', './x.deb']) await assert.rejects(install(project, [name]), name);
  await assert.rejects(install('/', ['cmake']), /outside|Unsafe/);
  assert.equal(calls.length, 0);

  assert.deepEqual(await packages(project), { installed: [] });
  assert.deepEqual(await install(project, ['g++', 'cmake']), { status: 'installed', packages: ['cmake', 'g++'] });
  const args = installs()[0]!;
  assert.equal(args[args.indexOf('--network') + 1], 'bridge');
  for (const flag of ['--mount', '--volume', '-v', '--env', '--privileged']) assert.ok(!args.includes(flag), flag);
  assert.ok(args.includes('no-new-privileges')); assert.equal(from(args), config.spawner.image);
  assert.deepEqual(tail(args), ['cmake', 'g++']);
  assert.ok(calls.find(call => call[0] === 'commit')!.includes('USER node'));
  assert.deepEqual(calls.at(-1), ['rm', '-f', args[args.indexOf('--name') + 1]]);
  assert.deepEqual(await packages(project), { installed: ['cmake', 'g++'] });
  assert.deepEqual(await packages(other), { installed: [] });

  const sandboxImage = async (workspace: string, uid: number) => {
    const id = randomUUID(); await spawner.action({ action: 'create', id, chat_id: id, role: 'orchestrator', workspace, uid });
    const run = calls.findLast(call => call[0] === 'run')!; assert.equal(run[run.indexOf('--network') + 1], 'none'); return run.at(-3)!;
  };
  const tag = await sandboxImage(project, 200001);
  assert.match(tag, /^quotient-project:[a-f0-9]{40}$/);
  assert.equal(await sandboxImage(other, 200002), config.spawner.image);

  await install(project, ['sdcc']);
  assert.equal(from(installs()[1]!), tag); assert.deepEqual(tail(installs()[1]!), ['sdcc']);
  images.get(config.spawner.image)!.id = 'sha256:base2';
  await install(project, ['imagemagick']);
  assert.equal(from(installs()[2]!), config.spawner.image);
  assert.deepEqual(tail(installs()[2]!), ['cmake', 'g++', 'imagemagick', 'sdcc']);

  installExit = 1;
  assert.deepEqual(await install(project, ['nope']), { status: 'failed', error: 'E: Unable to locate package' });
  assert.deepEqual(await packages(project), { installed: ['cmake', 'g++', 'imagemagick', 'sdcc'] });

  // A long install keeps running, is joined by the same request and refuses a different one.
  installExit = 0; let release!: () => void; gate = new Promise(resolve => { release = resolve; });
  const before = installs().length;
  assert.deepEqual(await install(join(scratch, 'a'), ['jq'], 0), { status: 'installing' });
  assert.deepEqual(await packages(join(scratch, 'b')), { installed: [], pending: ['jq'] });
  await assert.rejects(install(join(scratch, 'b'), ['tree'], 0), /already installing/);
  const joined = install(join(scratch, 'b'), ['jq']); release();
  assert.deepEqual(await joined, { status: 'installed', packages: ['jq'] });
  assert.equal(installs().length, before + 1);
  assert.deepEqual(await packages(join(scratch, 'a')), { installed: ['jq'] });

  // The random suffix changes with each received copy. Ordinary scratch and other senders stay separate.
  const copy = join(scratch, 'remote-copy-' + 'a'.repeat(64) + '-ABC123'), later = copy.replace('ABC123', 'XYZ789');
  const unrelated = join(scratch, 'remote-copy-' + 'b'.repeat(64) + '-ABC123');
  for (const path of [copy, later, unrelated]) await mkdir(path);
  assert.deepEqual(await packages(copy), { installed: [] });
  assert.deepEqual(await install(copy, ['tree']), { status: 'installed', packages: ['tree'] });
  assert.deepEqual(await packages(later), { installed: ['tree'] });
  assert.deepEqual(await packages(unrelated), { installed: [] });
  assert.deepEqual(await packages(join(scratch, 'a')), { installed: ['jq'] });

  // A failure nobody was waiting for is reported once to the next identical request.
  installExit = 1; gate = new Promise(resolve => { release = resolve; });
  assert.deepEqual(await install(other, ['nope'], 0), { status: 'installing' });
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await packages(other), { installed: [], pending: ['nope'] });
  assert.equal((await install(other, ['nope']) as any).status, 'failed');
  assert.deepEqual(await packages(other), { installed: [] });
  await spawner.close();
  await assert.rejects(install(other, ['jq']), /shutting down/);
});

function fakeGateway(blocked: string[] = []) {
  const states: GatewayState[] = [];
  const control: GatewayControl & { down: boolean } = {
    down: false,
    async setState(state) { if (control.down) throw new Error('ECONNREFUSED'); states.push(structuredClone(state)); },
    async takeBlocked() { return blocked.splice(0); },
  };
  return { states, control, blocked };
}

/** The home volume a `docker run` should mount: named after its container and user, and labelled for recovery. */
const homeName = (args: string[]) => `${args[args.indexOf('--name') + 1]}-home-${args[args.indexOf('--user') + 1]!.split(':')[0]}`;
const homeMount = (args: string[]) => `type=volume,src=${homeName(args)},dst=/var/cache/quotient,volume-label=quotient.managed=true,volume-label=${args.find(arg => arg.startsWith('quotient.installation='))}`;

/** A spawner with a gateway, whose timers the test moves; `take` returns the changes asked of Docker since the last call. */
async function homeSpawner(t: TestContext, answer: (args: string[]) => CommandResult | Promise<CommandResult> | undefined = () => undefined) {
  const dir = await root(t), id = randomUUID(); let calls: string[][] = [];
  const config = configSchema.parse({ workspace_roots: [dir], gateway: { directory: '/gateway' } });
  const spawner = new DockerSpawner(config, async args => { calls.push(args); return await answer(args) ?? (args[0] === 'image' ? noImage : ok); }, 'test', undefined, fakeGateway().control);
  assert.equal(spawner.homeMs, 24 * 60 * 60_000); spawner.homeMs = 60 * 60_000;
  t.after(() => spawner.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const create = (more: object = {}) => spawner.action({ action: 'create', uid: 200001, id, chat_id: id, role: 'worker', workspace: dir, ...more });
  const take = () => { const done = calls.filter(args => ['rm', 'volume', 'run'].includes(args[0]!)); calls = []; return done; };
  const minutes = async (count: number) => { t.mock.timers.tick(count * 60_000); await new Promise(resolve => setImmediate(resolve)); };
  return { spawner, id, create, take, minutes, stop: () => spawner.action({ action: 'stop', id }) };
}

test('a home stays for its time after its sandbox stops, and is never deleted while one uses it', async t => {
  const { id, spawner, create, take, minutes, stop } = await homeSpawner(t);
  await create();
  const [first] = take(), mount = homeMount(first!), volume = homeName(first!);
  assert.ok(first!.includes(mount));
  await create(); assert.deepEqual(take(), []);
  await create({ renew: true });
  assert.deepEqual(take().map(args => [args[0], args.includes(mount)]), [['rm', false], ['run', true]]);
  await assert.rejects(create({ renew: true, uid: 200002 }), /another conversation/);
  await minutes(600); assert.deepEqual(take(), []);
  // Called back in time: the same home, and the old time no longer counts.
  await stop(); await minutes(59); await create();
  assert.deepEqual(take().map(args => [args[0], args.includes(mount)]), [['rm', false], ['run', true]]);
  await minutes(600); assert.deepEqual(take(), []);
  await stop(); take(); await minutes(59);
  // At work without a sandbox: the core asks for more time, for this one only.
  await spawner.action({ action: 'keep', ids: [id] }); await minutes(59); assert.deepEqual(take(), []);
  await spawner.action({ action: 'keep', ids: [randomUUID()] }); await minutes(1);
  assert.deepEqual(take(), [['volume', 'rm', '-f', volume]]);
  // Another user could not read the files, so it gets its own home.
  await create({ uid: 200002 }); const other = take()[0]!;
  assert.ok(other.includes(homeMount(other))); assert.notEqual(homeName(other), volume);
});

test('a sandbox that was killed or could not start keeps its home', async t => {
  let broken = false;
  const { spawner, id, create, take, minutes } = await homeSpawner(t, args =>
    args[0] === 'exec' && args.at(-1) === 'hang' ? { ...ok, exitCode: null, timedOut: true } : args[0] === 'run' && broken ? { ...ok, exitCode: 1, stderr: 'no space' } : undefined);
  await create(); const volume = homeName(take()[0]!);
  assert.equal((await spawner.action({ action: 'exec', id, command: 'hang' }) as CommandResult).sandbox_replaced, true);
  broken = true; await assert.rejects(create(), /no space/); broken = false;
  await create();
  assert.deepEqual(take().filter(args => args[0] !== 'rm').map(args => [args[0], homeName(args)]), [['run', volume], ['run', volume]]);
  await minutes(600); assert.deepEqual(take(), []);
});

test('a home that cannot be deleted is tried again, and a new sandbox waits for a deletion under way', async t => {
  let answer: ((result: CommandResult) => void) | undefined;
  const { create, take, minutes, stop } = await homeSpawner(t, args => args[0] === 'volume' ? new Promise(resolve => { answer = resolve; }) : undefined);
  t.mock.method(console, 'error', () => {});
  await create(); await stop(); take(); await minutes(60);
  assert.equal(take().length, 1);
  answer!({ ...ok, exitCode: 1, stderr: 'volume is in use' }); await minutes(0);
  await minutes(60); assert.equal(take().length, 1);
  const again = create();
  // Long enough for a creation that does not wait to reach Docker.
  const began = performance.now(); while (performance.now() - began < 100) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(take(), []);
  answer!(ok); await again;
  assert.deepEqual(take().map(args => args[0]), ['run']);
  await minutes(600); assert.deepEqual(take(), []);
});

test('a restarted spawner keeps the homes it finds for their time, and touches no other volume', async t => {
  let found = '';
  const { spawner, create, take, minutes } = await homeSpawner(t, args => args[1] === 'ls' ? { ...ok, stdout: `${found}\nprojects\n` } : args[0] === 'ps' ? { ...ok, stdout: '' } : undefined);
  await create(); const used = homeName(take()[0]!), unused = `quotient-${randomUUID()}-0123456789abcdef-home-200009`;
  await spawner.close(); take();
  found = `${used}\n${unused}`;
  await spawner.recover();
  assert.deepEqual(take(), [['volume', 'ls', '-q', '--filter', 'label=quotient.managed=true', '--filter', 'label=quotient.installation=test']]);
  await minutes(59); await create(); assert.equal(homeName(take()[0]!), used);
  await minutes(60); assert.deepEqual(take(), [['volume', 'rm', '-f', unused]]);
});

test('a sandbox mounts only its own gateway folder and a disk cache, and reports what was refused', async t => {
  const dir = await root(t), project = join(dir, 'project'), scratch = join(dir, 'scratch');
  await mkdir(project); await mkdir(join(scratch, 'a'), { recursive: true });
  const config = configSchema.parse({ workspace_roots: [project], scratch_root: scratch, gateway: { directory: '/gateway' } });
  const calls: string[][] = [], gateway = fakeGateway();
  const spawner = new DockerSpawner(config, async args => { calls.push(args); return args[0] === 'image' ? noImage : ok; }, 'test', undefined, gateway.control);
  const policy = { global: ['pypi.org'], projects: { [project]: ['registry.npmjs.org'] } };
  assert.deepEqual(await spawner.action({ action: 'network', policy }), { available: true });
  const one = randomUUID(), two = randomUUID();
  await spawner.action({ action: 'create', id: one, chat_id: one, role: 'orchestrator', workspace: project, uid: 200001 });
  await spawner.action({ action: 'create', id: two, chat_id: two, role: 'orchestrator', workspace: join(scratch, 'a'), uid: 200002 });
  // The folder is registered before Docker is asked to mount it.
  assert.deepEqual(gateway.states.at(-1), { policy, sandboxes: { [one]: project, [two]: 'scratch' } });
  const run = calls.find(args => args[0] === 'run')!;
  const mounts = run.filter((_, index) => run[index - 1] === '--mount');
  assert.deepEqual(mounts.slice(1), [`type=bind,src=/gateway/${one},dst=/run/quotient,readonly`, homeMount(calls.find(args => args[0] === 'run')!)]);
  assert.doesNotMatch(mounts.join(' '), new RegExp(two));
  assert.equal(run[run.indexOf('--network') + 1], 'none'); assert.ok(run.includes('--read-only'));
  const env = Object.fromEntries(run.filter((_, index) => run[index - 1] === '--env').map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
  assert.equal(env.HOME, '/var/cache/quotient/home'); assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:3128');
  assert.equal(env.npm_config_audit, 'false'); assert.equal(env.npm_config_fund, 'false');
  assert.match(env.JAVA_TOOL_OPTIONS!, /-Duser\.home=\/var\/cache\/quotient\/home .*-Djavax\.net\.ssl\.trustStore=\/run\/quotient\/truststore\.p12/);
  assert.equal(run.at(-3), 'sh'); assert.match(run.at(-1)!, /forward\.mjs/); assert.equal(run.at(-4), config.spawner.image);
  assert.deepEqual(calls.find(args => args[0] === 'exec')!.slice(1, 3), ['--user', '0:0']);

  gateway.blocked.push('a.example.com', 'a.example.com', 'b.example.com');
  const result = await spawner.action({ action: 'exec', id: one, command: 'curl' }) as CommandResult;
  assert.deepEqual(result.blocked_domains, ['a.example.com', 'b.example.com']);
  assert.ok(!('blocked_domains' in (await spawner.action({ action: 'exec', id: one, command: 'true' }) as object)));
  await spawner.action({ action: 'stop', id: one });
  assert.deepEqual(Object.keys(gateway.states.at(-1)!.sandboxes), [two]);
  const name = calls.find(args => args[0] === 'run')!; const container = name[name.indexOf('--name') + 1];
  assert.deepEqual(calls.at(-1), ['rm', '-f', '-v', container]);
  await spawner.close();
});

test('without a gateway that answers, sandboxes start and run with no network', async t => {
  const dir = await root(t), gateway = fakeGateway(); gateway.control.down = true;
  for (const [config, control] of [[configSchema.parse({ workspace_roots: [dir], gateway: { directory: '/gateway' } }), gateway.control], [configSchema.parse({ workspace_roots: [dir] }), undefined]] as const) {
    const calls: string[][] = [];
    const spawner = new DockerSpawner(config, async args => { calls.push(args); return args[0] === 'image' ? noImage : ok; }, 'test', undefined, control);
    const id = randomUUID();
    assert.deepEqual(await spawner.action({ action: 'network' }), { available: false });
    await spawner.action({ action: 'create', id, chat_id: id, role: 'orchestrator', workspace: dir, uid: 200001 });
    assert.equal((await spawner.action({ action: 'exec', id, command: 'pwd' }) as CommandResult).exitCode, 0);
    const run = calls.find(args => args[0] === 'run')!;
    assert.equal(run.filter(arg => arg === '--mount').length, 1);
    assert.deepEqual(run.slice(-2), ['sleep', 'infinity']); assert.ok(run.includes('HOME=/tmp/home'));
    assert.equal(calls.filter(args => args[0] === 'exec').length, 1);
    await spawner.close();
  }
});

test('a containerized spawner mounts the sandbox folder of the gateway volume it finds on itself', async t => {
  const dir = await root(t), projects = join(dir, 'projects'), scratch = join(dir, 'scratch');
  await mkdir(projects); await mkdir(scratch);
  const config = configSchema.parse({ workspace_roots: [projects], scratch_root: scratch, gateway: { directory: '/gateway' } });
  const calls: string[][] = [], gateway = fakeGateway();
  const mounts = [{ Type: 'volume', Destination: projects, Name: 'p', RW: true }, { Type: 'volume', Destination: scratch, Name: 's', RW: true }, { Type: 'volume', Destination: '/gateway', Name: 'quotient_gateway', RW: true }];
  const spawner = new DockerSpawner(config, async args => { calls.push(args); return args[0] === 'image' ? noImage : args[0] === 'inspect' ? { ...ok, stdout: JSON.stringify(mounts) } : ok; }, 'test', 'abcdef123456', gateway.control);
  await spawner.recover();
  const id = randomUUID();
  await spawner.action({ action: 'create', id, chat_id: id, role: 'orchestrator', workspace: projects, uid: 200001 });
  assert.ok(calls.find(args => args[0] === 'run')!.includes(`type=volume,src=quotient_gateway,dst=/run/quotient,volume-nocopy,volume-subpath=${id},readonly`));
  assert.throws(() => gatewaySource('/a,b', id), /Unsafe/);
  await spawner.close();
});

test('native Linux boundary permits workspace files and rejects outside paths, symlinks, truncation and rename', async t => {
  if (process.platform !== 'linux') return t.skip('Linux kernel boundary');
  const dir = await root(t), project = join(dir, 'project'), home = join(dir, 'home'), launcher = join(dir, 'session');
  await mkdir(project); await mkdir(home); await writeFile(join(dir, 'secret'), 'private');
  await symlink(dir, join(project, 'escape'));
  execFileSync('cc', ['-O2', '-Wall', '-Wextra', '-Werror', fileURLToPath(new URL('../../native/session.c', import.meta.url)), '-o', launcher]);
  const check = spawnSync(launcher, ['--check'], { encoding: 'utf8' });
  if (check.status !== 0) { assert.equal(check.status, 125); assert.match(check.stderr, /Landlock/); return t.skip('Kernel disables Landlock; fail-closed check passed'); }
  const code = `import os,sys\nroot=sys.argv[1]\np='native.txt'\nopen(p,'w').write('native-ok')\nassert open(p).read()=='native-ok'\nfor path in [root+'/secret', 'escape/secret', root+'/home-other/state']:\n try: open(path).read()\n except PermissionError: pass\n else: raise AssertionError('outside read allowed')\nfor operation in [lambda: open(root+'/created','w'), lambda: os.truncate(root+'/secret',0), lambda: os.rename(p,root+'/moved')]:\n try: operation()\n except (PermissionError,OSError): pass\n else: raise AssertionError('outside mutation allowed')\nassert os.listdir('.')==['escape','native.txt'] or set(os.listdir('.'))=={'escape','native.txt'}\nprint('boundary-ok')`;
  await mkdir(join(dir, 'home-other')); await writeFile(join(dir, 'home-other/state'), 'another-session');
  const result = spawnSync(launcher, [String(process.getuid!()), String(process.getgid!()), project, home, '--', '/usr/bin/python3', '-I', '-c', code, dir], { encoding: 'utf8', env: sessionEnv(home) });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /boundary-ok/);
  const source = join(dir, 'single.c'), executable = join(dir, 'single');
  const neutral = join(dir, 'neutral'); await mkdir(neutral);
  await writeFile(source, `#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  char cwd[512];
  if (argc != 4 || !getcwd(cwd, sizeof(cwd)) || strcmp(cwd, argv[3])) return 1;
  FILE *state = fopen(argv[1], "w");
  if (!state || fputs("session state", state) < 0 || fclose(state)) return 2;
  if (fopen(argv[2], "r") || errno != EACCES) return 3;
  execl("/usr/bin/true", "true", (char *)0);
  if (errno != EACCES) return 4;
  puts("single-executable-ok");
  return 0;
}
`);
  execFileSync('cc', ['-static', '-Wall', '-Wextra', '-Werror', source, '-o', executable]);
  const isolated = spawnSync(launcher, [String(process.getuid!()), String(process.getgid!()), neutral, home, '--single-executable', executable, join(home, 'state'), join(project, 'native.txt'), neutral], { encoding: 'utf8', env: sessionEnv(home) });
  assert.equal(isolated.status, 0, isolated.stderr); assert.match(isolated.stdout, /single-executable-ok/);
  // A CLI may start its one named helper, which stays inside the same boundary, and nothing else.
  const parentSource = join(dir, 'parent.c'), parent = join(dir, 'parent');
  await writeFile(parentSource, `#include <errno.h>
#include <stdio.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc != 6) return 10;
  execl(argv[2], argv[2], (char *)0);
  if (errno != EACCES) return 11;
  execl(argv[1], argv[1], argv[3], argv[4], argv[5], (char *)0);
  return errno == EACCES ? 12 : 13;
}
`);
  execFileSync('cc', ['-static', '-Wall', '-Wextra', '-Werror', parentSource, '-o', parent]);
  const other = join(dir, 'other'); await copyFile(executable, other);
  const launch = (...mode: string[]) => spawnSync(launcher, [String(process.getuid!()), String(process.getgid!()), neutral, home, ...mode, executable, other, join(home, 'state'), join(project, 'native.txt'), neutral], { encoding: 'utf8', env: sessionEnv(home) });
  const helped = launch('--with-helper', parent, executable);
  assert.equal(helped.status, 0, helped.stderr); assert.match(helped.stdout, /single-executable-ok/);
  assert.equal(launch('--single-executable', parent).status, 12);
  assert.equal(launch('--with-helper', parent, 'relative').status, 125);
  const forbidden = spawnSync(launcher, ['0', '0', project, home, '--', '/usr/bin/true'], { encoding: 'utf8' });
  assert.equal(forbidden.status, 125);
});

test('CLI identities survive reopen, cannot switch workspaces, and native sessions never fall back', async t => {
  const dir = await root(t); let store = new Store(dir);
  const identity = randomUUID(), uid = store.sessionIdentity(identity, '/projects/a');
  assert.equal(uid, 200001); assert.notEqual(store.sessionIdentity(randomUUID(), '/projects/a'), uid);
  assert.throws(() => store.sessionIdentity(identity, '/projects/b'), /another workspace/);
  store.close(); store = new Store(dir); t.after(() => store.close());
  assert.equal(store.sessionIdentity(identity, '/projects/a'), uid);
  if (process.getuid?.() !== 0) await assert.rejects(new LinuxSessions(configSchema.parse({ workspace_roots: [dir] }), store).check(), /no same-user fallback/);
  const events = []; for await (const event of new CliProvider('claude').run({ model: 'haiku', prompt: 'hi', instructions: '', cwd: dir, mcpUrl: '', mcpToken: '', role: 'orchestrator', signal: AbortSignal.timeout(1000) })) events.push(event);
  assert.match(JSON.stringify(events), /no same-user fallback/);
  process.env.QUOTIENT_TOKEN = 'never-forward';
  assert.equal(sessionEnv(dir).QUOTIENT_TOKEN, undefined); assert.equal(sessionEnv(dir).ANTHROPIC_API_KEY, undefined);
  delete process.env.QUOTIENT_TOKEN;
});

test('Claude logins stay in step between the shared home and a session copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'quotient-login-sync-'));
  const shared = join(root, 'shared'), session = join(root, 'session'), uid = process.getuid!();
  // Only root may give a file to a group it is not in, so use this user's own group.
  const gid = process.getgid!();
  const login = (refreshToken: string, expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: `a-${refreshToken}`, refreshToken, expiresAt } });
  const path = (home: string) => join(home, '.claude/.credentials.json');
  try {
    for (const home of [shared, session]) mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(path(shared), login('r1', 1000), { mode: 0o600 });
    writeFileSync(path(session), login('r0', 500), { mode: 0o640 });
    await syncClaudeLogin(session, shared, uid, gid);
    assert.equal(readFileSync(path(session), 'utf8'), login('r1', 1000));
    writeFileSync(path(session), login('r2', 2000));
    await syncClaudeLogin(session, shared, uid, gid);
    assert.equal(readFileSync(path(shared), 'utf8'), login('r2', 2000));
    assert.equal(statSync(path(shared)).mode & 0o777, 0o600);
    writeFileSync(path(session), '{"not":"a login"}');
    await syncClaudeLogin(session, shared, uid, gid);
    assert.equal(readFileSync(path(shared), 'utf8'), login('r2', 2000));
    assert.equal(readFileSync(path(session), 'utf8'), login('r2', 2000));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('simultaneous creations cannot take more than the sandbox slots of a chat', async t => {
  const dir = await root(t), chat = randomUUID();
  const spawner = new DockerSpawner(configSchema.parse({ workspace_roots: [dir] }), async args => args[0] === 'image' ? noImage : ok);
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => spawner.action({ action: 'create', id: randomUUID(), chat_id: chat, role: 'orchestrator', workspace: dir, uid: 200001 + i })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
});
