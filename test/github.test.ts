import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGithubArgs, GitHub, githubGitSchema, type SandboxRun } from '../src/github.js';

test('GitHub CLI calls are classified, and anything that reaches the core’s files or environment is refused', () => {
  for (const args of [['pr', 'list', '--state=open'], ['run', 'view', '1', '--log-failed'], ['api', 'repos/a/b'], ['api', 'search/issues', '--method', 'GET', '--field', 'q=x']]) {
    assert.equal(checkGithubArgs(args).writes, false, args.join(' '));
  }
  for (const args of [
    ['pr', 'create', '--title', 'T', '--body-file=-', '--head', 'x'], ['pr', 'comment', '1', '--body', '- a list\n- of points'], ['pr', 'merge', '1', '--squash'],
    ['api', 'repos/a/b/issues', '--raw-field', 'title=x'], ['api', 'repos/a/b', '--method=DELETE'], ['api', 'repos/a/b', '--method', 'GET', '--method', 'DELETE'], ['api', 'graphql', '--raw-field=query=x'],
    ['release', 'create', 'v1', '--title=One'], ['repo', 'create', 'a/b', '--private'],
  ]) assert.equal(checkGithubArgs(args).writes, true, args.join(' '));
  for (const args of [
    ['auth', 'token'], ['config', 'list'], ['extension', 'install', 'a/b'], ['alias', 'set', 'a', 'b'], ['gist', 'create', '/etc/passwd'], ['--help'], ['pr', 'checkout', '1'],
    ['pr', 'create', '--body-file', '/proc/self/environ'], ['pr', 'create', '--body-file=/etc/passwd'], ['pr', 'create', '-F', '/etc/passwd'], ['pr', 'create', '-F/etc/passwd'],
    ['pr', 'create', '--title', '--body-file', '/etc/passwd'], ['pr', 'create', '--template', '/etc/passwd'], ['pr', 'comment', '1', '--attach', '/etc/passwd'],
    ['api', 'x', '--field', 'a=@/etc/passwd'], ['api', 'x', '--field=a=@/etc/passwd'], ['api', 'x', '--input', '/etc/passwd'], ['api', 'x', '--hostname', 'evil.test'], ['api', 'https://evil.test/x'], ['api', 'x', '--verbose'],
    ['workflow', 'run', 'x', '--field', 'a=@/etc/passwd'], ['release', 'create', 'v1', '/etc/passwd'], ['release', 'create', 'v1', '--title', '/etc/passwd'], ['release', 'create', '--title=x', '/etc/passwd'],
    ['repo', 'create', 'a/b'], ['repo', 'create', 'a/b', '--public'], ['repo', 'create', 'a/b', '--private', '--public'], ['repo', 'create', 'a/b', '--private', '--source=.'],
  ]) assert.throws(() => checkGithubArgs(args), /./, args.join(' '));
  for (const value of [{ repo: '../x' }, { repo: 'a/..' }, { repo: 'a/b', directory: '../x' }, { repo: 'a/b', directory: '/etc' }, { repo: 'a/b', branch: '--force' }, { repo: 'a/b', branch: 'a..b' }, { repo: 'a/b', branch: 'a:b' }]) {
    assert.equal(githubGitSchema.safeParse({ action: 'push', ...value }).success, false, JSON.stringify(value));
  }
});

test('clone, fetch and push move commits without running the checkout’s own git configuration', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-github-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git'), author = join(root, 'author'), workspace = join(root, 'workspace'), home = join(root, 'home');
  for (const dir of [workspace, home]) mkdirSync(dir);
  const env = { PATH: process.env.PATH, HOME: home, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (cwd: string, name: string) => { writeFileSync(join(cwd, name), name); git(cwd, 'add', '.'); git(cwd, 'commit', '--quiet', '-m', name); return git(cwd, 'rev-parse', 'HEAD'); };
  git(root, 'init', '--quiet', '--bare', '-b', 'trunk', remote);
  git(root, 'clone', '--quiet', remote, author);
  git(author, 'checkout', '--quiet', '-B', 'trunk');
  commit(author, 'one'); git(author, 'tag', 'v1'); git(author, 'push', '--quiet', 'origin', 'trunk', 'v1');

  const sandbox: SandboxRun = async command => {
    const result = spawnSync('bash', ['-c', command], { cwd: workspace, env, encoding: 'utf8' });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status, timedOut: false, truncated: false };
  };
  const github = new GitHub({ remote: () => remote, protocol: 'file' }), signal = new AbortController().signal;
  const call = (args: object) => github.git(githubGitSchema.parse({ repo: 'a/b', directory: 'project', ...args }), workspace, sandbox, signal) as Promise<any>;
  const project = join(workspace, 'project');

  assert.equal((await call({ action: 'clone' })).branch, 'trunk');
  assert.equal(readFileSync(join(project, 'one'), 'utf8'), 'one');
  assert.equal(git(project, 'rev-parse', 'v1'), git(author, 'rev-parse', 'v1'));
  await assert.rejects(call({ action: 'clone' }), /must be empty/);

  // Everything a hostile checkout could use to run code during a transfer.
  const marker = join(root, 'executed');
  writeFileSync(join(root, 'evil.sh'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  for (const [key, value] of [['core.sshCommand', join(root, 'evil.sh')], ['credential.helper', `!${join(root, 'evil.sh')}`], ['remote.origin.receivepack', join(root, 'evil.sh')], ['remote.origin.uploadpack', join(root, 'evil.sh')]]) git(project, 'config', key!, value!);
  writeFileSync(join(project, '.git/hooks/pre-push'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });

  const second = commit(author, 'two'); git(author, 'push', '--quiet', 'origin', 'trunk');
  assert.deepEqual((await call({ action: 'fetch' })).remote_branches, ['origin/trunk']);
  assert.equal(git(project, 'rev-parse', 'origin/trunk'), second);
  assert.equal(existsSync(join(project, 'two')), false);
  await call({ action: 'fetch' });

  git(project, 'checkout', '--quiet', '-b', 'feature/x');
  const mine = commit(project, 'mine');
  assert.deepEqual(await call({ action: 'push', branch: 'feature/x' }), { pushed: true, repo: 'a/b', branch: 'feature/x', commit: mine, up_to_date: false });
  assert.equal(git(remote, 'rev-parse', 'feature/x'), mine);
  assert.equal((await call({ action: 'push', branch: 'feature/x' })).up_to_date, true);
  git(project, 'commit', '--quiet', '--amend', '-m', 'rewritten');
  await assert.rejects(call({ action: 'push', branch: 'feature/x' }), /rejected|non-fast-forward/);
  await call({ action: 'push', branch: 'feature/x', force: true });
  await assert.rejects(call({ action: 'push', branch: 'missing' }), /No local branch missing/);
  assert.equal(existsSync(marker), false);

  writeFileSync(join(project, '.git/objects/info/alternates'), `${join(author, '.git/objects')}\n`);
  await assert.rejects(call({ action: 'push', branch: 'feature/x' }), /borrow objects/);
  assert.deepEqual(readdirSync(workspace), ['project']);
});
