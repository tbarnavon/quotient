import type { Model } from '../config.js';
import { modelKeyOf, modelKeyString } from '../cheat-sheet.js';
import { quotaRates } from '../quota-rates.js';
import { notCompared, type EvaluationCostFactor, type Store } from '../store.js';
import { budgetUsage } from '../types.js';

/** Finished worker tasks a model needs of one task type before it is compared. */
export const measuredTaskMinimum = 5;
/** Real tasks are not identical, so they may only move a hand-set cost this far either way. */
const limits = [0.5, 2] as const;
const days = 30 * 86_400_000;

type Task = { cli: string; account: string; model: string; taskType: string; input: number; output: number; cacheRead: number; cacheWrite: number; estimated: number; credits: number | null };
type Basis = 'measured_quota' | 'measured_credits' | 'measured_tokens';
type Cell = Map<string, number[]>;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const add = (groups: Map<string, Map<string, Cell>>, group: string, taskType: string, model: string, value: number) => {
  const types = groups.get(group) ?? new Map<string, Cell>(), cell: Cell = types.get(taskType) ?? new Map();
  cell.set(model, [...cell.get(model) ?? [], value]);
  types.set(taskType, cell); groups.set(group, types);
};

/**
 * Factors for hand-set relative costs from worker tasks that really finished. Models are compared only on the
 * same task type, and only in a unit both share: credits or quota percent within one subscription, else tokens
 * within one provider. Percentages of different subscriptions are never compared.
 */
export function taskCostFactors(store: Store, models: readonly Model[], now = Date.now()): Map<string, EvaluationCostFactor> {
  const configured = new Map<string, number>();
  for (const model of models) if (!configured.has(modelKeyString(modelKeyOf(model)))) configured.set(modelKeyString(modelKeyOf(model)), model.relative_cost);
  const tasks = store.db.prepare(`SELECT v.cli,v.account,v.model,v.task_type AS taskType,SUM(c.input_tokens) AS input,SUM(c.output_tokens) AS output,
      SUM(c.cache_read_tokens) AS cacheRead,SUM(c.cache_write_tokens) AS cacheWrite,MAX(c.estimated) AS estimated,SUM(c.credits) AS credits
    FROM conversations v JOIN calls c ON c.conversation_id=v.id WHERE v.role='worker' AND v.status='ok' AND v.created_at>=? AND ${notCompared} GROUP BY v.id`)
    .all(now - days) as Task[];
  const rates = quotaRates(store, now - days, now).filter(rate => rate.confidence !== 'low');
  const factors = new Map<string, EvaluationCostFactor>();
  /** Compares the models of each group, one task type at a time; a model keeps the first basis that covers it. */
  const compare = (groups: Map<string, Map<string, Cell>>, basis: Basis) => {
    const found = new Map<string, { sum: number; weight: number }>();
    for (const types of groups.values()) for (const cell of types.values()) {
      const compared = [...cell].filter(([key, values]) => configured.has(key) && values.length >= measuredTaskMinimum && median(values) > 0);
      if (compared.length < 2) continue;
      const average = mean(compared.map(([, values]) => median(values)));
      // Credits and quota percent include each model's price, so they replace the hand-set ratios, on the hand-set
      // scale. Tokens say nothing about price, so they only scale each model's own hand-set cost.
      const scale = mean(compared.map(([key]) => configured.get(key)!));
      for (const [key, values] of compared) {
        const ratio = median(values) / average;
        const factor = basis === 'measured_tokens' ? ratio : ratio * scale / configured.get(key)!;
        const entry = found.get(key) ?? { sum: 0, weight: 0 };
        entry.sum += factor * values.length; entry.weight += values.length; found.set(key, entry);
      }
    }
    for (const [key, { sum, weight }] of found) if (!factors.has(key)) {
      factors.set(key, { factor: Math.min(limits[1], Math.max(limits[0], sum / weight)), cases: weight, basis });
    }
  };
  const credits = new Map<string, Map<string, Cell>>(), quota = new Map<string, Map<string, Cell>>(), tokens = new Map<string, Map<string, Cell>>();
  for (const task of tasks) {
    const key = modelKeyString({ provider: task.cli, model: task.model });
    const subscription = task.account === 'default' ? task.cli : `${task.cli}/${task.account}`;
    if (task.credits !== null) add(credits, subscription, task.taskType, key, task.credits);
    if (task.estimated) continue;
    add(tokens, task.cli, task.taskType, key, budgetUsage({ ...task, estimated: false }, task.model));
    const raw = task.input + task.output + task.cacheRead + task.cacheWrite;
    for (const rate of rates) if (rate.subscription === subscription && rate.model === task.model) {
      add(quota, `${subscription} ${rate.window}`, task.taskType, key, raw * rate.percentPerMillion / 1e6);
    }
  }
  compare(credits, 'measured_credits');
  compare(quota, 'measured_quota');
  compare(tokens, 'measured_tokens');
  return factors;
}
