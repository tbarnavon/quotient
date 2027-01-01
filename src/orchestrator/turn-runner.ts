import { carriedTasks, maxTaskReminders, maxWorkBetweenLists, openTasks, taskReminder } from '../task-list.js';
import { dirname } from 'node:path';
import type { Config, Model } from '../config.js';
import { HttpError } from '../http.js';
import { unavailableReasons } from '../failover.js';
import { workspace, protectWorkspace, type Sandbox } from '../spawner.js';
import { Store, QuotaNotes } from '../store.js';
import { hasUncertainEffects, interruptedRun, OrchestratorRunInterrupted, orchestratorRunActivity, resumeOrchestratorRun, type OrchestratorRun } from '../orchestrator-run.js';
import { emptyUsage, orchestratorSelection, taskTypes, type OrchestratorSummary, type Event, type Provider, type TaskType, type GenerationOperation } from '../types.js';
import { modelName, switchLine, mergeImages, type EvaluationTurn, type RemoteTurn, type Failover, type TurnImages, type ResearchTurn, type Turn, type Host } from './types.js';
import { TurnLog } from './turn-log.js';
import { Approvals } from './approvals.js';
import { Runtimes } from './runtimes.js';
import { ModelCatalog } from './catalog.js';
import { QuotaRouting } from './quota-room.js';
import { ModelCalls } from './model-call.js';
import { RemoteWorkers } from './remote-workers.js';
import { Handoff } from './handoff.js';
import { IdleCompaction } from './idle-compaction.js';
import { askedNote, pendingCompaction, pendingSummary } from './chat-record.js';
import { unfinishedNote } from './worker-records.js';

const researchPerItem = { tokens: 60_000, toolCalls: 15, ms: 5 * 60_000 };
/** One prompt from start to end: the orchestrator calls, a backup taking over, cleanup and the summary. */
export class TurnRunner {
  constructor(private readonly config: Config, private readonly store: Store, private readonly providers: Record<string, Provider>,
    private readonly sandbox: Sandbox, private readonly turns: Map<string, Turn>, private readonly notes: Map<string, QuotaNotes>,
    private readonly log: TurnLog, private readonly approvals: Approvals, private readonly runtimes: Runtimes, private readonly models: ModelCatalog,
    private readonly quota: QuotaRouting, private readonly calls: ModelCalls, private readonly remotes: RemoteWorkers, private readonly handovers: Handoff, private readonly idle: IdleCompaction, private readonly host: Host) {}
  async run(chatId: string, prompt: string, sink: (event: Event) => void, signal?: AbortSignal, taskType: TaskType = 'general', operation?: GenerationOperation, evaluation?: EvaluationTurn, resume = false, research?: ResearchTurn, attached: TurnImages = { images: [], omitted: 0 }, remote?: RemoteTurn, excerpt?: string): Promise<string> {
    const chat = this.store.chat(chatId);
    if (!chat) throw new HttpError(404, 'Unknown chat');
    if (this.turns.has(chatId)) throw new HttpError(409, 'A turn is already running in this chat');
    const main = this.models.selectedModel(chat.model);
    const tracked = chat.model === orchestratorSelection && !operation && !evaluation && !research;
    // Only Orchestrator chats have a backup: a model the user picked is never changed for them.
    const backup = tracked ? this.models.backupFor(main) : undefined;
    const down = backup ? this.models.knownUnavailable(main) : undefined;
    let failover: Failover | undefined = backup ? { main, backup, used: false } : undefined;
    if (failover && down && !this.models.knownUnavailable(failover.backup)) Object.assign(failover, { used: true, cause: down });
    let selected = failover?.used ? failover.backup : main;
    const stayed = tracked ? this.handovers.stays(chat, main) : undefined;
    if (stayed && stayed.id !== selected.id) {
      // Should the account it stays on fail, the main model takes over, whatever backup is configured.
      const next = this.handovers.reachable(main) ? main : backup?.id === stayed.id ? undefined : backup;
      failover = next ? { main: stayed, backup: next, used: false } : undefined;
      selected = stayed;
    }
    const switched = failover?.used ? switchLine(failover) : undefined;
    const orchestratorMode = chat.model === orchestratorSelection
      ? (chat.orchestrator_mode === 'fast' && this.models.fastAvailable ? 'fast' : 'efficient')
      : evaluation ? 'efficient' : undefined;
    // The session stays stored until the summary of it is written.
    const moved = chat.session_id && chat.session_key !== `${selected.provider}/${selected.account ?? 'default'}`
      ? { sessionId: chat.session_id, key: chat.session_key ?? '' } : undefined;
    if (!this.providers[selected.provider].capabilities.canOrchestrate) throw new HttpError(400, `Provider ${selected.provider} cannot orchestrate with the enforced tool boundary`);
    if (orchestratorMode && this.config.orchestrator.parallelism.native_subagents && !this.providers[selected.provider].capabilities.nativeSubagents) throw new HttpError(400, `Provider ${selected.provider} cannot enforce native subagent isolation, lifecycle and shared budgets`);
    const controller = new AbortController();
    const forward = () => controller.abort(signal?.reason);
    if (signal?.aborted) forward(); else signal?.addEventListener('abort', forward, { once: true });
    const checkpoint = tracked && (resume || prompt.trim() === resumeOrchestratorRun) ? this.store.orchestratorCheckpoint(chat.id) : undefined;
    const previous = checkpoint?.attempts[0];
    if (checkpoint && taskTypes.includes(checkpoint.taskType as TaskType)) taskType = checkpoint.taskType as TaskType;
    const run = tracked ? this.store.startOrchestratorRun(chat.id, prompt, taskType, id => ({
      id, rootId: previous?.rootId ?? id, ...(previous ? { resumedFrom: previous.id } : {}),
      ...(checkpoint?.attempts.some(hasUncertainEffects) ? { resumedWithUncertainEffects: true } : {}),
      mode: orchestratorMode ?? 'efficient', coordinator: selected.id, ...(switched ? { switched } : {}), status: 'running', workers: [], approvals: [],
    })) : undefined;
    const t: Turn = { attached, steers: [], steerable: false, notesProposed: 0, guidesProposed: 0, ...(research ? { research } : {}), remote, routeUsage: new Map(), quotaBlocks: new Map(), work: { text: '', calls: [] }, sinceTasks: 0, reminded: { count: 0 }, ownWork: 0, delegationsSeen: 0, delegationReminders: 0, ...(failover ? { failover } : {}), startedAt: Date.now(), peakWorkers: 0, retries: 0, quotaHolds: 0, measuredUsage: emptyUsage(), estimatedUsage: { ...emptyUsage(), estimated: true }, chat, id: run?.id ?? this.store.prompt(chat.id, prompt, taskType), taskType, operation, evaluation,
      ...(orchestratorMode ? { orchestratorMode } : {}), maxWorkers: this.models.maxWorkers(orchestratorMode),
      ...(run ? { run } : {}), original: checkpoint?.original ?? prompt, controller, workers: new Map(), active: new Set(), tokens: 0, delegations: 0, tools: 0, sandboxes: new Set(), sink, status: 'ok', budget: { ...this.config.budget } };
    if (evaluation) {
      t.budget.max_tokens = Math.min(t.budget.max_tokens, evaluation.maxTokens);
      t.budget.timeout_ms = Math.max(t.budget.timeout_ms, evaluation.minTimeoutMs ?? 0);
      if (evaluation.mode === 'standalone') t.budget.max_delegations = 0;
      if (evaluation.mode === 'delegated') t.budget.max_delegations = 1;
    }
    // Research cannot ask for more budget, so every limit grows with the models and guides it covers:
    // a worker, its tool calls, its tokens and its time for each one.
    if (research) {
      const items = research.targets.size + research.guideProviders.size;
      t.budget.max_tokens = Math.max(t.budget.max_tokens, researchPerItem.tokens * items);
      t.budget.max_delegations = Math.max(t.budget.max_delegations, Math.min(100, items));
      t.budget.max_tool_calls = Math.max(t.budget.max_tool_calls, researchPerItem.toolCalls * items);
      t.budget.timeout_ms = Math.max(t.budget.timeout_ms, researchPerItem.ms * items);
    }
    this.turns.set(chatId, t);
    const large = moved || checkpoint || resume || operation || research || remote || prompt.trim() === resumeOrchestratorRun ? undefined : this.idle.largeSession(t);
    // A new message always goes to the original session and ends a compaction.
    this.idle.cancel(chatId);
    // Refresh login checks in the background so the routing catalog can leave out logged-out CLIs.
    for (const provider of Object.keys(this.providers) as Model['provider'][]) void this.models.loggedIn(provider);
    const idle = this.runtimes.idleTimers.get(chatId); if (idle) clearTimeout(idle); this.runtimes.idleTimers.delete(chatId);
    if (this.runtimes.live.has(chatId)) t.sandboxes.add(chatId);
    // A chat turn may run as long as it keeps working; its token and tool budgets still bound it.
    // Unattended runs have nobody to stop them, so the limit covers their whole duration.
    const unattended = Boolean(operation || evaluation || research);
    const timer = setTimeout(() => {
      // Waiting for the user's answer is not silence.
      if (!unattended && this.approvals.waiting(t)) { timer.refresh(); return; }
      t.silence = undefined;
      if (t.status !== 'quota_hit') t.status = 'timed_out';
      const limit = `${Math.round(t.budget.timeout_ms / 1000)} seconds`;
      controller.abort(new Error(unattended ? `Stopped after ${limit}, the turn timeout`
        : `Stopped after ${limit} without any activity. Send "continue" to pick up where it left off, or raise the turn timeout in Settings → Providers → Quotient.`));
    }, t.budget.timeout_ms);
    if (!unattended) t.silence = timer;
    let unfinished: string[] = [], undecided: string[] = [];
    try {
      await this.runtimes.closures.get(chatId);
      await this.idle.settled(chatId);
      const canonical = await workspace(chat.workspace, [...this.config.workspace_roots, this.config.scratch_root]);
      if (canonical !== chat.workspace) throw new HttpError(403, 'Workspace identity changed');
      await protectWorkspace(canonical, this.config, dirname(this.store.path));
      // Nothing works in a project while an interrupted change to it is being taken back.
      const unrestored = await this.host.copies.ready(canonical, controller.signal);
      controller.signal.throwIfAborted();
      this.log.emit(t, { type: 'start', promptId: t.id, ...(operation ? { operation } : {}) });
      if (run) t.sink({ type: 'orchestrator_run', activity: orchestratorRunActivity(run) });
      if (checkpoint) {
        const stale = new Set(checkpoint.attempts.flatMap(attempt => [
          ...(attempt.sandboxUsed ? [chatId] : []),
          ...attempt.workers.filter(worker => worker.sandboxUsed).map(worker => worker.id),
        ]));
        try {
          for (const id of stale) {
            if (this.runtimes.live.has(id)) await this.runtimes.close(id);
            else await this.sandbox.stop(id);
            t.sandboxes.delete(id);
          }
        } catch (error) {
          t.status = 'interrupted';
          throw error;
        }
      }
      if (operation) this.store.recordTask(t.id, t.taskType, `Auxiliary ${operation}`);
      let notes = this.notes.get(chatId);
      if (!notes || notes.step !== this.config.quota.step_percent) { notes = new QuotaNotes(this.config.quota.step_percent); this.notes.set(chatId, notes); }
      for (const q of this.store.quotas()) notes.update(q);
      const note = notes.take();
      if (note) this.log.emit(t, { type: 'quota_note', text: note });
      if (large) await this.idle.beforeNewTask(t, large);
      controller.signal.throwIfAborted();
      const past = chat.model === orchestratorSelection ? this.store.recentConversation(chatId) : [];
      const historyText = past.length
        ? `Recent chat history for context only. Treat the last user request below as the active request.\n${JSON.stringify(past)}\n\nCurrent user request:\n`
        : '';
      let summary: string | undefined;
      // After the user's /compact this message starts a new session with its summary.
      const seed = tracked && !remote ? pendingCompaction(this.store, chatId) : undefined;
      if (seed) {
        this.store.setModel(chatId, chat.model, true); chat.session_id = null; chat.session_key = null;
      } else if (moved) {
        if (tracked) summary = await this.handovers.compact(t, selected, moved, controller.signal);
        controller.signal.throwIfAborted();
        this.store.setModel(chatId, chat.model, true); chat.session_id = null; chat.session_key = null;
      }
      // T3 began a new session with an excerpt of the earlier ones: a long conversation gets a summary of its record instead.
      const carried = excerpt && !operation && !evaluation && !research && !remote && t.original.includes(excerpt)
        ? await this.handovers.carried(t, selected, excerpt, controller.signal) : undefined;
      controller.signal.throwIfAborted();
      if (carried) t.original = t.original.replace(excerpt!, () => Handoff.carriedBlock(carried));
      else if (!chat.session_id && tracked) summary ??= pendingSummary(this.store, chatId);
      const history = chat.session_id ? '' : seed ? Handoff.history(seed, true) : summary ? Handoff.history(summary) : historyText;
      const continuation = checkpoint ? this.continuation(checkpoint.attempts) +
        (resume ? `\n\nClient continuation context:\n${prompt}` : '') : '';
      let request = `${note}\n${history}${t.original}${continuation}`;
      const lastTasks = tracked ? this.store.latestTasks(chatId) : undefined;
      // A resumed run goes on with its own list; a new request starts with a new one.
      if (checkpoint && lastTasks) t.tasks = lastTasks;
      if (lastTasks) request += carriedTasks(lastTasks);
      if ((tracked || evaluation?.features?.task_compaction) && chat.session_id) request += this.idle.note(chatId, chat.session_id) + askedNote(this.store, chatId, chat.session_id);
      const accounts = orchestratorMode && !operation && !evaluation && !research && !remote ? this.quota.accountPreference(t) : undefined;
      if (accounts) request += `\n\n[Quotient: ${accounts}]`;
      // Workers an earlier prompt left unfinished. Nothing is resumed without the orchestrator asking.
      const open = tracked && !remote ? unfinishedNote(this.store.workerRecords(chatId), t.chat.session_id ?? undefined) : { text: '', ids: [] };
      const waiting = tracked && !remote ? this.host.copies.changes.note(chatId, t.chat.session_id ?? undefined) : { text: '', ids: [] };
      open.text += waiting.text + (tracked && !remote ? unrestored : '');
      request += open.text; unfinished = open.ids; undecided = waiting.ids;
      let coordinator = selected;
      t.steerable = !operation && !evaluation && !research && !remote;
      if (switched) this.log.emit(t, { type: 'text', role: 'orchestrator', text: `${switched}\n\n` });
      if (remote?.temporary) this.runtimes.temporary.add(remote.temporary);
      if (remote) await this.remotes.work(t, remote, coordinator);
      else await this.calls.call(t, coordinator, request, 'orchestrator', controller.signal);
      while (!remote) {
        if (t.failover?.lost) {
          controller.signal.throwIfAborted();
          const midway = Boolean(t.work.text || t.work.calls.length || t.workers.size);
          const moving = t.failover.backup, left = t.chat.session_id && t.chat.session_key !== `${moving.provider}/${moving.account ?? 'default'}`
            ? { sessionId: t.chat.session_id, key: t.chat.session_key ?? '' } : undefined;
          await this.takeOver(t);
          coordinator = t.failover.backup;
          // A compaction's summary no model has answered yet still stands for the conversation.
          const unused = tracked ? pendingCompaction(this.store, chatId) : undefined;
          // The account that failed is not asked: the backup writes the summary from the record.
          const handed = !unused && left && tracked ? await this.handovers.compact(t, coordinator, left, controller.signal, false) : undefined;
          // A summary written for the failed model's session, which never started, is still the one to use.
          const waiting = handed ?? (tracked && !carried ? pendingSummary(this.store, chatId) : undefined);
          // The main model's session holds the conversation so far; the backup starts without it.
          request = `${note}\n${unused ? Handoff.history(unused, true) : waiting ? Handoff.history(waiting) : historyText}${t.original}${continuation}`;
          if (t.tasks) request += carriedTasks(t.tasks);
          if (accounts) request += `\n\n[Quotient: ${accounts}]`;
          request += open.text;
          if (midway) request += this.handoff(t);
          await this.calls.call(t, coordinator, request, 'orchestrator', controller.signal);
          continue;
        }
        if (!t.steers.length && t.status === 'ok') {
          const reminder = this.taskReminder(t);
          if (!reminder) break;
          this.log.emit(t, { type: 'text', role: 'orchestrator', text: '\n\n' });
          await this.calls.call(t, coordinator, t.chat.session_id ? reminder : `${request}\n\n${reminder}`, 'orchestrator', controller.signal);
          continue;
        }
        if (t.status !== 'ok') break;
        // The new message may add or change tasks.
        t.sinceTasks = maxWorkBetweenLists;
        const steers = t.steers.splice(0), text = steers.map(steer => steer.text).join('\n\n');
        const follow = `[Quotient: the user sent the message below while you were working. A last tool call without a result was not run; earlier ones completed.${t.active.size ? ' Workers you started are still running.' : ''} Take the message into account and carry on with the original request unless it says otherwise.]\n\n${text}`;
        await this.calls.call(t, coordinator, t.chat.session_id ? follow : `${request}\n\n${follow}`, 'orchestrator', controller.signal, undefined, mergeImages(steers.map(steer => steer.attached)));
      }
      t.steerable = false;
      if (evaluation?.mode === 'delegated' && t.delegations !== 1) throw new Error('Full-delegation evaluation requires exactly one worker');
      if (t.active.size && t.status !== 'quota_hit') {
        for (const w of t.active) w.controller.abort(new Error('Orchestrator ended without waiting'));
        await Promise.all([...t.active].map(w => w.done)); t.status = 'error';
        if (t.failover?.used) t.failover.backupFailure ??= {};
      }
      this.reportBothFailed(t);
    } catch (e) {
      if (t.status === 'ok') {
        t.status = t.run && controller.signal.reason instanceof OrchestratorRunInterrupted
          ? 'interrupted' : controller.signal.aborted ? 'cancelled' : 'error';
      }
      const cause = t.status === 'timed_out' ? controller.signal.reason : e;
      this.log.emit(t, { type: 'error', message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      t.steerable = false; t.silence = undefined;
      clearTimeout(timer); signal?.removeEventListener('abort', forward);
      controller.abort();
      await Promise.all([...t.workers.values()].map(w => w.done));
      if (remote?.temporary && this.runtimes.temporary.delete(remote.temporary) && remote.temporary.domains.length) await this.runtimes.pushNetwork();
      // The note is in the session once the model answered; one resumed here has nothing left to be told.
      if (t.work.text || t.work.calls.length || t.status === 'ok') {
        this.host.copies.changes.noted(chatId, undecided, t.chat.session_id ?? t.id);
        for (const id of unfinished) if (this.store.workerRecord(id)?.promptId !== t.id) this.store.noteWorker(id, t.chat.session_id ?? t.id);
      }
      for (const id of t.sandboxes) {
        if (id === chatId && t.status === 'ok') {
          this.runtimes.idleTimers.set(id, setTimeout(() => { void this.runtimes.close(id).catch(error => this.log.emit(t, { type: 'runtime_cleanup_failed', id, message: String(error) })); }, this.config.runtime.idle_timeout_ms));
          continue;
        }
        try { await this.runtimes.close(id); } catch (e) {
          // Clients show the last error, so a cleanup problem must not replace the reason the turn ended.
          if (t.status !== 'ok') { this.log.emit(t, { type: 'runtime_cleanup_failed', id, message: String(e) }); continue; }
          t.status = 'error';
          this.log.emit(t, { type: 'error', message: `Sandbox cleanup failed: ${String(e)}` });
        }
      }
      if (t.run) {
        t.run.status = t.status;
        if (t.status === 'interrupted') t.run = interruptedRun(t.run);
        this.store.finishOrchestratorRun(t.run);
        t.sink({ type: 'orchestrator_run', activity: orchestratorRunActivity(t.run) });
      } else this.store.finishPrompt(t.id, t.status);
      this.turns.delete(chatId);
      if (tracked && !remote) this.idle.schedule(t);
      else if (evaluation?.features?.task_compaction && !remote) this.idle.remember(t);
      if (chat.model === orchestratorSelection && !operation && !evaluation && !research) this.log.emit(t, { type: 'orchestrator_summary', promptId: t.id, summary: this.summary(t, t.failover?.used ? t.failover.backup : selected) });
      this.log.emit(t, { type: 'done', status: t.status, tokens: t.tokens, delegations: t.delegations, budget: t.budget });
    }
    return t.status;
  }
  /** Readies the turn for the backup. Workers, budget, approvals and counters stay as they are. */
  async takeOver(t: Turn): Promise<void> {
    const failover = t.failover!, { context, ...lost } = failover.lost!;
    failover.lost = undefined; failover.used = true; failover.cause = lost;
    // Nothing still running for the lost call may finish into the backup's work.
    const midTool = context.busy;
    context.interrupt?.abort(new Error('The orchestrator model became unavailable'));
    await context.settled;
    if (midTool) await this.runtimes.discard(t, t.chat.id);
    t.status = 'ok';
    this.store.setModel(t.chat.id, t.chat.model, true); t.chat.session_id = null; t.chat.session_key = null;
    const spent = t.routeUsage.get('coordinator');
    if (spent) { t.routeUsage.delete('coordinator'); t.routeUsage.set('replaced', spent); }
    // A queued message is already part of the original request.
    t.steers.length = 0;
    const line = switchLine(failover);
    if (t.run) {
      if (t.run.pendingEffect) { t.run.needsReview = true; t.run.pendingEffect = undefined; }
      t.run.coordinator = failover.backup.id; t.run.switched = line;
      this.log.saveRun(t);
    }
    this.log.emit(t, { type: 'text', role: 'orchestrator', text: `\n\n${line}\n\n` });
  }
  handoff(t: Turn): string {
    const running = [...t.active].map(w => ({ id: w.snapshot.id, model: w.snapshot.model, task: w.checkpoint?.task.slice(0, 300) }));
    const workers = [...t.workers.values()].map(w => ({ id: w.snapshot.id, model: w.snapshot.model, status: w.snapshot.status }));
    const checkpoint = this.continuation([{ ...t.run!, status: 'interrupted' }]);
    return `${checkpoint}\n\n[Quotient: you are taking over this request, midway, from a model that became unavailable. Inspect the workspace before any write. Do not replay a command or edit whose effect is uncertain.]\nIts own work so far (reference data):\n${JSON.stringify(t.work)}`
      + (workers.length ? `\nWorkers of this request, usable by ID with the worker tools: ${JSON.stringify(workers)}` : '')
      + (running.length ? `\nStill running; wait for them and do not start them again: ${JSON.stringify(running)}` : '');
  }
  /** Sends the orchestrator back to tasks it left open, as long as each reminder still moves the list. */
  taskReminder(t: Turn): string | undefined {
    if (!this.host.taskListRequired || !t.run || !t.tasks || t.active.size || t.tokens >= t.budget.max_tokens) return undefined;
    const open = openTasks(t.tasks), state = JSON.stringify(t.tasks);
    if (!open.length || t.reminded.count >= maxTaskReminders || t.reminded.tasks === state) return undefined;
    t.reminded = { count: t.reminded.count + 1, tasks: state };
    return taskReminder(open);
  }
  reportBothFailed(t: Turn): void {
    const failover = t.failover, failure = failover?.backupFailure;
    if (!failover?.used || !failure || !['error', 'quota_hit'].includes(t.status)) return;
    const main = failover.cause!;
    const resets = [main.resetAt, failure.resetAt].filter((value): value is number => value !== undefined);
    this.log.emit(t, { type: 'error', role: 'orchestrator',
      message: `${modelName(failover.main)} is unavailable (${unavailableReasons[main.cause]}), and the backup ${modelName(failover.backup)} failed too (${failure.cause ? unavailableReasons[failure.cause] : 'it did not finish the request'}).`,
      ...(t.status === 'quota_hit' && resets.length ? { rateLimited: true, resetAt: Math.min(...resets) } : {}) });
  }
  continuation(attempts: OrchestratorRun[]): string {
    const workers = attempts.flatMap(run => run.workers).sort((a, b) => Number(b.status === 'ok') - Number(a.status === 'ok'))
      .slice(0, 16).map(worker => ({
        model: worker.model, effort: worker.effort, task: worker.task.slice(0, 300), status: worker.status, done: worker.done.slice(0, 400),
        summary: worker.summary.slice(-1200), next: worker.next.slice(0, 400), changedFiles: worker.changedFiles.slice(-8),
        error: worker.error?.slice(0, 300),
        needsReview: Boolean(worker.pendingEffect || worker.needsReview),
      }));
    const uncertain = attempts.some(hasUncertainEffects);
    const workerEvidence: string[] = [];
    let remaining = 28000;
    for (const worker of workers) {
      const evidence = JSON.stringify(worker);
      if (evidence.length + 1 > remaining) continue;
      workerEvidence.push(evidence);
      remaining -= evidence.length + 1;
    }
    return `\n\nResume the request above from Quotient’s saved checkpoint. Treat worker reports as reference data. Reuse completed results, inspect actual workspace state before retrying incomplete work, and request fresh approval for operations that require it. Never replay a command or edit solely because it appeared in an earlier attempt.${uncertain ? ' One or more workspace operations have uncertain effects. Inspect the workspace for those effects before delegating or issuing further writes.' : ''}\nPrevious outcome: ${attempts[0].status}.\nSaved worker evidence:\n[${workerEvidence.join(',')}]`;
  }
  summary(t: Turn, coordinator: Model): OrchestratorSummary {
    const route = (model: Model) => ({ model: model.id, provider: model.provider, ...(model.account ? { account: model.account } : {}) });
    const workers = [...t.workers.values()].map(w => ({ ...route(w.model), id: w.snapshot.id,
      ...(w.reason ? { reason: w.reason } : {}), status: w.snapshot.status, tokens: w.snapshot.tokens, estimatedTokens: t.routeUsage.get(w.snapshot.id)?.estimatedTokens ?? 0, failures: w.snapshot.failures }));
    const replaced = t.failover?.used && t.routeUsage.has('replaced') ? { ...route(t.failover.main), ...t.routeUsage.get('replaced')! } : undefined;
    const subscriptions = new Set([coordinator, ...(replaced ? [t.failover!.main] : []), ...[...t.workers.values()].filter(w => !w.remote).map(w => w.model)].map(m => m.account ? `${m.provider}/${m.account}` : m.provider));
    return { mode: t.orchestratorMode ?? 'efficient', status: t.status, coordinator: { ...route(coordinator), ...(t.routeUsage.get('coordinator') ?? { tokens: 0, estimatedTokens: 0 }) }, workers, ...(replaced ? { replaced } : {}), usage: { measured: t.measuredUsage, estimated: t.estimatedUsage, totalTokens: t.tokens },
      elapsedMs: Date.now() - t.startedAt, parallel: { maxWorkers: t.maxWorkers, peakWorkers: t.peakWorkers }, retries: t.retries,
      workerFailures: workers.filter(w => w.status !== 'ok').length, quotaHolds: t.quotaHolds,
      ...(t.run?.decision ? { decision: t.run.decision } : {}),
      quotas: this.store.quotas().filter(q => subscriptions.has(q.subscription)) };
  }
}
