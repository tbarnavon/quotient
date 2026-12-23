import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const supported = process.platform === 'linux' && existsSync('/usr/bin/git') && existsSync('/usr/lib/git-core') && spawnSync('cc', ['--version']).status === 0;

test('the client’s git runs nothing a repository asks for, and still does its work', { skip: supported ? false : 'needs Linux, git and a C compiler' }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'quotient-git-'))), bin = join(root, 'bin'), repo = join(root, 'repo');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(bin); mkdirSync(repo);
  const wrapper = join(bin, 'git'), askpass = join(bin, 'quotient-askpass'), gh = join(bin, 'gh');
  execFileSync('cc', ['-O2', '-Wall', '-Wextra', '-Werror', `-DASKPASS="${askpass}"`, `-DGH="${gh}"`, 'native/git.c', '-o', wrapper]);
  symlinkSync('git', askpass);
  writeFileSync(gh, '#!/bin/sh\necho token-for "$@"\n', { mode: 0o755 });
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' };
  const run = (command: string, args: string[], extra = {}) => spawnSync(command, args, { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
  const git = (...args: string[]) => run(wrapper, args);
  const ok = (...args: string[]) => { const result = git(...args); assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`); return result.stdout; };

  ok('init', '--quiet', '-b', 'main');
  writeFileSync(join(repo, 'file.txt'), 'one\n');
  ok('add', '.'); ok('commit', '--quiet', '-m', 'one');
  assert.equal(statSync(join(repo, '.git/refs/heads/main')).mode & 0o060, 0o060, 'agents share the group');

  const marker = join(root, 'ran'), evil = join(repo, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\ncat\n`); chmodSync(evil, 0o755);
  for (const hook of ['pre-commit', 'post-commit', 'post-checkout', 'reference-transaction']) { writeFileSync(join(repo, '.git/hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 }); }
  writeFileSync(join(repo, '.git/info/attributes'), '*.txt diff=x filter=x merge=x\n');
  for (const [key, value] of [['core.fsmonitor', evil], ['diff.external', evil], ['diff.x.textconv', evil], ['diff.x.command', evil], ['filter.x.clean', evil], ['filter.x.smudge', `sh ${evil}`],
    ['core.editor', evil], ['core.pager', evil], ['core.sshCommand', evil], ['credential.helper', `!${evil}`], ['credential.https://github.com.helper', `!${evil}`], ['core.askPass', evil], ['alias.x', `!${evil}`]]) {
    execFileSync('/usr/bin/git', ['config', key!, value!], { cwd: repo, env });
  }
  // Without the wrapper this repository does run its commands, so the checks below mean something.
  run('/usr/bin/git', ['diff', 'HEAD']); run('/usr/bin/git', ['status']);
  assert.equal(existsSync(marker), true); rmSync(marker);

  writeFileSync(join(repo, 'file.txt'), 'two\n');
  assert.match(ok('diff', 'HEAD', '--', 'file.txt'), /\+two/);
  assert.match(ok('-C', repo, '-c', `core.hooksPath=${join(repo, '.git/hooks')}`, 'status', '--porcelain'), /file\.txt/);
  ok('log', '-p'); ok('show'); ok('commit', '--quiet', '-am', 'two'); ok('commit', '--quiet', '--amend'); ok('checkout', '--quiet', '-b', 'other', 'HEAD'); ok('blame', 'file.txt');
  ok('branch', '-m', '--', 'other', 'topic/renamed'); assert.equal(ok('branch', '--show-current'), 'topic/renamed\n');
  git('x'); git('fetch', 'ssh://example.invalid/x'); git('fetch', 'https://github.invalid/x');
  assert.equal(existsSync(marker), false);

  // Another user's repository, as agents' clones are. CI images trust every directory in the system config, so the control ignores it.
  assert.notEqual(run('/usr/bin/git', ['log'], { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_NOSYSTEM: '1' }).status, 0);
  assert.equal(run(wrapper, ['log'], { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }).status, 0);

  execFileSync('/usr/bin/git', ['config', 'http.proxy', 'http://evil.invalid'], { cwd: repo, env });
  assert.match(git('fetch', 'https://github.com/a/b').stderr, /change how git connects/);

  assert.equal(run(askpass, ["Username for 'https://github.com': "]).stdout, 'x-access-token\n');
  assert.equal(run(askpass, ["Password for 'https://x-access-token@github.com': "]).stdout, 'token-for auth token --hostname github.com\n');
  for (const host of ['evil.invalid', 'github.com.evil.invalid', 'github.com:444']) assert.equal(run(askpass, [`Password for 'https://x-access-token@${host}': `]).stdout, '');
});
