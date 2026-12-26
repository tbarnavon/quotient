import { HttpError } from '../http.js';
import { quotaRates } from '../quota-rates.js';
import { Store } from '../store.js';

/** A conversation this long is read again with every message. */
export const expensiveContextTokens = 150_000;
/** Estimated share of one quota window, in percent, after which a chat counts as expensive. */
export const expensiveQuotaPercent = 20;
const rateDays = 30 * 86_400_000;

/** What one chat used, by model and account, and how much of each quota window that is estimated to be. */
export function chatUsage(store: Store, chatId: string, now = Date.now()) {
  const chat = store.chat(chatId);
  if (!chat) throw new HttpError(404, 'Unknown chat');
  const rows = store.db.prepare(`SELECT v.cli AS provider,v.account,v.model,COUNT(*) AS calls,SUM(c.input_tokens) AS input,SUM(c.output_tokens) AS output,
      SUM(c.cache_read_tokens) AS cacheRead,SUM(c.cache_write_tokens) AS cacheWrite,SUM(c.credits) AS credits,
      SUM(CASE WHEN c.estimated=1 THEN c.input_tokens+c.output_tokens+c.cache_read_tokens+c.cache_write_tokens ELSE 0 END) AS estimatedTokens
    FROM calls c JOIN conversations v ON v.id=c.conversation_id JOIN prompts p ON p.id=v.prompt_id
    WHERE p.chat_id=? GROUP BY v.cli,v.account,v.model ORDER BY v.cli,v.account,v.model`).all(chatId) as {
      provider: string; account: string; model: string; calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; credits: number | null; estimatedTokens: number;
    }[];
  const byModel = rows.map(row => ({ ...row, total: row.input + row.output + row.cacheRead + row.cacheWrite }));
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, estimatedTokens: 0 };
  for (const row of byModel) for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += row[key];
  const windows = new Map<string, { subscription: string; window: string; percent: number; coveredTokens: number; totalTokens: number; confidence: 'low' | 'medium' | 'high' }>();
  const rank = { low: 0, medium: 1, high: 2 };
  for (const rate of quotaRates(store, now - rateDays, now)) {
    const mine = byModel.filter(row => (row.account === 'default' ? row.provider : `${row.provider}/${row.account}`) === rate.subscription);
    const used = mine.find(row => row.model === rate.model)?.total ?? 0;
    if (!used) continue;
    const key = `${rate.subscription} ${rate.window}`;
    const entry = windows.get(key) ?? { subscription: rate.subscription, window: rate.window, percent: 0, coveredTokens: 0, totalTokens: mine.reduce((sum, row) => sum + row.total, 0), confidence: rate.confidence };
    entry.percent += used * rate.percentPerMillion / 1e6;
    entry.coveredTokens += used;
    if (rank[rate.confidence] < rank[entry.confidence]) entry.confidence = rate.confidence;
    windows.set(key, entry);
  }
  const quota = [...windows.values()];
  const cached = store.cacheState(chatId);
  const contextTokens = cached && cached.session === chat.session_id && cached.context ? cached.context : null;
  const reasons = [
    ...(contextTokens !== null && contextTokens >= expensiveContextTokens ? [`Each message rereads about ${Math.round(contextTokens / 1000)}k tokens`] : []),
    ...quota.filter(entry => entry.percent >= expensiveQuotaPercent).map(entry => `About ${Math.round(entry.percent)}% of the ${entry.subscription} ${entry.window} window`),
  ];
  return { chatId, totals, byModel, quota, contextTokens, expensive: reasons.length > 0, reasons };
}
