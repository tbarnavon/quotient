import type { Effort, OrchestratorMode } from './types.js';

export const resumeOrchestratorRun = 'Continue where you left off.';
export class OrchestratorRunInterrupted extends Error {}

export type RunWorker = {
  id: string;
  model: string;
  task: string;
  reason?: string;
  /** Reasoning effort the worker was started with. */
  effort?: Effort;
  status: string;
  step: string;
  done: string;
  next: string;
  summary: string;
  error?: string;
  changedFiles: string[];
  pendingEffect?: string;
  sandboxUsed?: boolean;
  needsReview?: boolean;
  resetAt?: number;
  /** For a worker on another environment: where it runs, and when that one was last heard from. */
  remote?: { address: string; seen: number };
};

export type OrchestratorRun = {
  id: string;
  rootId: string;
  resumedFrom?: string;
  mode: OrchestratorMode;
  coordinator: string;
  /** Set when the backup orchestrator runs this prompt: the line that says why. */
  switched?: string;
  status: string;
  workers: RunWorker[];
  approvals: { id: string; kind: string; workerId?: string; status: string }[];
  quotaBlocks?: { model: string; resetAt?: number }[];
  resetAt?: number;
  decision?: string;
  pendingEffect?: string;
  sandboxUsed?: boolean;
  needsReview?: boolean;
  resumedWithUncertainEffects?: boolean;
};

export function interruptedRun(run: OrchestratorRun): OrchestratorRun {
  return {
    ...run, status: 'interrupted',
    workers: run.workers.map(worker => ['queued', 'running'].includes(worker.status)
      ? { ...worker, status: 'interrupted' } : worker),
    approvals: run.approvals.map(approval => approval.status === 'pending'
      ? { ...approval, status: 'interrupted' } : approval),
  };
}

export function formatOrchestratorRun(run: OrchestratorRun): string {
  const status = (value: string) => value === 'ok' ? 'completed'
    : value === 'quota_hit' ? 'waiting for quota' : value.replace(/[_:]/g, ' ');
  const reset = (at?: number) => at ? ` · reset ${new Date(at).toISOString()}` : '';
  const lines = [
    `${run.mode === 'fast' ? 'Fast' : 'Efficient'} · ${run.coordinator} · ${status(run.status)}${reset(run.resetAt)}`,
  ];
  if (run.switched) lines.push(run.switched);
  if (run.resumedFrom) lines.push('Continuing from saved progress.');
  if (run.resumedWithUncertainEffects) lines.push('The previous attempt had uncertain workspace effects. Check the workspace before repeating work.');
  if (run.decision) lines.push(run.decision);
  for (const block of run.quotaBlocks?.slice(-8) ?? []) {
    lines.push(`- ${block.model} · quota blocked${reset(block.resetAt)}`);
  }
  const workers = run.workers.slice(-12);
  if (workers.length < run.workers.length) lines.push(`${run.workers.length - workers.length} earlier workers are recorded in the run history.`);
  for (const worker of workers) {
    const approval = run.approvals.some(item => item.workerId === worker.id && item.status === 'pending');
    lines.push(`- ${worker.model} · ${approval ? 'waiting for approval' : status(worker.status)}${reset(worker.resetAt)} · ${worker.task.slice(0, 150)}`);
    if (worker.status === 'running' && worker.step) lines.push(`  ${worker.step.slice(0, 120)}`);
    if (worker.done) lines.push(`  Done: ${worker.done.slice(0, 200)}`);
    if (worker.next && worker.status !== 'ok') lines.push(`  Next: ${worker.next.slice(0, 200)}`);
    if (worker.summary && worker.status !== 'running') lines.push(`  ${worker.summary.slice(-240)}`);
    if (worker.error && worker.status !== 'running') lines.push(`  ${worker.error.slice(0, 240)}`);
    if (worker.pendingEffect || worker.needsReview) lines.push('  Check workspace changes before repeating this work.');
  }
  for (const approval of run.approvals.filter(item => !item.workerId || item.status !== 'pending')) {
    lines.push(`- ${approval.kind === 'budget' ? 'Budget' : 'Tool'} approval · ${status(approval.status)}`);
  }
  if (run.pendingEffect || run.needsReview) lines.push('Check the coordinator’s workspace changes before repeating its work.');
  if (run.status === 'interrupted' || (run.status === 'quota_hit' && !run.resetAt)) {
    lines.push(`To resume, send “${resumeOrchestratorRun}”`);
  }
  return lines.join('\n');
}

export function hasUncertainEffects(run: OrchestratorRun): boolean {
  return Boolean(run.pendingEffect || run.needsReview ||
    run.workers.some(worker => worker.pendingEffect || worker.needsReview));
}

export function orchestratorRunActivity(run: OrchestratorRun) {
  return { id: run.id, status: run.status, text: formatOrchestratorRun(run) };
}
