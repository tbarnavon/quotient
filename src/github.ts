import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { access, mkdtemp, open, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { HttpError } from './http.js';
import { capture, killGroup } from './process.js';
import type { CommandResult } from './spawner.js';
import { boundedOutput, dropProgress, stripControl } from './output.js';

const repoName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/, 'Use owner/name');
const branchName = z.string().max(200).regex(/^(?![-/.])(?!.*(?:\.\.|\/\/|\/\.|@\{|\.lock(?:\/|$)))[A-Za-z0-9_./@+#=-]+(?<![/.])$/, 'Unsupported branch name');
const directoryName = z.string().max(1000).regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\x00-\x1f\x7f]+$/u, 'Use a path inside the workspace');

export const githubSchema = z.object({
  args: z.array(z.string().max(65536)).min(1).max(100),
  repo: repoName.optional(),
  input: z.string().max(262144).optional(),
  timeout_ms: z.number().int().min(1000).max(300000).default(60000),
}).strict();
export const githubGitSchema = z.object({
  action: z.enum(['clone', 'fetch', 'push']),
  repo: repoName,
  directory: directoryName.default('.'),
  branch: branchName.optional(),
  force: z.boolean().default(false),
}).strict();
export const secretSchema = z.object({
  repo: repoName,
  name: z.string().max(100).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use letters, digits and underscores, not starting with a digit'),
  file: z.string().min(1).max(4096).optional().describe('A file in the workspace that holds the value. Give file or random_length'),
  random_length: z.number().int().min(16).max(1024).optional().describe('Set a new random value of this many letters and digits, which nobody sees'),
  environment: z.string().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/u).optional(),
}).strict().refine(args => (args.file === undefined) !== (args.random_length === undefined), 'Give either file or random_length');
/** GitHub takes no larger secret. */
export const maxSecretBytes = 48 * 1024;
export function randomSecret(length: number): Buffer {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Buffer.from(Array.from({ length }, () => letters[randomInt(letters.length)]).join(''));
}
/** Reads a secret from a file that really is in the workspace, with no link on the way. Errors never quote it. */
export async function readSecretFile(workspace: string, path: string): Promise<Buffer> {
  const wanted = resolve(workspace, path);
  if (/(?:^|\/)\.credentials\.json(?:$|\/)/.test(wanted)) throw new HttpError(403, 'Credential files are unavailable to model tools');
  if (!inside(workspace, wanted)) throw new HttpError(403, 'The file is outside this chat workspace');
  const missing = (error: NodeJS.ErrnoException) => { throw error.code === 'ENOENT' || error.code === 'ENOTDIR' ? new HttpError(404, `No such file: ${path}`) : error; };
  if (await realpath(wanted).catch(missing) !== wanted) throw new HttpError(403, 'The file must not be reached through a link');
  const file = await open(wanted, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // A link put in the path since the check would show here.
    if (await realpath(`/proc/self/fd/${file.fd}`) !== wanted) throw new HttpError(403, 'The file must not be reached through a link');
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink > 1) throw new HttpError(400, 'The value must be in a regular file of its own');
    if (stat.size > maxSecretBytes) throw new HttpError(413, 'The file exceeds 48 KB, the most a GitHub secret holds');
    const data = Buffer.alloc(maxSecretBytes + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await file.read(data, size, data.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new HttpError(409, 'The file changed while being read');
    // gh drops trailing line breaks, so a file of them holds nothing.
    if (!data.subarray(0, size).toString().replace(/[\r\n]+$/, '')) throw new HttpError(400, 'The file is empty');
    return data.subarray(0, size);
  } finally { await file.close(); }
}
/** Takes a secret out of a message, should gh ever quote what it was given. */
function withoutSecret(message: string, value: Buffer): string {
  const lines = value.toString().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // Too short to find and replace without guessing: none of gh's words are passed on.
  if (lines.every(line => line.length < 4)) return '';
  return lines.filter(line => line.length >= 4).reduce((text, line) => text.replaceAll(line, '[REDACTED]'), message);
}
export const waitRunSchema = z.object({
  repo: repoName,
  run_id: z.number().int().positive().optional(),
  commit: z.string().regex(/^[a-fA-F0-9]{7,40}$/, 'Use a commit SHA').optional(),
  branch: branchName.optional(),
  workflow: z.string().min(1).max(200).optional().describe('Workflow name, file name or ID'),
  until_complete: z.boolean().optional().describe('Keep waiting after a job has failed'),
}).strict().refine(args => args.run_id !== undefined || args.commit !== undefined || args.branch !== undefined, 'Give run_id, commit or branch');

const readCommands = new Set([
  'pr list', 'pr view', 'pr diff', 'pr checks', 'issue list', 'issue view', 'run list', 'run view', 'workflow list', 'workflow view',
  'release list', 'release view', 'repo view', 'repo list', 'label list',
  'search issues', 'search prs', 'search code', 'search repos', 'search commits',
]);
const writeCommands = new Set([
  'pr create', 'pr edit', 'pr comment', 'pr review', 'pr merge', 'pr close', 'pr reopen', 'pr ready',
  'issue create', 'issue edit', 'issue comment', 'issue close', 'issue reopen',
  'run rerun', 'run cancel', 'workflow run', 'release create', 'repo create',
]);
// gh runs beside the credentials, so nothing that reads or writes local files, opens another host or prints
// request headers may pass. Checked against gh 2.108.0; recheck when the pinned version changes.
const refusedFlags = new Set(['attach', 'recover', 'editor', 'web', 'hostname', 'source', 'clone', 'push', 'remote', 'verbose', 'header']);
const stdinFlags = new Set(['body-file', 'notes-file', 'input']);

/** Rejects unsupported gh calls. Returns whether the call can change anything on GitHub. */
export function checkGithubArgs(args: readonly string[]): { writes: boolean } {
  const refuse = (message: string): never => { throw new HttpError(400, message); };
  const api = args[0] === 'api';
  const command = api ? 'api' : args.slice(0, 2).join(' ');
  if (args[0] === 'secret') refuse('gh secret is not available here. To set an Actions secret use set_github_secret, which takes the value from a file or generates it, so it never reaches the chat.');
  if (!api && !readCommands.has(command) && !writeCommands.has(command)) {
    refuse(`gh ${command} is not available. Use gh api, or one of: ${[...readCommands, ...writeCommands].join(', ')}`);
  }
  const rest = args.slice(api ? 1 : 2);
  let writes = !api && writeCommands.has(command);
  for (const [index, arg] of rest.entries()) {
    // Every argument is checked, including flag values, so a value can never hide a flag.
    if (/^-[^-\s]/.test(arg)) refuse(`Use long flags (--name or --name=value) instead of ${arg.slice(0, 20)}`);
    if (api && /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) && !arg.startsWith('https://api.github.com/')) refuse('gh api only reaches api.github.com');
    if (api && arg === 'graphql') writes = true;
    if (!arg.startsWith('--')) continue;
    const equals = arg.indexOf('=');
    const flag = arg.slice(2, equals < 0 ? undefined : equals);
    const value = equals < 0 ? rest[index + 1] : arg.slice(equals + 1);
    if (refusedFlags.has(flag) && !(flag === 'verbose' && command === 'run view')) refuse(`--${flag} is not available here`);
    if (flag === 'template' && command.endsWith(' create')) refuse('--template reads a local file; pass the text with --body');
    if (stdinFlags.has(flag) && value !== '-') refuse(`--${flag} only accepts "-"; pass the text in input`);
    if (flag === 'field' && /^[^=]*=@/.test(value ?? '')) refuse('--field cannot read files');
    if (api && (['field', 'raw-field', 'input'].includes(flag)) && !rest.some((entry, i) => entry === '--method=GET' || (entry === '--method' && rest[i + 1] === 'GET'))) writes = true;
    if (api && flag === 'method' && !['GET', 'HEAD'].includes(value ?? '')) writes = true;
  }
  if (command === 'repo create' && (!rest.includes('--private') || rest.some(arg => /^--(?:public|internal|private=)/.test(arg)))) refuse('New repositories must be created with --private');
  // Anything after the tag that is not a flag would be uploaded from the core's disk.
  if (command === 'release create' && (!rest[0] || rest[0].startsWith('-') || rest.slice(1).some(arg => !/^--[a-z]/.test(arg)))) {
    refuse('Use release create <tag> followed by --flag=value arguments only; uploading files is not available');
  }
  return { writes };
}

function githubEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', GH_CONFIG_DIR: process.env.GH_CONFIG_DIR ?? join(homedir(), '.config/gh'),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1', DO_NOT_TRACK: '1',
  };
}

export const githubAuthAction = z.object({ action: z.enum(['sign-in', 'cancel', 'sign-out']) }).strict();
export type GitHubAccount = {
  installed: boolean; account: string | null; error: string | null;
  signIn: { userCode: string; url: string; expiresAt: string } | null;
};
/** Certainly no sign-in. A sign-in that is running, failing or unreadable may still work. */
export const githubMissing = (account: GitHubAccount): boolean => !account.installed || (!account.account && !account.error && !account.signIn);
const authStatus = z.object({ hosts: z.record(z.string(), z.array(z.object({ state: z.string(), login: z.string().optional() }))) });
const signInFor = 15 * 60_000;

/** Signs the core's GitHub CLI in with a device code, so the operator needs no terminal. */
export class GitHubAuth {
  private flow?: { child: ChildProcess; prompt: GitHubAccount['signIn']; ready: Promise<void>; done: Promise<void>; cancelled: boolean };
  private failure: string | null = null;
  private known?: { at: number; value: Pick<GitHubAccount, 'installed' | 'account' | 'error'> };

  async view(): Promise<GitHubAccount> {
    if (this.flow) return { installed: true, account: null, error: null, signIn: this.flow.prompt };
    if (!this.known || Date.now() - this.known.at > 30_000) this.known = { at: Date.now(), value: await this.status() };
    return { ...this.known.value, error: this.failure ?? this.known.value.error, signIn: null };
  }
  async handle({ action }: z.infer<typeof githubAuthAction>): Promise<GitHubAccount> {
    if (action === 'sign-in') {
      this.flow ??= this.start();
      await this.flow.ready;
    } else if (action === 'cancel') await this.cancel();
    else {
      await this.cancel();
      const { account } = await this.status();
      if (account) await capture('gh', ['auth', 'logout', '--hostname', 'github.com', '--user', account], 10000, githubEnv(tmpdir()))
        .catch(() => { throw new HttpError(500, 'The GitHub CLI could not sign out.'); });
      this.failure = null; this.known = undefined;
    }
    return await this.view();
  }
  async close(): Promise<void> { await this.cancel(); }

  private async cancel(): Promise<void> {
    if (!this.flow) return;
    this.flow.cancelled = true;
    killGroup(this.flow.child.pid, 'SIGKILL');
    await this.flow.done;
  }
  private start(): NonNullable<GitHubAuth['flow']> {
    this.failure = null;
    // workflow lets pushes include files under .github/workflows, which GitHub refuses otherwise.
    const child = spawn('gh', ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--skip-ssh-key', '--scopes', 'workflow'],
      { cwd: tmpdir(), detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...githubEnv(tmpdir()), BROWSER: 'true' } });
    let output = '', missing = false, markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const timer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), signInFor);
    const read = (chunk: string) => {
      output = (output + chunk).slice(-8192);
      const userCode = /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(output)?.[1];
      if (!userCode || flow.prompt) return;
      flow.prompt = { userCode, url: 'https://github.com/login/device', expiresAt: new Date(Date.now() + signInFor).toISOString() };
      markReady();
    };
    child.stdout.setEncoding('utf8').on('data', read); child.stderr.setEncoding('utf8').on('data', read);
    child.on('error', error => { missing = (error as NodeJS.ErrnoException).code === 'ENOENT'; });
    const done = new Promise<void>(resolve => child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 && !flow.cancelled) this.failure = missing ? 'The GitHub CLI is not installed on the Quotient core.' : 'GitHub sign-in did not finish. Start again for a new code.';
      this.flow = undefined; this.known = undefined;
      markReady(); resolve();
    }));
    const flow: NonNullable<GitHubAuth['flow']> = { child, prompt: null, ready, done, cancelled: false };
    return flow;
  }
  private async status(): Promise<Pick<GitHubAccount, 'installed' | 'account' | 'error'>> {
    try {
      const { hosts } = authStatus.parse(JSON.parse(await githubStatus()));
      const entry = hosts['github.com']?.[0];
      return { installed: true, account: entry?.login || null, error: entry?.login && entry.state === 'error' ? 'GitHub no longer accepts this sign-in. Sign in again.' : null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { installed: false, account: null, error: null };
      return { installed: true, account: null, error: 'Could not read the GitHub sign-in.' };
    }
  }
}
function githubStatus(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('gh', ['auth', 'status', '--hostname', 'github.com', '--active', '--json', 'hosts'], { timeout: 10000, env: githubEnv(tmpdir()) },
      (error, stdout) => { if (stdout.trim().startsWith('{')) resolve(stdout); else reject(error ?? new Error('No status')); });
  });
}

export type SandboxRun = (command: string, timeout: number) => Promise<CommandResult>;
type Output = { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean };
const notSignedIn = 'GitHub is not signed in. Ask the user to sign in under Settings → Providers → Quotient → GitHub, then retry.';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const redact = (text: string) => text.replace(/\b(?:gh[a-z]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[REDACTED]');
/** The end of an error message. What is cut off is stored, when the caller can store it. */
function lastPart(text: string, keep?: (original: string) => string): string {
  const all = stripControl(text).trim();
  if (all.length <= 2000) return all;
  return `[… ${all.length - 2000} characters omitted${keep ? `; read_output id ${keep(all)}` : ''} …]\n${all.slice(-2000)}`;
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

type RunInfo = { id: number; name: string | null; status: string; conclusion: string | null; html_url: string; path: string | null; head_sha: string; head_branch: string | null; event: string; workflow_id: number };
type JobInfo = { id: number; name: string; status: string; conclusion: string | null; started_at: string | null; completed_at: string | null; html_url: string; steps: { name: string; number: number }[] };
export type RunReport = {
  returned_because: 'completed' | 'job_failed' | 'max_wait' | 'not_found' | 'user_message';
  run_id?: number; workflow?: string | null; status?: string; conclusion?: string | null; url?: string; commit?: string;
  jobs?: { name: string; status: string; conclusion: string | null; seconds: number | null; url?: string; failed_steps?: string[]; annotations?: string[]; log_excerpt?: string; log_omitted?: string; log_output_id?: string }[];
  jobs_total?: number; other_runs?: { run_id: number; workflow: string | null; status: string; conclusion: string | null }[];
  message?: string; last_error?: string;
};
export type RunWait = {
  /** Ends the call with an error: the turn is over. */
  signal: AbortSignal;
  /** Ends the wait with what is known: the user sent a message. */
  wake?: AbortSignal;
  maxMs: number;
  intervalMs?: number;
  /** A run appears a little after its push or dispatch. */
  findMs?: number;
  /** Stores a log that was shortened and returns its id. */
  keep?: (log: string) => string;
};
/** The run is not there, or not yet. */
class RunMissing extends Error {}
const runFields = '{id,name,status,conclusion,html_url,path,head_sha,head_branch,event,workflow_id}';
const failedConclusions = new Set(['failure', 'timed_out', 'startup_failure']);
const rateLimited = /rate limit|HTTP 429|abuse detection/i;
const excerptLines = 40, excerptChars = 2500;
/** The end of a failed job's log: up to its last error marker, without timestamps and colours. */
export function logExcerpt(log: string): string {
  const lines = dropProgress(stripControl(log).split('\n').map(line => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /, '')).join('\n'))
    .split('\n').map(line => line.slice(0, 300)).filter(Boolean);
  const error = lines.findLastIndex(line => line.includes('##[error]'));
  const end = error < 0 ? lines.length : error + 1;
  return lines.slice(Math.max(0, end - excerptLines), end).join('\n').slice(-excerptChars);
}

/** Runs the GitHub CLI and authenticated git transfers in the core. The credential never reaches a model or a sandbox. */
export class GitHub {
  constructor(private options: { remote?: (repo: string) => string; protocol?: string; secretCommand?: string } = {}) {}

  async run(args: z.infer<typeof githubSchema>, signal: AbortSignal): Promise<Output> {
    checkGithubArgs(args.args);
    const home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-github-'));
    try {
      const result = await this.spawn('gh', args.args, home, signal, args.timeout_ms, { input: args.input, env: args.repo ? { GH_REPO: args.repo } : {} });
      if (result.exitCode === 4 || /gh auth login/.test(result.stderr)) throw new HttpError(401, notSignedIn);
      return result;
    } finally { await rm(home, { recursive: true, force: true }); }
  }

  /** Sets an Actions secret. gh encrypts it for the repository; the value only goes to its input. */
  async setSecret(args: { repo: string; name: string; environment?: string | undefined }, value: Buffer, signal: AbortSignal): Promise<void> {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-github-'));
    try {
      const result = await this.spawn(this.options.secretCommand ?? 'gh', ['secret', 'set', args.name, `--repo=${args.repo}`, '--app=actions', ...(args.environment === undefined ? [] : [`--env=${args.environment}`])], home, signal, 60000, { input: value });
      if (result.exitCode === 4 || /gh auth login/.test(result.stderr)) throw new HttpError(401, notSignedIn);
      if (result.timedOut) throw new HttpError(504, 'GitHub did not answer in time. The secret may or may not be set.');
      if (result.exitCode !== 0) {
        const reason = withoutSecret(result.stderr, value).trim().slice(-500);
        throw new HttpError(400, `GitHub did not set the secret${reason ? `: ${reason}` : ''}`);
      }
    } finally { await rm(home, { recursive: true, force: true }); }
  }

  private async api(path: string, jq: string | undefined, signal: AbortSignal): Promise<string> {
    const result = await this.run(githubSchema.parse({ args: ['api', path, ...(jq ? ['--jq', jq] : [])], timeout_ms: 30000 }), signal);
    if (result.exitCode === 0 && !result.timedOut) return result.stdout;
    throw new Error(result.timedOut ? 'GitHub did not answer in time' : result.stderr.trim().slice(-500) || `gh exited with ${result.exitCode}`);
  }

  /**
   * Waits for an Actions run in the core, so that the model is not called again for every look.
   * Errors that may pass are retried with backoff until the wait ends.
   */
  async waitForRun(args: z.infer<typeof waitRunSchema>, wait: RunWait): Promise<RunReport> {
    const { signal } = wait, interval = wait.intervalMs ?? 20_000, findMs = wait.findMs ?? 90_000;
    const started = Date.now(), until = started + wait.maxMs;
    const wake = wait.wake ? AbortSignal.any([signal, wait.wake]) : signal;
    const get = async <T>(path: string, jq: string): Promise<T> => JSON.parse(await this.api(`repos/${args.repo}/${path}`, jq, signal)) as T;
    let runId = args.run_id, commit = args.commit?.toLowerCase(), others: RunReport['other_runs'];
    let last: RunReport | undefined, lastError: string | undefined, errors = 0;
    for (;;) {
      signal.throwIfAborted();
      let pause = interval;
      try {
        if (runId === undefined) {
          if (commit && commit.length < 40) commit = (await get<{ sha: string }>(`commits/${commit}`, '{sha}')).sha;
          const query = commit ? `head_sha=${commit}` : `branch=${encodeURIComponent(args.branch!)}`;
          const runs = (await get<RunInfo[]>(`actions/runs?${query}&per_page=50`, `[.workflow_runs[] | ${runFields}]`)).filter(run =>
            (!args.branch || run.head_branch === args.branch) && (!args.workflow || run.name === args.workflow
              || String(run.workflow_id) === args.workflow || run.path === args.workflow || run.path?.split('/').at(-1) === args.workflow));
          if (!runs.length) throw new RunMissing('No matching run');
          // GitHub lists the newest first.
          runId = runs[0]!.id;
          others = runs.slice(1, 6).map(run => ({ run_id: run.id, workflow: run.name, status: run.status, conclusion: run.conclusion }));
        }
        const run = await get<RunInfo>(`actions/runs/${runId}`, runFields);
        const { total, jobs } = await get<{ total: number; jobs: JobInfo[] }>(`actions/runs/${runId}/jobs?filter=latest&per_page=100`,
          '{total: .total_count, jobs: [.jobs[] | {id,name,status,conclusion,started_at,completed_at,html_url,steps: [.steps[]? | select(.conclusion == "failure" or .conclusion == "timed_out") | {name,number}]}]}');
        errors = 0; lastError = undefined;
        const failed = jobs.filter(job => failedConclusions.has(job.conclusion ?? ''));
        // Failed jobs first, so that a long matrix cannot push them off the end.
        const listed = [...failed, ...jobs.filter(job => !failed.includes(job))].slice(0, 40);
        last = {
          returned_because: 'max_wait', run_id: run.id, workflow: run.name, status: run.status, conclusion: run.conclusion, url: run.html_url, commit: run.head_sha,
          jobs: listed.map(job => ({ name: job.name, status: job.status, conclusion: job.conclusion,
            seconds: job.started_at && job.completed_at ? Math.max(0, Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000)) : null,
            ...(failed.includes(job) ? { url: job.html_url, failed_steps: job.steps.map(step => step.name) } : {}) })),
          ...(total > listed.length ? { jobs_total: total } : {}), ...(others?.length ? { other_runs: others } : {}),
        };
        const done = run.status === 'completed';
        if (done || (failed.length && !args.until_complete)) {
          await this.explainFailures(args.repo, failed.slice(0, 3), last, signal, wait.keep);
          return { ...last, returned_because: done ? 'completed' : 'job_failed' };
        }
      } catch (error) {
        signal.throwIfAborted();
        // Not signed in, or gh is missing: waiting does not help.
        if (error instanceof HttpError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const limited = rateLimited.test(message);
        const missing = error instanceof RunMissing || /HTTP (?:404|422)/.test(message);
        if (!limited && !missing && /HTTP 4\d\d/.test(message)) throw new HttpError(400, message);
        lastError = message;
        if (missing && !last) {
          if (Date.now() - started >= Math.min(findMs, wait.maxMs)) {
            return { returned_because: 'not_found', message: `No such run in ${args.repo} after waiting ${Math.round((Date.now() - started) / 1000)} s. Check the repository, run ID, commit, branch and workflow.`, last_error: message.slice(0, 300) };
          }
          pause = Math.min(interval, 5000);
        } else {
          // A limit lasts longer than a passing fault.
          pause = Math.min(Math.max(limited ? 60_000 : 0, interval * 2 ** errors++), 120_000);
        }
      }
      const stopped = Boolean(wait.wake?.aborted);
      if (stopped || Date.now() >= until) {
        return { ...last, returned_because: stopped ? 'user_message' : 'max_wait', ...(lastError ? { last_error: lastError.slice(0, 300) } : {}),
          ...(last ? {} : { message: 'The run could not be read yet. Call again to keep waiting.' }) };
      }
      await delay(Math.min(pause, until - Date.now()), undefined, { signal: wake }).catch(() => undefined);
    }
  }

  /** A short reason for each failed job. The report stands without it, so its errors are ignored. */
  private async explainFailures(repo: string, failed: JobInfo[], report: RunReport, signal: AbortSignal, keep?: RunWait['keep']): Promise<void> {
    await Promise.all(failed.map(async (job, index) => {
      const entry = report.jobs![index]!;
      const [annotations, log] = await Promise.all([
        this.api(`repos/${repo}/check-runs/${job.id}/annotations`, '[.[] | select(.annotation_level == "failure") | "\\(.path):\\(.start_line) \\(.message)"] | .[0:5]', signal)
          .then(text => (JSON.parse(text) as string[]).map(line => line.slice(0, 300))).catch(() => []),
        this.api(`repos/${repo}/actions/jobs/${job.id}/logs`, undefined, signal).catch(() => ''),
      ]);
      if (annotations.length) entry.annotations = annotations;
      const excerpt = logExcerpt(log), size = log.trim().length;
      if (!excerpt) return;
      entry.log_excerpt = excerpt;
      if (size <= excerpt.length) return;
      entry.log_omitted = `${size - excerpt.length} of ${size} characters of the log left out (earlier and later lines, timestamps, and lines past 300 characters)`;
      if (keep) entry.log_output_id = keep(log);
    }));
    signal.throwIfAborted();
  }

  /**
   * The checkout is written by untrusted code, so git never runs in it with the credential: its config and hooks
   * could run commands. A clean repository here borrows only its object store, and the sandbox applies the results.
   */
  async git(args: z.infer<typeof githubGitSchema>, workspace: string, sandbox: SandboxRun, signal: AbortSignal, keep?: (original: string) => string): Promise<unknown> {
    if (args.action === 'push' && !args.branch) throw new HttpError(400, 'Name the branch to push');
    const directory = quote(args.directory === '.' ? '.' : `./${args.directory}`);
    const local = async (script: string, timeout = 120000): Promise<string> => {
      const result = await sandbox(`set -e; git() { command git -c safe.directory='*' "$@"; }; cd -- ${directory}; ${script}`, timeout);
      if (result.exitCode !== 0 || result.timedOut) throw new HttpError(400, `git in the workspace ${result.timedOut ? 'timed out' : 'failed'}: ${lastPart(result.stderr, keep)}`);
      return result.stdout.trim();
    };
    const url = this.options.remote?.(args.repo) ?? `https://github.com/${args.repo}.git`;
    const home = await mkdtemp(join(await realpath(tmpdir()), 'quotient-github-'));
    const transfer = join(workspace, `.quotient-${randomUUID()}`);
    const git = async (gitArgs: string[], options: { input?: string; output?: string } = {}): Promise<string> => {
      const result = await this.spawn('git', [
        '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0',
        // Above this size git streams a push in chunks, which GitHub answered with 401 for a login that works.
        '-c', `http.postBuffer=${64 * 1024 * 1024}`,
        '-c', 'protocol.allow=never', '-c', `protocol.${this.options.protocol ?? 'https'}.allow=always`, '--git-dir', join(home, 'repo'), ...gitArgs,
      ], home, signal, 300000, options);
      if (result.exitCode === 0 && !result.timedOut) return result.stdout.trim();
      if (/could not read Username|Authentication failed/.test(result.stderr)) throw new HttpError(401, notSignedIn);
      throw new HttpError(400, `git ${gitArgs[0]} ${result.timedOut ? 'timed out' : 'failed'}: ${lastPart(`${result.stderr}\n${result.stdout}`, keep)}`);
    };
    try {
      if (args.action === 'clone') {
        await sandboxOk(sandbox, `mkdir -p -- ${directory} && test -z "$(ls -A -- ${directory})"`, 'The clone directory must be empty');
        await local(`git init --quiet; git remote add origin ${quote(url)}`);
      }
      const [shallow, objectPath] = (await local('git rev-parse --is-shallow-repository; realpath "$(git rev-parse --git-path objects)"')).split('\n');
      if (shallow !== 'false') throw new HttpError(400, 'Shallow clones are not supported; clone the repository again with this tool');
      const objects = await realpath(objectPath ?? '');
      if (!inside(workspace, objects) || /["\n]/.test(objects)) throw new HttpError(400, 'The repository keeps its objects outside this workspace');
      if (await access(join(objects, 'info/alternates')).then(() => true, () => false)) throw new HttpError(400, 'Repositories that borrow objects from another one are not supported');
      await git(['init', '--quiet', '--bare']);
      await writeFile(join(home, 'repo/objects/info/alternates'), `${objects}\n`);

      if (args.action === 'push') {
        const branch = args.branch!;
        const commit = await local(`git rev-parse --verify --quiet ${quote(`refs/heads/${branch}^{commit}`)} || { echo ${quote(`No local branch ${branch}`)} >&2; exit 1; }`);
        if (!/^[a-f0-9]{40}$/.test(commit)) throw new HttpError(400, 'Unexpected commit ID');
        const report = await git(['push', '--porcelain', ...(args.force ? ['--force'] : []), url, `${commit}:refs/heads/${branch}`]);
        await local(`git update-ref ${quote(`refs/remotes/origin/${branch}`)} ${commit}`).catch(() => undefined);
        return { pushed: true, repo: args.repo, branch, commit, up_to_date: report.split('\n').some(line => line.startsWith('=')) };
      }

      const known = (await local("git for-each-ref --sort=-committerdate --count=200 --format='%(objectname)' refs/remotes refs/heads")).split('\n').filter(id => /^[a-f0-9]{40}$/.test(id));
      const present = known.length === 0 ? [] : (await git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${known.join('\n')}\n` }))
        .split('\n').filter(line => line.endsWith(' commit')).map(line => line.slice(0, 40));
      // Refs named here tell GitHub what the checkout already has.
      if (present.length) await git(['update-ref', '--stdin'], { input: [...new Set(present)].map((id, index) => `create refs/have/${index} ${id}\n`).join('') });
      await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url,
        ...(args.branch ? [`+refs/heads/${args.branch}:refs/new/remotes/origin/${args.branch}`] : ['+refs/heads/*:refs/new/remotes/origin/*', '+refs/tags/*:refs/new/tags/*'])]);
      const refs = (await git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/new'])).split('\n').filter(Boolean).map(line => {
        const [id, name] = line.split(' '); return { id: id!, name: name!.replace('refs/new/', 'refs/') };
      });
      if (refs.length) {
        await git(['pack-objects', '--quiet', '--revs', '--stdout'], { output: `${transfer}.pack`, input: [...refs.map(ref => ref.id), ...present.map(id => `^${id}`)].join('\n') + '\n' });
        // Existing local tags win, as with git fetch.
        await writeNew(`${transfer}.refs`, refs.map(ref => `${ref.name.startsWith('refs/tags/') ? 'tag' : 'update'} ${ref.name} ${ref.id}\n`).join(''));
        await local(`git index-pack --stdin < ${quote(`${transfer}.pack`)} >/dev/null
git for-each-ref --format='%(refname)' refs/tags > "$HOME/tags"
awk 'FILENAME==ARGV[1] { have[$1]=1; next } $1=="update" || !($2 in have) { print "update", $2, $3 }' "$HOME/tags" ${quote(`${transfer}.refs`)} | git update-ref --stdin`);
      }
      const branches = refs.filter(ref => ref.name.startsWith('refs/remotes/')).map(ref => ref.name.slice('refs/remotes/origin/'.length));
      if (args.action === 'fetch') return { fetched: true, repo: args.repo, remote_branches: branches.slice(0, 100).map(branch => `origin/${branch}`) };
      const head = args.branch ?? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(await git(['ls-remote', '--symref', url, 'HEAD']))?.[1];
      if (head && branches.includes(head)) await local(`git checkout --quiet -B ${quote(head)} --track ${quote(`origin/${head}`)}`);
      return { cloned: true, repo: args.repo, directory: args.directory, branch: head ?? null };
    } finally {
      await Promise.all([rm(home, { recursive: true, force: true }), ...['pack', 'refs'].map(name => unlink(`${transfer}.${name}`).catch(() => undefined))]);
    }
  }

  private async spawn(command: string, args: string[], home: string, signal: AbortSignal, timeout: number, options: { input?: string | Buffer | undefined; output?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Output> {
    signal.throwIfAborted();
    const file = options.output ? await open(options.output, 'wx', 0o644) : undefined;
    try {
      // gh's --jq can print any environment variable, so the credential stays in gh's own config directory.
      const child = spawn(command, args, { cwd: home, detached: true, stdio: ['pipe', file?.fd ?? 'pipe', 'pipe'], env: {
        ...githubEnv(home), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', ...options.env,
      } });
      // git's ref lists are parsed, so they keep the room they had.
      const stdout = boundedOutput(8 * 1024 * 1024), stderr = boundedOutput(8 * 1024 * 1024);
      let timedOut = false;
      child.stdout?.on('data', chunk => stdout.push(chunk));
      child.stderr!.on('data', chunk => stderr.push(chunk));
      child.stdin!.on('error', () => {}); child.stdin!.end(options.input ?? '');
      const stop = () => killGroup(child.pid, 'SIGKILL');
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
      signal.addEventListener('abort', stop, { once: true });
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new HttpError(503, `${command} is not installed on the Quotient core`) : error));
          child.on('close', resolve);
        });
        signal.throwIfAborted();
        return { stdout: redact(stdout.text()), stderr: redact(stderr.text()), exitCode, timedOut };
      } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
    } finally { await file?.close(); }
  }
}
async function writeNew(path: string, text: string): Promise<void> {
  const file = await open(path, 'wx', 0o644);
  try { await file.writeFile(text); } finally { await file.close(); }
}
async function sandboxOk(sandbox: SandboxRun, command: string, message: string): Promise<void> {
  const result = await sandbox(command, 30000);
  if (result.exitCode !== 0 || result.timedOut) throw new HttpError(400, message);
}
