import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { modelKeyOf, modelKeyString } from '../../cheat-sheet.js';
import { HttpError } from '../../http.js';
import { newImages, readsImages } from '../../images.js';
import { imageLimits, type PromptImage } from '../../types.js';
import { brief, copyNote } from '../../prompts.js';
import { workerTitle } from '../../worker-view.js';
import { copyInfo } from '../remote-workers.js';
import { futureReset } from '../../provider-limits.js';
import type { RunWorker } from '../../orchestrator-run.js';
import { yieldToSteer, subscriptionOf, type Context, type WorkerMessage, type Worker } from '../types.js';
import { cannotResume, resumeMessage, savedInfo, workerResume } from '../worker-records.js';
import { sessionIdentity } from '../../sessions.js';
import type { Model } from '../../config.js';
import type { ToolHandler, ToolDeps } from './handler.js';

/** Tools for delegating: starting workers here or elsewhere, following them, and what a worker reports back. */
export function workerToolHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  /** The images attached since the worker last got some, and why any of them stay behind. */
  const imagesFor = async (ctx: Context, w: Worker): Promise<{ images: PromptImage[]; notSent: string[] }> => {
    const t = ctx.turn, given = w.given ??= { images: [], omitted: 0 }, notSent: string[] = [];
    const omitted = t.attached.omitted - given.omitted;
    if (omitted > 0) notSent.push(`${omitted} attached image(s) cannot be sent: over the size or count limit, or not PNG, JPEG, GIF or WebP.`);
    given.omitted = t.attached.omitted;
    const { images, over } = newImages(given.images, t.attached.images);
    if (over) notSent.push(`${over} attached image(s) were not sent: one worker takes at most ${imageLimits.count} images and ${Math.floor(imageLimits.total * 3 / 4 / 1_000_000)} MB. Start a new worker for them.`);
    if (!images.length) return { images: [], notSent };
    const refused = (why: string) => { notSent.push(`${images.length} attached image(s) were not sent: ${why}`); return { images: [], notSent }; };
    if (w.remote && !w.remote.messageImages) { given.images.push(...images); return refused(`${w.remote.environment} runs a version of Quotient that cannot receive images with a message.`); }
    if (w.remote ? !w.remote.vision : !readsImages(deps.providers, deps.cheatSheet, w.model)) {
      given.images.push(...images);
      return refused('this worker’s model cannot read images. Give them to a worker on a model with vision.');
    }
    if (w.remote) {
      try { await deps.remotes.allowImages(ctx, w, images.length); }
      catch (error) {
        ctx.signal.throwIfAborted();
        const why = (error as Error).message;
        // A refusal stands; an unanswered question may be asked again.
        if (why === 'Approval denied') given.images.push(...images);
        return refused(why === 'Approval denied' ? 'the user did not allow it.' : why);
      }
    }
    given.images.push(...images);
    return { images, notSent };
  };
  const message: ToolHandler = async (ctx, args, name) => {
    const t = ctx.turn;
      const w = deps.workers.find(t, args.id);
      if (args.compact && w.remote) throw new HttpError(400, `This worker runs on ${w.remote.environment}, which keeps its session. Send the instruction without compact.`);
      const open = () => {
        if (w.controller.signal.aborted || !['running', 'ok'].includes(w.snapshot.status)) throw new HttpError(409, 'Worker cannot accept messages after cancellation or failure');
        if (w.messages >= deps.config.workers.max_messages) throw new HttpError(409, 'Worker message limit reached');
        if (!t.active.has(w) && t.active.size >= t.maxWorkers) throw new HttpError(409, 'Per-chat worker limit reached');
      };
      open();
      // Its work is being compared to the project: a message now would be lost.
      if (w.settling) { const alive = deps.workers.keepAlive(ctx); try { await w.done; } finally { alive(); } open(); }
      const { images, notSent } = await imagesFor(ctx, w);
      // Asking the user takes a while.
      open();
      const message: WorkerMessage = { id: randomUUID(), kind: name === 'ask_worker' ? 'question' : 'redirect', text: args.question ?? args.instruction, ...(args.compact ? { compact: true } : {}), ...(images.length ? { images, sent: { pieces: 0 } } : {}) };
      w.queue.push(message); w.messages++;
      deps.log.emit(t, { type: 'worker_message_queued', workerId: w.snapshot.id, messageId: message.id, kind: message.kind, text: message.text });
      if (!t.active.has(w)) { w.snapshot.status = 'ok'; deps.workers.drive(t, w, w.remote ? w.model : deps.models.model(w.snapshot.model)); }
      else w.remote?.wake?.();
      return { messageId: message.id, queued: true, ...(images.length ? { images_sent: images.length } : {}), ...(notSent.length ? { images_not_sent: notSent.join(' ') } : {}) };
  };
  const inspect: ToolHandler = async (ctx, args, name) => {
    const t = ctx.turn;
      const w = deps.workers.find(t, args.id);
      if (name === 'stop_worker') {
        if (t.active.has(w)) deps.log.emit(t, { type: 'worker_stop_requested', workerId: w.snapshot.id });
        // Stopped on purpose: later prompts are not told to resume it.
        if (w.saved) w.saved.stopped = true;
        w.controller.abort(new Error('Worker stopped'));
        await w.done;
        deps.log.record(w);
      }
      // Every check makes the model reread its conversation, so repeated status checks wait as well.
      const polling = name === 'get_worker_status' && w.checkedAt !== undefined && Date.now() - w.checkedAt < deps.host.workerWaitMs;
      if (t.active.has(w) && (name === 'wait_worker' || polling)) {
        const until = Date.now() + (ctx.provider === 'claude' ? deps.host.claudeWaitMs : 0);
        const waitingForUser = () => deps.approvals.waiting(t);
        const working = () => [...t.active].every(worker => Date.now() - worker.snapshot.lastProgressAt < deps.host.workerWaitMs);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([...[...t.active].map(worker => worker.done), new Promise<void>(resolve => {
            // A worker that keeps working needs no look; one that went quiet does.
            const look = () => { if (Date.now() < until && (working() || waitingForUser())) timer = setTimeout(look, deps.host.workerWaitMs); else resolve(); };
            timer = setTimeout(look, deps.host.workerWaitMs); t.onSteer = resolve;
            ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          })]);
        } finally { if (timer) clearTimeout(timer); t.onSteer = undefined; }
        if (t.active.has(w)) yieldToSteer(ctx);
      }
      w.checkedAt = Date.now();
      // It is not done for the orchestrator until its changes are there.
      const collecting = (worker: Worker) => Boolean(t.active.has(worker) && worker.settling);
      const others = [...t.workers.values()].filter(worker => worker !== w).map(worker => ({ id: worker.snapshot.id, status: collecting(worker) ? 'running' : worker.snapshot.status }));
      // The text so far would join the orchestrator's conversation again at every look; the full report comes at the end.
      const running = t.active.has(w) ? { summary: w.snapshot.summary.slice(-500), recentTools: w.snapshot.recentTools.slice(-5), ...(collecting(w) ? { status: 'running', step: 'Finished; its changes are being collected' } : {}) } : {};
      return { ...w.snapshot, ...running, ...deps.remotes.label(w), ...(others.length ? { other_workers: others } : {}), error: w.error, ...(w.snapshot.status === 'provider_broken' ? { advice: 'This worker’s provider is broken. Give the task to a model of another provider and do not rely on this report.' } : {}), elapsed_ms: Date.now() - w.snapshot.startedAt, idle_ms: Date.now() - w.snapshot.lastProgressAt };
  };
  /** A worker that was cut off goes on in its own session, as a worker of this turn. */
  const resume = async (ctx: Context, id: string, compact: boolean | undefined, instruction: string | undefined) => {
    const t = ctx.turn, previous = t.workers.get(id);
    if (!t.run) throw new HttpError(403, 'Workers can be resumed only in an orchestrator chat');
    const saved = deps.store.workerRecord(id);
    if (!saved) throw new HttpError(404, 'Unknown worker. Use an id from the note about cut-off workers, or start a new one with start_worker.');
    // Nothing of it is shown here.
    if (saved.chatId !== t.chat.id || saved.workspace !== t.chat.workspace) throw new HttpError(403, 'That worker belongs to another chat or workspace. Start a new worker here with start_worker.');
    const refuse = (why: string, status = 409) => new HttpError(status, `Not resumed: ${why}\nSaved from that worker: ${savedInfo(saved)}`);
    if (saved.status === 'ok') throw refuse('it finished normally. Use its report, or start a new worker with start_worker.');
    if (saved.status.startsWith('escalated')) throw refuse('it ended with its own escalation report. Decide what it asks for and start a new worker with start_worker.');
    if (saved.status === 'provider_broken') throw refuse('its provider could not use its tools. Start a new worker on a model of another provider.');
    const why = cannotResume(saved);
    if (why) throw refuse(why);
    if (t.active.size >= t.maxWorkers) throw new HttpError(409, 'Per-chat worker limit reached; wait for a running worker first');
    if (t.delegations >= t.budget.max_delegations) await deps.budgets.check(t, ctx.signal, 'max_delegations');
    let model: Model;
    try { model = deps.models.model(saved.modelId); }
    catch { throw refuse(`${saved.modelId} is no longer available. Start a new worker on another model.`); }
    if (model.provider !== saved.provider || model.model !== saved.model || model.account !== saved.account
      || (saved.account && !deps.config.accounts.some(account => account.id === saved.account && account.provider === saved.provider))) throw refuse('its model or account is no longer configured as it was. Start a new worker on another model.');
    if (deps.cheatSheet.blocked().has(modelKeyString(modelKeyOf(model)))) throw refuse(`${model.id} is blocked by the operator. Start a new worker on another model.`, 403);
    const blocked = deps.quota.blocking(model);
    if (blocked.length) {
      const resetAt = blocked.every(quota => futureReset(quota.resetsAt)) ? Math.max(...blocked.map(quota => futureReset(quota.resetsAt)!)) : undefined;
      t.quotaHolds++;
      deps.log.noteQuotaBlock(t, model.id, resetAt);
      deps.log.saveRun(t);
      throw refuse(`${model.provider} is above the quota switch threshold or rate-limited; resume it later${resetAt ? ` (after ${new Date(resetAt).toISOString()})` : ''} or start a new worker on another subscription.`);
    }
    const provider = deps.providers[model.provider]!;
    if (!(await provider.auth(model.account)).loggedIn) throw refuse(`${model.provider} is not logged in. Ask the user to sign in, or start a new worker on another provider.`);
    const identity = sessionIdentity(id, model.provider, model.account), own = saved.copy ? deps.host.copies.record(id) : undefined;
    // Without its copy it would work in the project itself.
    if (saved.copy && (own?.kind !== 'local' || !await lstat(own.path).then(info => info.isDirectory(), () => false))) throw refuse('its copy of the project is no longer kept. Start a new worker with start_worker.');
    const copy = own && { path: own.path, project: own.project, packages: own.packages };
    if (await provider.hasSession?.({ identity, workspace: copy?.path ?? t.chat.workspace, ...(model.account ? { account: model.account } : {}), sessionId: saved.sessionId! }) === false) throw refuse('the files of its session no longer exist. Start a new worker with start_worker.');
    ctx.signal.throwIfAborted();
    // A sandbox of the earlier run may still be there, after a restart above all.
    try { if (deps.runtimes.live.has(id)) await deps.runtimes.close(id); else await deps.sandbox.stop(id); t.sandboxes.delete(id); }
    catch (error) { throw refuse(`its earlier sandbox could not be stopped (${String(error).slice(0, 200)}). Try again, or start a new worker.`); }

    const uncertain = Boolean(saved.needsReview || saved.pendingEffect);
    const fresh = { status: 'queued', error: undefined, resetAt: undefined, pendingEffect: undefined, ...(uncertain ? { needsReview: true } : {}) };
    let checkpoint = t.run.workers.find(worker => worker.id === id);
    if (checkpoint) Object.assign(checkpoint, fresh);
    else {
      checkpoint = { id, model: model.id, task: saved.task.slice(0, 500), reason: saved.reason, ...(saved.effort ? { effort: saved.effort } : {}), step: saved.step, done: saved.done, next: saved.next, summary: saved.summary, changedFiles: saved.changedFiles, ...fresh };
      t.run.workers.push(checkpoint);
    }
    deps.log.saveRun(t);
    const since = [deps.store.promptText(saved.promptId).slice(saved.seen), ...deps.store.promptsAfter(t.chat.id, saved.promptId)].map(text => text.trim()).filter(Boolean).join('\n\n');
    const prompt = resumeMessage(saved, instruction, since, saved.held ? undefined : brief(saved.original, saved.task, saved.context, saved.copyNote));
    // In the same prompt it already has that prompt's images.
    const attached = previous?.given ? { images: newImages(previous.given.images, t.attached.images).images, omitted: 0 } : t.attached;
    const continued = workerResume(saved, instruction);
    saved.card = continued.card;
    delete saved.stopped; delete saved.noted; delete saved.closed; delete saved.followUps;
    saved.resumes++;
    t.delegations++;
    if (t.quotaBlocks.size && !t.quotaBlocks.has(model.id)) t.run.decision = `Continued with ${model.id} after a quota block.`;
    const w: Worker = { ...(saved.short ? { short: true } : {}), ...(copy ? { copy } : {}), model: { ...model }, checkpoint, ...(saved.reason ? { reason: saved.reason } : {}), snapshot: { id, model: model.id, status: 'running', step: saved.step, done: saved.done, next: saved.next, summary: saved.summary, tokens: previous?.snapshot.tokens ?? 0, startedAt: Date.now(), lastProgressAt: Date.now(), failures: 0, recentTools: [], changedFiles: saved.changedFiles, ...(saved.contextTokens ? { contextTokens: saved.contextTokens } : {}), ...(saved.effort ? { effort: saved.effort } : {}) }, original: t.original, controller: new AbortController(), done: Promise.resolve(), queue: [], messages: 0, taskType: saved.taskType, budgetThreshold: previous?.budgetThreshold ?? 0, given: { images: [...t.attached.images], omitted: t.attached.omitted }, sessionId: saved.sessionId!, ...(saved.usedTools ? { usedTools: true } : {}), saved, spent: previous ? previous.spent ?? 0 : deps.prompting.briefTokens(id) };
    t.workers.set(id, w);
    deps.log.given(t, w);
    deps.workers.drive(t, w, model, prompt, attached, compact);
    deps.log.emit(t, { type: 'worker_started', ...w.snapshot, resumed: saved.resumes, resume: continued, model_name: model.name ?? model.model, ...(saved.title ? { title: saved.title } : {}), brief: { task: saved.task.slice(0, 16000), context: (instruction ? `${saved.context}\n\nResumed with: ${instruction}` : saved.context).slice(0, 16000), ...(saved.reason ? { reason: saved.reason } : {}) } });
    return { ...w.snapshot, summary: '', resumed: true, ...(deps.models.isBroken(subscriptionOf(model)) ? { warning: `${model.id} recently could not use its tools.` } : {}) };
  };
  /** Ids being resumed, so that two calls cannot both take the same session. */
  const resuming = new Set<string>();
  return {
    resume_worker: async (ctx, args) => {
      const t = ctx.turn, current = t.workers.get(args.id);
      // Until its run has settled, its CLI may still be writing the session.
      if ((current && t.active.has(current)) || resuming.has(args.id)) throw new HttpError(409, 'That worker is still running or shutting down. Use wait_worker, redirect_worker or stop_worker; it can be resumed only after it ends.');
      resuming.add(args.id);
      try { return await resume(ctx, args.id, args.compact, args.instruction); }
      finally { resuming.delete(args.id); }
    },
    start_worker: async (ctx, args) => {
      const t = ctx.turn;
      if (t.evaluation?.mode === 'delegated' && args.model !== t.evaluation.workerModel) throw new HttpError(403, 'Full-delegation evaluation requires its selected worker model');
      if (t.active.size >= t.maxWorkers) throw new HttpError(409, 'Per-chat worker limit reached');
      if (t.delegations >= t.budget.max_delegations) await deps.budgets.check(t, ctx.signal, 'max_delegations');
      const requested = deps.models.model(args.model);
      // An evaluation measures exactly the model it names.
      const model = args.keep_account || t.evaluation ? requested : await deps.quota.balance(requested);
      const account = deps.models.accountsOf(model).length > 1 ? { account: model.account ?? 'main',
        ...(model.id === requested.id ? {} : { switched_from: requested.id, note: `Quotient started this worker on ${model.id} (${model.account ?? 'main'} account) instead of ${requested.id}, to balance the accounts.` }) } : {};
      if (deps.cheatSheet.blocked().has(modelKeyString(modelKeyOf(model)))) throw new HttpError(403, `${model.id} is blocked by the operator; choose another model`);
      if (t.research && !deps.providers[model.provider].capabilities.webSearch) throw new HttpError(400, `${model.provider} cannot search the web; choose a researcher whose CLI has web search`);
      const id = randomUUID();
      const checkpoint: RunWorker | undefined = t.run ? {
        id, model: model.id, task: args.task.slice(0, 500), reason: args.reason, ...(args.effort ? { effort: args.effort } : {}), status: 'queued', step: 'recon',
        done: '', next: '', summary: '', changedFiles: [],
      } : undefined;
      const blocked = deps.quota.blocking(model);
      if (blocked.length) {
        const resetAt = Math.max(0, ...blocked.map(quota => futureReset(quota.resetsAt) ?? 0));
        // A window with no known reset can still block the account after other windows reset.
        const knownReset = blocked.every(quota => futureReset(quota.resetsAt)) ? resetAt : undefined;
        t.quotaHolds++;
        deps.log.noteQuotaBlock(t, model.id, knownReset);
        deps.log.saveRun(t);
        throw new Error(`${model.provider} is above the quota switch threshold or rate-limited; choose another subscription or wait${knownReset ? ` until ${new Date(knownReset).toISOString()}` : ''}`);
      }
      if (checkpoint && t.run) { t.run.workers.push(checkpoint); deps.log.saveRun(t); }
      try {
        if (!(await deps.providers[model.provider].auth(model.account)).loggedIn) throw new Error(`${model.provider} is not logged in`);
        ctx.signal.throwIfAborted();
      } catch (error) {
        if (checkpoint) {
          checkpoint.status = ctx.signal.aborted ? 'interrupted' : 'error';
          checkpoint.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
          deps.log.saveRun(t);
        }
        throw error;
      }
      let made: Awaited<ReturnType<typeof deps.host.copies.createLocal>> | undefined;
      if (args.separate_copy) {
        const alive = deps.workers.keepAlive(ctx);
        try {
          made = await deps.host.copies.createLocal({ id, chatId: t.chat.id, title: workerTitle(args.title, args.task) }, t.chat.workspace,
            // The files belong to the user the worker will run as.
            folder => process.getuid?.() === 0 ? deps.store.sessionIdentity(sessionIdentity(id, model.provider, model.account), folder, model.provider, model.account) : 0);
          ctx.signal.throwIfAborted();
          if (t.active.size >= t.maxWorkers) throw new HttpError(409, 'Per-chat worker limit reached');
        } catch (error) {
          if (made) deps.host.copies.ended(id);
          if (checkpoint) { checkpoint.status = ctx.signal.aborted ? 'interrupted' : 'error'; checkpoint.error = (error instanceof Error ? error.message : String(error)).slice(0, 500); deps.log.saveRun(t); }
          throw error;
        } finally { alive(); }
      }
      const copy = made && { path: made.copy.path, project: made.copy.project, packages: made.copy.packages }, note = made && copyNote({ packages: made.copy.packages, leftOut: made.taken.leftOut });
      t.delegations++;
      if (t.run && t.quotaBlocks.size && !t.quotaBlocks.has(model.id)) {
        t.run.decision = args.reason
          ? `Continued with ${model.id} after a quota block. ${args.reason}`
          : `Continued with ${model.id} after a quota block.`;
      }
      const w: Worker = { ...(args.short ? { short: true } : {}), ...(copy ? { copy } : {}), model: { ...model }, ...(checkpoint ? { checkpoint } : {}), ...(args.reason ? { reason: args.reason } : {}), snapshot: { id, model: model.id, status: 'running', step: 'recon', done: '', next: '', summary: '', tokens: 0, startedAt: Date.now(), lastProgressAt: Date.now(), failures: 0, recentTools: [], changedFiles: [], ...(args.effort ? { effort: args.effort } : {}) }, original: t.original, controller: new AbortController(), done: Promise.resolve(), queue: [], messages: 0, taskType: args.task_type, budgetThreshold: 0, given: { images: [...t.attached.images], omitted: t.attached.omitted } };
      t.workers.set(w.snapshot.id, w);
      deps.log.remember(t, w, { title: args.title, task: args.task, context: args.context, copyNote: note });
      if (!t.research) {
        deps.prompting.recordBrief({
          worker_id: id, prompt_id: t.id, chat_id: t.chat.id, project: t.chat.workspace_kind === 'project' ? t.chat.workspace ?? null : null,
          provider: model.provider, model: model.model, model_id: model.id, task_type: args.task_type, task: args.task, context: args.context,
          reason: args.reason ?? null, guide_versions: deps.prompting.versionsFor(model.provider, model.model), created_at: Date.now(),
        });
      }
      deps.workers.drive(t, w, model, brief(t.original, args.task, args.context, note));
      deps.log.emit(t, { type: 'worker_started', ...w.snapshot, model_name: model.name ?? model.model, ...(args.title ? { title: args.title } : {}), brief: { task: args.task.slice(0, 16000), context: args.context.slice(0, 16000), ...(args.reason ? { reason: args.reason } : {}) } });
      return { ...w.snapshot, ...account, ...(made ? { copy: copyInfo(made.taken) } : {}), ...(deps.models.isBroken(subscriptionOf(model)) ? { warning: `${model.id} recently could not use its tools. Prefer a model of another provider.` } : {}) };
    },
    list_environments: async ctx => await deps.remotes.list(ctx.signal),
    start_remote_worker: async (ctx, args) => await deps.remotes.start(ctx, args),
    ask_worker: message,
    redirect_worker: message,
    get_worker_status: inspect,
    wait_worker: inspect,
    stop_worker: inspect,
    report_progress: async (ctx, args) => {
      const t = ctx.turn;
      ctx.worker!.snapshot.step = args.step; ctx.worker!.snapshot.done = args.done; ctx.worker!.snapshot.next = args.next; deps.workers.progress(t, ctx.worker!);
      deps.log.saveWorker(t, ctx.worker!);
      deps.log.emit(t, { type: 'progress', workerId: ctx.worker!.snapshot.id, ...args });
      return { recorded: true };
    },
    escalate: async (ctx, args) => {
      const t = ctx.turn;
      ctx.worker!.snapshot.status = `escalated:${args.status}`; ctx.worker!.snapshot.summary = args.report;
      deps.log.saveWorker(t, ctx.worker!);
      ctx.worker!.controller.abort(new Error(args.report));
      return { recorded: true };
    },
  };
}
