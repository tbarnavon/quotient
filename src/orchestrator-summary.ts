import { totalUsage, type OrchestratorSummary } from './types.js';

function modelLabel(model: { model: string; provider: string; account?: string }): string {
  return `${model.model} (${model.provider} / ${model.account ?? 'default'})`;
}

function tokens(total: number, estimated: number): string {
  return `${total.toLocaleString('en-US')} tokens${estimated ? ` (${estimated.toLocaleString('en-US')} estimated)` : ''}`;
}

export function formatOrchestratorSummary(summary: OrchestratorSummary): string {
  const coordinator = summary.coordinator;
  const elapsed = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(summary.elapsedMs / 1000);
  const status = summary.status === 'ok' ? 'completed' : summary.status.replaceAll('_', ' ');
  const lines = [
    `Mode: ${summary.mode === 'fast' ? 'Fast' : 'Efficient'} · ${status}`,
    `Coordinator: ${modelLabel(coordinator)} · ${tokens(coordinator.tokens, coordinator.estimatedTokens)}`,
    ...(summary.replaced ? [`Unavailable coordinator: ${modelLabel(summary.replaced)} · ${tokens(summary.replaced.tokens, summary.replaced.estimatedTokens)}`] : []),
    `Total usage: ${tokens(summary.usage.totalTokens, totalUsage(summary.usage.estimated))}`,
    `Elapsed: ${elapsed}s`,
  ];

  if (summary.workers.length) {
    lines.push(`Peak concurrent workers: ${summary.parallel.peakWorkers} of ${summary.parallel.maxWorkers}`);
    lines.push('', 'Workers');
    for (const worker of summary.workers) {
      const reason = worker.reason?.replace(/\s+/g, ' ').trim();
      lines.push(`- ${modelLabel(worker)} · ${worker.status === 'ok' ? 'completed' : worker.status.replace(/[_:]/g, ' ')} · ${tokens(worker.tokens, worker.estimatedTokens)}`);
      if (reason) lines.push(`  Reason: ${reason}`);
    }
  }
  if (summary.retries) lines.push(`Repeated tool failures: ${summary.retries}`);
  if (summary.workerFailures) lines.push(`Workers ending unsuccessfully: ${summary.workerFailures}`);
  if (summary.quotaHolds) lines.push(`Quota holds: ${summary.quotaHolds}`);
  if (summary.decision) lines.push(`Quota decision: ${summary.decision}`);
  const quotas = summary.quotas.filter(quota => quota.source !== 'expired' &&
    (quota.limited || quota.percent !== null || quota.resetsAt !== null));
  if (quotas.length) {
    lines.push('', 'Quota observations');
    for (const quota of quotas) {
      const reset = quota.resetsAt !== null && Number.isFinite(quota.resetsAt) && Math.abs(quota.resetsAt) <= 8.64e15
        ? ` · resets ${new Date(quota.resetsAt).toISOString()}` : '';
      const used = quota.percent === null ? '' : ` · ${Number(quota.percent.toFixed(1))}% used`;
      lines.push(`- ${quota.subscription} · ${quota.window.replaceAll('_', ' ')}${quota.limited ? ' · limited' : ''}${used}${reset}`);
    }
  }
  return lines.join('\n');
}
