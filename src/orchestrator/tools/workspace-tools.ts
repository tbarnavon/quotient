import { basename } from 'node:path';
import { parseSurface, surfaceFence, updateSurface, updateTarget } from '../../../t3/packages/shared/src/a2ui.js';
import { checkGithubArgs, githubGitSchema, githubSchema, waitRunSchema, type RunReport, readSecretFile, randomSecret, type secretSchema } from '../../github.js';
import { z } from 'zod';
import { HttpError } from '../../http.js';
import type { SandboxRequest } from '../../sandbox-approvals.js';
import { projectKey } from '../../settings.js';
import { accessDomains, patternCovered } from '../../network-rules.js';
import { Artifacts } from '../../artifacts.js';
import { type Sandbox } from '../../spawner.js';
import { workspaceOf, yieldToSteer, type Context } from '../types.js';
import { toolSchemas } from '../tool-schemas.js';
import { plainResult, readPage, shapeOutput } from '../../output.js';
import { commandFilter, githubFilter } from '../../output-filters.js';
import { tokenFeature } from '../../token-features.js';
import { rawSizes, type ToolHandler, type ToolDeps } from './handler.js';

/** Workers hand a repeated failure back after three; the orchestrator has nobody to hand it to, so it is warned first. */
const orchestratorFailureLimit = 8;
const replacedNotice = 'The sandbox was replaced: /tmp and background processes are gone. The workspace and $HOME are kept, with everything installed there, so do not install it again ($HOME is empty only if it is below /tmp).';
/** Only for a model that was given the tool: the gateway cannot know, so its refusal does not name it. */
const blockedHint = ({ turn: t, withheld }: Context) => t.evaluation || t.research || (t.remote && !t.remote.approvals) || withheld?.includes('request_network')
  ? {} : { blocked_hint: 'Ask for access with request_network, then retry.' };
/** Originals belong to the chat, whichever of its agents ran the tool. */
const keeper = (deps: ToolDeps, ctx: Context) => (original: string): string => deps.store.keepOutput(ctx.turn.chat.id, original);
/** Command results that are sent as plain text, to be measured as such. */
const plainResults = new WeakSet<object>();
/** Remembers what the result would have been, so that the saving can be measured. */
function measured<T extends object>(result: T, raw: object, extra = 0): T {
  rawSizes.set(result, (plainResults.has(raw) ? plainResult(raw as Parameters<typeof plainResult>[0]) : JSON.stringify(raw)).length + extra);
  return result;
}
async function waitForRun(deps: ToolDeps, ctx: Context, args: z.output<typeof waitRunSchema>): Promise<RunReport> {
  const t = ctx.turn, steer = new AbortController();
  await deps.approvals.toolPermission(ctx, 'github', { command: 'gh run view', repo: args.repo }, false);
  // Only the orchestrator hears the user; a worker's wait goes on.
  const listens = ctx.role === 'orchestrator';
  if (listens) { t.onSteer = () => steer.abort(); if (t.steers.length) steer.abort(); }
  const alive = deps.workers.keepAlive(ctx);
  let report: RunReport, extra = 0;
  const keep = (log: string) => { extra += log.length; return keeper(deps, ctx)(log); };
  try {
    report = await deps.host.github.waitForRun(args, { signal: ctx.signal, wake: steer.signal, intervalMs: deps.host.runPollMs, findMs: deps.host.runFindMs, keep,
      maxMs: ctx.provider === 'claude' ? deps.host.claudeWaitMs : deps.host.workerWaitMs });
  } finally { alive(); if (listens) t.onSteer = undefined; }
  if (report.returned_because === 'user_message') yieldToSteer(ctx);
  if (ctx.worker) deps.workers.progress(t, ctx.worker, 'wait_github_run');
  return measured(report, report, extra);
}
async function askSandbox(deps: ToolDeps, ctx: Context, input: SandboxRequest, project: string): Promise<void> {
  const release = deps.workers.keepAlive(ctx);
  try { await deps.approvals.sandbox(ctx, input, project); }
  finally { release(); ctx.turn.silence?.refresh(); }
}
/** Asks every time, even with full access: installs are the one sandbox operation with network access. */
async function installPackages(deps: ToolDeps, ctx: Context, packages: string[], reason: string): Promise<unknown> {
  const t = ctx.turn, path = t.chat.workspace;
  if (!deps.sandbox.packages || !deps.sandbox.install) throw new HttpError(503, 'Package installation is unavailable');
  const state = await deps.sandbox.packages(path, ctx.signal);
  if (!packages.every(name => state.installed.includes(name))) {
    // Repeating the call while an approved install runs only waits for its result.
    const approved = state.pending?.length === packages.length && packages.every(name => state.pending!.includes(name));
    if (!approved) {
      await askSandbox(deps, ctx, { operation: 'install_packages', args: { packages, reason } }, path);
    }
    const alive = deps.workers.keepAlive(ctx);
    let result;
    try {
      result = await deps.sandbox.install(path, packages, ctx.signal);
      // Each call waits up to two minutes. Waiting on here saves a model call for every one of them.
      for (let more = 4; more && result.status === 'installing' && !t.steers.length; more--) {
        ctx.signal.throwIfAborted();
        result = await deps.sandbox.install(path, packages, ctx.signal);
      }
    } finally { alive(); }
    if (ctx.worker) deps.workers.progress(t, ctx.worker, 'install_packages');
    if (result.status === 'installing') return { ...result, next: 'Call install_packages again with the same packages to keep waiting. It will not ask for approval again.' };
    if (result.status === 'failed') return result;
  }
  for (const id of t.sandboxes) deps.runtimes.stale.add(id);
  return { status: 'installed', packages, note: 'Available from the next exec, which starts a new sandbox. The workspace and $HOME are kept, with everything installed there, so do not install it again. /tmp is empty (and $HOME too if it is below /tmp), and background processes are gone.' };
}
/** Asks every time, even with full access, unless all of it is already allowed. */
async function requestNetwork(deps: ToolDeps, ctx: Context, sources: string[], domains: string[], reason: string): Promise<unknown> {
  const t = ctx.turn;
  if (!sources.length && !domains.length) throw new HttpError(400, 'Name at least one source or domain');
  if (!await deps.runtimes.pushNetwork()) throw new HttpError(503, 'Network access is unavailable: no gateway is configured or reachable');
  const project = await projectKey(t.chat.workspace, deps.config), all = accessDomains({ sources, domains });
  const temporary = t.remote?.temporary;
  const granted = [...deps.runtimes.network.domains(project), ...(temporary?.domains ?? [])];
  if (!all.every(domain => patternCovered(domain, granted))) {
    await askSandbox(deps, ctx, { operation: 'request_network', args: { sources, domains, reason } }, project === 'scratch' ? 'All scratch chats' : project);
    if (temporary) temporary.domains = [...new Set([...temporary.domains, ...all])];
    else deps.runtimes.network.add(project, { sources, domains });
    if (!await deps.runtimes.pushNetwork()) return { status: 'saved', domains: all, note: 'Approved and saved, but the gateway did not answer. It applies once the gateway is reachable.' };
  }
  if (ctx.worker) deps.workers.progress(t, ctx.worker, 'request_network');
  return { status: 'allowed', domains: all, note: 'Download only (GET and HEAD over HTTPS). Applies to running sandboxes; retry the command.' };
}
/** Tools that act: commands, the sandbox, GitHub, images, files and the chat itself. */
export function workspaceTools(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    show_ui: async (ctx, args) => {
      const t = ctx.turn;
      let json: string, update = false;
      try {
        let message: unknown;
        try { message = JSON.parse(args.json); } catch { throw new Error('Send valid JSON'); }
        const target = updateTarget(message);
        if (target === undefined) parseSurface(args.json);
        else {
          const shown = deps.store.latestSurface(t.chat.id, target);
          if (!shown) throw new Error(`No surface ${target} is shown in this chat. Send createSurface first`);
          message = JSON.parse(updateSurface(shown, message)); update = true;
        }
        json = JSON.stringify(message);
      } catch (error) { throw new HttpError(400, (error as Error).message); }
      deps.log.emit(t, { type: 'text', role: 'orchestrator', text: `\n\n${surfaceFence(json, update)}\n\n` });
      return update ? { updated: true } : { displayed: true };
    },
    publish_artifact: async (ctx, args) => {
      const t = ctx.turn;
      const artifact = await new Artifacts(deps.store).publish(t.chat.id, args.path, ctx.uid, workspaceOf(t, ctx.worker));
      deps.log.emit(t, { type: 'artifact', artifact, ...(ctx.worker ? { workerId: ctx.worker.snapshot.id } : {}) });
      return { ...artifact, download: `/artifacts/${artifact.id}` };
    },
    wait_github_run: async (ctx, args) => await waitForRun(deps, ctx, args as z.output<typeof waitRunSchema>),
    github: async (ctx, args) => {
      const t = ctx.turn;
      const { writes } = checkGithubArgs(args.args);
      await deps.approvals.toolPermission(ctx, 'github', { command: ['gh', ...args.args].join(' '), ...(args.repo ? { repo: args.repo } : {}), ...(args.input === undefined ? {} : { input: args.input }) }, writes);
      if (writes) deps.log.markEffect(ctx, 'github');
      let completed = false;
      const alive = deps.workers.keepAlive(ctx);
      try {
        const result = await deps.host.github.run(githubSchema.parse(args), ctx.signal);
        completed = result.exitCode === 0 && !result.timedOut;
        return measured(shapeOutput(result, keeper(deps, ctx), githubFilter(args.args)), result);
      } finally {
        alive();
        if (writes) deps.log.markEffect(ctx, undefined, !completed);
        if (ctx.worker) deps.workers.progress(t, ctx.worker, 'github');
      }
    },
    set_github_secret: async (ctx, args) => {
      const t = ctx.turn, { repo, name, file, random_length: length, environment } = args as z.output<typeof secretSchema>;
      const value = file === undefined ? randomSecret(length!) : await readSecretFile(workspaceOf(t, ctx.worker), file);
      // The approval and everything kept about the call name the file, never what is in it.
      await deps.approvals.toolPermission(ctx, 'set_github_secret', { repo, secret: name, ...(environment === undefined ? {} : { environment }),
        source: file === undefined ? `Random value, ${length} characters` : basename(file) }, true);
      deps.log.markEffect(ctx, 'set_github_secret');
      let completed = false;
      const alive = deps.workers.keepAlive(ctx);
      try {
        await deps.host.github.setSecret({ repo, name, environment }, value, ctx.signal);
        completed = true;
        return { set: true, repo, name, ...(environment === undefined ? {} : { environment }) };
      } finally {
        alive(); value.fill(0);
        deps.log.markEffect(ctx, undefined, !completed);
        if (ctx.worker) deps.workers.progress(t, ctx.worker, 'set_github_secret');
      }
    },
    github_git: async (ctx, args) => {
      const t = ctx.turn;
      await deps.approvals.toolPermission(ctx, `git ${args.action}`, { repo: args.repo, directory: args.directory, ...(args.branch ? { branch: args.branch } : {}), ...(args.force ? { force: true } : {}) }, true);
      const runtimeId = await deps.runtimes.open(ctx);
      deps.log.markEffect(ctx, `git ${args.action}`);
      let completed = false, replaced = false;
      try {
        const result = await deps.host.github.git(githubGitSchema.parse(args), workspaceOf(t, ctx.worker), async (command, timeout) => {
          const output = await deps.runtimes.exec(ctx, runtimeId, command, args.timeout_ms);
          replaced ||= Boolean(output.sandbox_replaced);
          return output;
        }, ctx.signal, keeper(deps, ctx));
        completed = true;
        return replaced ? { ...result as object, sandbox_replaced: replacedNotice } : result;
      } catch (error) {
        if (replaced && error instanceof Error) error.message += `\n${replacedNotice}`;
        throw error;
      } finally {
        deps.log.markEffect(ctx, undefined, !completed);
        if (ctx.worker) deps.workers.progress(t, ctx.worker, 'github_git');
      }
    },
    read_output: async (ctx, args) => {
      const kept = deps.store.keptOutput(ctx.turn.chat.id, args.id);
      if (!kept) throw new HttpError(404, 'No stored output of this chat has that id');
      if (kept.text === null) throw new HttpError(410, 'That output was evicted: this chat reached its limit for stored outputs. Run the command again if it is safe to repeat');
      return readPage(args.id, kept.text, args.offset, args.limit, args.pattern);
    },
    generate_image: async (ctx, args) => await deps.images.generate(ctx, args as z.output<typeof toolSchemas.generate_image>),
    install_packages: async (ctx, args) => await installPackages(deps, ctx, [...new Set<string>(args.packages)], args.reason),
    request_network: async (ctx, args) => await requestNetwork(deps, ctx, [...new Set<string>(args.sources ?? [])], [...new Set<string>(args.domains ?? [])], args.reason),
    exec: async (ctx, args) => {
      const t = ctx.turn;
    await deps.approvals.toolPermission(ctx, 'exec', { command: args.command }, true);
    const runtimeId = await deps.runtimes.open(ctx);
    const command = args.command;
    deps.log.markEffect(ctx, 'exec');
    let result: Awaited<ReturnType<Sandbox['exec']>>;
    const alive = deps.workers.keepAlive(ctx);
    try {
      result = await deps.runtimes.exec(ctx, runtimeId, command, args.timeout_ms);
    } catch (error) {
      deps.log.markEffect(ctx, undefined, true);
      throw error;
    } finally { alive(); }
    deps.log.markEffect(ctx, undefined, result.exitCode !== 0 || result.timedOut || ctx.signal.aborted);
    const plain = tokenFeature(deps.config, t, 'plain_exec');
    // A field of its own, so that it stays beside any notice added below.
    const full = { ...result, ...(result.sandbox_replaced ? { sandbox_replaced: replacedNotice } : {}), ...(result.blocked_domains?.length ? blockedHint(ctx) : {}) };
    if (plain) plainResults.add(full);
    const shaped = shapeOutput(full, keeper(deps, ctx), commandFilter(command), plain);
    // A silent exit 1 is how grep, diff and test answer "no".
    const answeredNo = result.exitCode === 1 && !result.timedOut && !result.stderr.trim();
    const failed = (result.exitCode !== 0 || result.timedOut) && !answeredNo;
    let repeated = 0;
    if (failed) {
      const signature = `exec:${result.timedOut ? 'timeout' : result.stderr.replace(/(?:\/[\w.:-]+)+|\b\d+\b/g, '*').trim().slice(0, 500) || `exit:${result.exitCode}`}`;
      const count = (ctx.failures.get(signature) ?? 0) + 1; ctx.failures.set(signature, count); repeated = count;
      if (count > 1) t.retries++;
      if (ctx.worker) ctx.worker.snapshot.failures++;
      if (count >= 3 && !ctx.worker && count < orchestratorFailureLimit) {
        return measured({ ...shaped, notice: `This is failure ${count} in a row with the same problem. Change approach or explain the blocker to the user; the chat stops at ${orchestratorFailureLimit}.` }, full);
      }
      if (count >= 3) {
        deps.log.emit(t, { type: ctx.worker ? 'worker_alert' : 'execution_alert', ...(ctx.worker ? { workerId: ctx.worker.snapshot.id } : {}), kind: 'repeated_failure', failures: count });
        if (ctx.worker) { ctx.worker.snapshot.status = 'escalated:blocked'; ctx.worker.snapshot.summary = 'Same execution problem failed three times'; ctx.worker.controller.abort(new Error('Same execution problem failed three times')); }
        else { t.status = 'error'; t.controller.abort(new Error(`The same command problem happened ${count} times in a row, so this turn was stopped`)); }
      }
    } else for (const key of ctx.failures.keys()) if (key.startsWith('exec:')) ctx.failures.delete(key);
    if (ctx.worker) deps.workers.progress(t, ctx.worker, 'exec');
    if (repeated === 2 && ctx.worker && tokenFeature(deps.config, t, 'failure_warning')) return measured({ ...shaped, notice: 'This is the second failure in a row with the same problem. The next identical one stops you. Try a clearly different approach, or call escalate with what you found.' }, full);
    return measured(shaped, full);
    },
  };
}
