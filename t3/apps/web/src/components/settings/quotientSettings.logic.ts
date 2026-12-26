import type { QuotientSettingsValues } from "@t3tools/contracts";

export type DurationUnit = "seconds" | "minutes";

/** A field's uncommitted text. Durations keep the unit they were typed in. */
export interface QuotientDraft {
  readonly text: string;
  readonly unit?: DurationUnit;
}

type NumberSpec = {
  readonly kind: "integer" | "decimal" | "tokens" | "duration";
  readonly min: number;
  readonly max: number;
};

/** Ranges mirror QuotientSettingsValues; durations are stored in milliseconds. */
export const QUOTIENT_NUMBER_FIELDS = {
  approval_timeout_ms: { kind: "duration", min: 1000, max: 3_600_000 },
  max_workers: { kind: "integer", min: 1, max: 10 },
  worker_idle_timeout_ms: { kind: "duration", min: 1000, max: 3_600_000 },
  max_messages: { kind: "integer", min: 1, max: 100 },
  worker_cpus: { kind: "integer", min: 1, max: 64 },
  worker_memory_gb: { kind: "integer", min: 1, max: 256 },
  max_delegations: { kind: "integer", min: 0, max: 10 },
  max_tokens: { kind: "tokens", min: 100, max: 100_000_000 },
  max_tool_calls: { kind: "integer", min: 1, max: 1000 },
  timeout_ms: { kind: "duration", min: 1000, max: 3_600_000 },
  switch_percent: { kind: "decimal", min: 1, max: 100 },
  step_percent: { kind: "integer", min: 1, max: 100 },
  session_idle_timeout_ms: { kind: "duration", min: 1000, max: 3_600_000 },
  orchestrator_cpus: { kind: "integer", min: 1, max: 64 },
  orchestrator_memory_gb: { kind: "integer", min: 1, max: 256 },
} as const satisfies Record<string, NumberSpec>;

export type QuotientNumberFieldId = keyof typeof QUOTIENT_NUMBER_FIELDS;
export type QuotientFieldId =
  | QuotientNumberFieldId
  | "default_mode"
  | "parallel_enabled"
  | "auto_model_research"
  | "native_subagents"
  | "budget_thresholds";
export type QuotientDrafts = Partial<Record<QuotientFieldId, QuotientDraft>>;

type Values = QuotientSettingsValues;

export function readQuotientNumber(values: Values, id: QuotientNumberFieldId): number {
  switch (id) {
    case "approval_timeout_ms":
      return values.permissions.approval_timeout_ms;
    case "max_workers":
      return values.parallelism.max_workers;
    case "worker_idle_timeout_ms":
      return values.workers.idle_timeout_ms;
    case "max_messages":
      return values.workers.max_messages;
    case "worker_cpus":
      return values.workers.cpus;
    case "worker_memory_gb":
      return values.workers.memory_gb;
    case "max_delegations":
      return values.budget.max_delegations;
    case "max_tokens":
      return values.budget.max_tokens;
    case "max_tool_calls":
      return values.budget.max_tool_calls;
    case "timeout_ms":
      return values.budget.timeout_ms;
    case "switch_percent":
      return values.quota.switch_percent;
    case "step_percent":
      return values.quota.step_percent;
    case "session_idle_timeout_ms":
      return values.runtime.idle_timeout_ms;
    case "orchestrator_cpus":
      return values.runtime.cpus;
    case "orchestrator_memory_gb":
      return values.runtime.memory_gb;
  }
}

function writeQuotientField(values: Values, id: QuotientFieldId, value: unknown): Values {
  const { budget, quota, parallelism, workers, permissions, runtime } = values;
  const number = value as number;
  switch (id) {
    case "default_mode":
      return {
        ...values,
        permissions: {
          ...permissions,
          default_mode: value as Values["permissions"]["default_mode"],
        },
      };
    case "approval_timeout_ms":
      return { ...values, permissions: { ...permissions, approval_timeout_ms: number } };
    case "parallel_enabled":
      return { ...values, parallelism: { ...parallelism, enabled: value === "true" } };
    case "auto_model_research":
      return { ...values, auto_model_research: value === "true" };
    case "native_subagents":
      return { ...values, parallelism: { ...parallelism, native_subagents: value === "true" } };
    case "max_workers":
      return { ...values, parallelism: { ...parallelism, max_workers: number } };
    case "worker_idle_timeout_ms":
      return { ...values, workers: { ...workers, idle_timeout_ms: number } };
    case "max_messages":
      return { ...values, workers: { ...workers, max_messages: number } };
    case "worker_cpus":
      return { ...values, workers: { ...workers, cpus: number } };
    case "worker_memory_gb":
      return { ...values, workers: { ...workers, memory_gb: number } };
    case "max_delegations":
      return { ...values, budget: { ...budget, max_delegations: number } };
    case "max_tokens":
      return { ...values, budget: { ...budget, max_tokens: number } };
    case "max_tool_calls":
      return { ...values, budget: { ...budget, max_tool_calls: number } };
    case "timeout_ms":
      return { ...values, budget: { ...budget, timeout_ms: number } };
    case "switch_percent":
      return { ...values, quota: { ...quota, switch_percent: number } };
    case "step_percent":
      return { ...values, quota: { ...quota, step_percent: number } };
    case "budget_thresholds":
      return { ...values, quota: { ...quota, budget_thresholds: value as number[] } };
    case "session_idle_timeout_ms":
      return { ...values, runtime: { ...runtime, idle_timeout_ms: number } };
    case "orchestrator_cpus":
      return { ...values, runtime: { ...runtime, cpus: number } };
    case "orchestrator_memory_gb":
      return { ...values, runtime: { ...runtime, memory_gb: number } };
  }
}

/** Minutes only when the stored value is a whole number of them, so nothing gets rounded. */
export function durationUnit(ms: number): DurationUnit {
  return ms % 60_000 === 0 ? "minutes" : "seconds";
}

const unitMs = (unit: DurationUnit) => (unit === "minutes" ? 60_000 : 1000);

export function formatQuotientNumber(
  id: QuotientNumberFieldId,
  value: number,
  unit: DurationUnit = "seconds",
): string {
  const { kind } = QUOTIENT_NUMBER_FIELDS[id];
  if (kind === "duration") return String(value / unitMs(unit));
  return kind === "tokens" ? value.toLocaleString() : String(value);
}

// Digits with one consistent thousands separator, including the two-digit groups some locales use.
const GROUPED_INTEGER = /^\d{1,3}([ ,.'’_\u00a0\u202f])(?:\d{2,3}\1)*\d{3}$/;

export function parseTokenCount(text: string): number | null {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return GROUPED_INTEGER.test(trimmed) ? Number(trimmed.replace(/\D/g, "")) : null;
}

/** The stored value a draft stands for, or null when it is empty or out of range. */
export function parseQuotientNumber(
  id: QuotientNumberFieldId,
  draft: QuotientDraft,
): number | null {
  const { kind, min, max } = QUOTIENT_NUMBER_FIELDS[id];
  if (draft.text.trim() === "") return null;
  let value = kind === "tokens" ? parseTokenCount(draft.text) : Number(draft.text);
  if (value === null || !Number.isFinite(value)) return null;
  if (kind === "duration") value = Math.round(value * unitMs(draft.unit ?? "seconds"));
  if (kind === "integer" && !Number.isInteger(value)) return null;
  return value >= min && value <= max ? value : null;
}

export function parseBudgetThresholds(text: string): number[] | null {
  const values = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  const valid =
    values.length <= 5 &&
    values.every((value) => Number.isInteger(value) && value >= 1 && value <= 99);
  return valid ? values : null;
}

/** Puts every valid draft over the saved values; invalid fields keep what is saved. */
export function applyQuotientDrafts(saved: Values, drafts: QuotientDrafts) {
  let values = saved;
  const invalid = new Set<QuotientFieldId>();
  const applied: QuotientDrafts = {};
  for (const [key, draft] of Object.entries(drafts) as Array<[QuotientFieldId, QuotientDraft]>) {
    const value =
      key === "budget_thresholds"
        ? parseBudgetThresholds(draft.text)
        : key in QUOTIENT_NUMBER_FIELDS
          ? parseQuotientNumber(key as QuotientNumberFieldId, draft)
          : draft.text;
    if (value === null) {
      invalid.add(key);
      continue;
    }
    values = writeQuotientField(values, key, value);
    applied[key] = draft;
  }
  return { values, invalid, applied };
}

/** Drops the drafts a save stored, keeping invalid ones and edits made while it ran. */
export function settleQuotientDrafts(current: QuotientDrafts, sent: QuotientDrafts) {
  return Object.fromEntries(
    Object.entries(current).filter(([key, draft]) => sent[key as QuotientFieldId] !== draft),
  ) as QuotientDrafts;
}
