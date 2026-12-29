import type { Config, Model } from './config.js';
import { memoryKey } from './memory.js';
import { quotaRates } from './quota-rates.js';
import { quotaForecasts } from './quota-forecast.js';
import type { Store } from './store.js';
import { orchestratorModes, type OrchestratorMode, type Quota } from './types.js';

type TokenTotals = { measuredTokens: number; estimatedTokens: number };
type ModeTotals = TokenTotals & {
  mode: OrchestratorMode; runs: number; completed: number; failed: number;
  cancelled: number; elapsedSamples: number; averageElapsedMs: number | null;
};
type Subscription = TokenTotals & {
  provider: string; account: string; credits: number | null; windows: Omit<Quota, 'subscription'>[];
};
export const usageDayMs = 86_400_000;

/**
 * Recorded tokens for T3's Usage page, which prices them and assigns days in the reader's time zone.
 * Every zone's midnight falls on a quarter hour, so a group never spans two days. Estimated calls are
 * included. `source` names this database, so clients that reach one core twice count it once.
 */
export function usageRecords(store: Store, from: number, to: number) {
  const source = store.db.prepare('SELECT id FROM prompts ORDER BY rowid LIMIT 1').get()?.id ?? 'empty';
  const records = store.db.prepare(`
    SELECT v.cli AS provider, v.model, p.chat_id AS session, MAX(c.ts) AS ts, SUM(c.input_tokens) AS input,
      SUM(c.output_tokens) AS output, SUM(c.cache_read_tokens) AS cacheRead, SUM(c.cache_write_tokens) AS cacheWrite
    FROM calls c JOIN conversations v ON v.id = c.conversation_id JOIN prompts p ON p.id = v.prompt_id
    WHERE c.ts >= ? AND c.ts < ? AND c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens > 0
    GROUP BY c.ts / 900000, v.cli, v.model, p.chat_id ORDER BY ts
  `).all(from, to);
  return { source, records };
}

export type WorkspaceUsage = {
  /** Null for every chat without a project. */
  workspace: string | null;
  /** The repository of a git worktree, only where the repository itself confirms the link. */
  repository: string | null;
  provider: string; input: number; output: number; cacheRead: number; cacheWrite: number;
};

/**
 * Recorded tokens of each workspace and provider, workers included, for the Usage page's project list.
 * T3 knows the projects and their names; only the core knows which folders are scratch space.
 */
export async function projectUsage(store: Store, config: Config, from: number, to: number) {
  const source = store.db.prepare('SELECT id FROM prompts ORDER BY rowid LIMIT 1').get()?.id ?? 'empty';
  const totals = store.db.prepare(`
    SELECT CASE WHEN ch.workspace_kind = 'scratch' THEN NULL ELSE ch.workspace END AS workspace, v.cli AS provider,
      SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output,
      SUM(c.cache_read_tokens) AS cacheRead, SUM(c.cache_write_tokens) AS cacheWrite
    FROM calls c JOIN conversations v ON v.id = c.conversation_id JOIN prompts p ON p.id = v.prompt_id
      JOIN chats ch ON ch.id = p.chat_id
    WHERE c.ts >= ? AND c.ts < ? AND c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens > 0
    GROUP BY 1, v.cli ORDER BY 1, v.cli
  `).all(from, to) as Omit<WorkspaceUsage, 'repository'>[];
  const keys = new Map<string, string>();
  const rows = new Map<string, WorkspaceUsage>();
  for (const total of totals) {
    let { workspace } = total, repository: string | null = null;
    if (workspace !== null) {
      let key = keys.get(workspace);
      if (key === undefined) keys.set(workspace, key = await memoryKey(workspace, config));
      // Chats recorded before scratch chats were marked are known by their folder.
      if (key === 'scratch') workspace = null;
      else if (key !== workspace) repository = key;
    }
    const id = JSON.stringify([workspace, total.provider]);
    const row = rows.get(id);
    if (!row) rows.set(id, { ...total, workspace, repository });
    else {
      row.input += total.input; row.output += total.output;
      row.cacheRead += total.cacheRead; row.cacheWrite += total.cacheWrite;
    }
  }
  return { source, rows: [...rows.values()] };
}

export function usageDashboard(store: Store, models: readonly Model[], from: number, to: number, now = Date.now(), emails: ReadonlyMap<string, string> = new Map()) {
  const rows = store.db.prepare(`
    WITH attempts AS MATERIALIZED (
      SELECT p.id, p.status,
        COALESCE(json_extract(r.payload,'$.mode'), json_extract(e.payload,'$.summary.mode')) AS mode,
        COALESCE(json_extract(e.payload,'$.summary.elapsedMs'), r.finished_at - p.ts) AS elapsed
      FROM prompts p
      LEFT JOIN orchestrator_runs r ON r.prompt_id = p.id
      LEFT JOIN events e ON e.id = (
        SELECT id FROM events
        WHERE prompt_id = p.id AND json_extract(payload,'$.type') = 'orchestrator_summary'
        ORDER BY id DESC LIMIT 1
      )
      WHERE p.ts >= ? AND p.ts < ? AND p.status != 'running'
    ), calls_per_attempt AS (
      SELECT a.id, SUM(CASE WHEN c.estimated=0 THEN c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens ELSE 0 END) AS measured,
        SUM(CASE WHEN c.estimated=1 THEN c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens ELSE 0 END) AS estimated
      FROM attempts a JOIN conversations v ON v.prompt_id = a.id JOIN calls c ON c.conversation_id = v.id
      WHERE a.mode IN ('efficient', 'fast')
      GROUP BY a.id
    )
    SELECT a.mode, COUNT(*) AS runs, SUM(a.status='ok') AS completed,
      SUM(a.status NOT IN ('ok','cancelled')) AS failed, SUM(a.status='cancelled') AS cancelled,
      COUNT(CASE WHEN a.elapsed >= 0 THEN 1 END) AS elapsedSamples,
      AVG(CASE WHEN a.elapsed >= 0 THEN a.elapsed END) AS averageElapsedMs,
      COALESCE(SUM(c.measured), 0) AS measuredTokens, COALESCE(SUM(c.estimated), 0) AS estimatedTokens
    FROM attempts a LEFT JOIN calls_per_attempt c ON c.id = a.id
    WHERE a.mode IN ('efficient', 'fast')
    GROUP BY a.mode
  `).all(from, to) as ModeTotals[];
  const modes = orchestratorModes.map(mode => ({
    mode, runs: 0, completed: 0, failed: 0, cancelled: 0, elapsedSamples: 0, averageElapsedMs: null,
    measuredTokens: 0, estimatedTokens: 0,
    ...rows.find(row => row.mode === mode),
  }));

  const subscriptions = new Map<string, Subscription>();
  const accountFor = (provider: string, account: string) => {
    const key = JSON.stringify([provider, account]);
    let subscription = subscriptions.get(key);
    if (!subscription) {
      subscription = { provider, account, windows: [], credits: null, measuredTokens: 0, estimatedTokens: 0 };
      subscriptions.set(key, subscription);
    }
    return subscription;
  };
  for (const model of models) accountFor(model.provider, model.account ?? 'default');
  for (const { subscription, ...window } of store.quotas(now)) {
    const slash = subscription.indexOf('/');
    const provider = slash < 0 ? subscription : subscription.slice(0, slash);
    const account = slash < 0 ? 'default' : subscription.slice(slash + 1);
    if (window.window === 'unknown' && ['recovered', 'expired'].includes(window.source)) continue;
    accountFor(provider, account).windows.push(window);
  }
  const totals = store.db.prepare(`
    SELECT v.cli AS provider, v.account,
      SUM(CASE WHEN c.estimated=0 THEN c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens ELSE 0 END) AS measuredTokens,
      SUM(CASE WHEN c.estimated=1 THEN c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens ELSE 0 END) AS estimatedTokens,
      SUM(c.credits) AS credits
    FROM calls c JOIN conversations v ON v.id = c.conversation_id
    WHERE c.ts >= ? AND c.ts < ? GROUP BY v.cli, v.account
  `).all(from, to) as (TokenTotals & { provider: string; account: string; credits: number | null })[];
  for (const { provider, account, credits, measuredTokens, estimatedTokens } of totals) {
    Object.assign(accountFor(provider, account), { credits, measuredTokens, estimatedTokens });
  }
  return {
    period: { from, to }, modes, emails: Object.fromEntries(emails),
    // A short selection rarely holds enough evidence, so rates always cover at least 30 days.
    quotaRates: quotaRates(store, Math.min(from, to - 30 * usageDayMs), to),
    quotaForecasts: quotaForecasts(store, now),
    subscriptions: [...subscriptions.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.account.localeCompare(b.account)),
  };
}
