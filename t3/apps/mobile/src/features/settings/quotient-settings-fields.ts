import type { QuotientSettingsValues } from "@t3tools/contracts";

type Values = QuotientSettingsValues;
export type Mode = Values["permissions"]["default_mode"];
export type FieldUnit = "count" | "tokens" | "percent" | "seconds" | "minutes";

interface NumberField {
  readonly unit: FieldUnit;
  /** Bounds in stored units, matching the contract's schema. */
  readonly min: number;
  readonly max: number;
  readonly get: (values: Values) => number;
  readonly set: (values: Values, value: number) => Values;
}

// The sections with numbers in them: the other keys are single switches.
function field<S extends Exclude<keyof Values, "auto_model_research">>(
  section: S,
  name: keyof Values[S],
  unit: FieldUnit,
  min: number,
  max: number,
): NumberField {
  return {
    unit,
    min,
    max,
    get: (values) => values[section][name] as number,
    set: (values, value) => ({ ...values, [section]: { ...values[section], [name]: value } }),
  };
}

export const NUMBER_FIELDS = {
  approval: field("permissions", "approval_timeout_ms", "seconds", 1000, 3_600_000),
  workers: field("parallelism", "max_workers", "count", 1, 10),
  delegations: field("budget", "max_delegations", "count", 0, 10),
  tokens: field("budget", "max_tokens", "tokens", 100, 100_000_000),
  tools: field("budget", "max_tool_calls", "count", 1, 1000),
  turnTimeout: field("budget", "timeout_ms", "minutes", 1000, 3_600_000),
  switch: field("quota", "switch_percent", "percent", 1, 100),
  step: field("quota", "step_percent", "count", 1, 100),
  workerIdle: field("workers", "idle_timeout_ms", "minutes", 1000, 3_600_000),
  messages: field("workers", "max_messages", "count", 1, 100),
  workerCpus: field("workers", "cpus", "count", 1, 64),
  workerMemory: field("workers", "memory_gb", "count", 1, 256),
  sessionIdle: field("runtime", "idle_timeout_ms", "minutes", 1000, 3_600_000),
  orchestratorCpus: field("runtime", "cpus", "count", 1, 64),
  orchestratorMemory: field("runtime", "memory_gb", "count", 1, 256),
};
export type NumberKey = keyof typeof NUMBER_FIELDS;

const MS_PER: Partial<Record<FieldUnit, number>> = { seconds: 1000, minutes: 60_000 };

/** The text shown for a stored value. Durations keep enough decimals to parse back exactly. */
export function formatNumberField(key: NumberKey, value: number, grouped: boolean): string {
  const { unit } = NUMBER_FIELDS[key];
  if (unit === "tokens" && grouped) return value.toLocaleString();
  const scale = MS_PER[unit];
  if (scale === undefined) return String(value);
  for (let decimals = 0; decimals < 6; decimals++) {
    const shown = Number((value / scale).toFixed(decimals));
    if (Math.round(shown * scale) === value) return String(shown);
  }
  return String(value / scale);
}

/** The stored value for typed text, or null when it cannot be read or is out of range. */
export function parseNumberField(key: NumberKey, text: string): number | null {
  const { unit, min, max } = NUMBER_FIELDS[key];
  const trimmed = text.trim();
  let parsed: number;
  if (unit === "tokens") {
    // Separators count only between groups of three, so "1,5" is never read as 15.
    if (!/^(\d+|\d{1,3}([\s,.'’_]\d{3})+)$/.test(trimmed)) return null;
    parsed = Number(trimmed.replace(/\D/g, ""));
  } else if (unit === "count") {
    if (!/^\d+$/.test(trimmed)) return null;
    parsed = Number(trimmed);
  } else {
    if (!/^(\d+([.,]\d*)?|[.,]\d+)$/.test(trimmed)) return null;
    const number = Number(trimmed.replace(",", "."));
    const scale = MS_PER[unit];
    parsed = scale === undefined ? number : Math.round(number * scale);
  }
  return parsed >= min && parsed <= max ? parsed : null;
}

export function parseThresholds(text: string): number[] | null {
  const values = text
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map(Number);
  return values.length <= 5 &&
    values.every((value) => Number.isInteger(value) && value >= 1 && value <= 99)
    ? values
    : null;
}

/** Edits not yet saved; typed fields keep their text so an invalid one stays on screen. */
export type SettingsChanges = Readonly<
  Partial<
    Record<NumberKey | "thresholds", string> & {
      mode: Mode;
      parallel: boolean;
      subagents: boolean;
      auto_model_research: boolean;
    }
  >
>;

/** The saved values with every valid change applied, and which changes those were. */
export function applySettingsChanges(saved: Values, changes: SettingsChanges) {
  let values = saved;
  const included: Record<string, unknown> = {};
  for (const [key, change] of Object.entries(changes)) {
    if (key === "mode") {
      values = {
        ...values,
        permissions: { ...values.permissions, default_mode: change as Mode },
      };
    } else if (key === "parallel" || key === "subagents") {
      const name = key === "parallel" ? "enabled" : "native_subagents";
      values = { ...values, parallelism: { ...values.parallelism, [name]: change } };
    } else if (key === "auto_model_research") {
      values = { ...values, auto_model_research: change === true };
    } else if (key === "thresholds") {
      const parsed = parseThresholds(change as string);
      if (parsed === null) continue;
      values = { ...values, quota: { ...values.quota, budget_thresholds: parsed } };
    } else {
      const parsed = parseNumberField(key as NumberKey, change as string);
      if (parsed === null) continue;
      values = NUMBER_FIELDS[key as NumberKey].set(values, parsed);
    }
    included[key] = change;
  }
  return { values, included: included as SettingsChanges };
}

/** Clears the changes a save carried, keeping any edited again while it was in flight. */
export function withoutSaved(current: SettingsChanges, sent: SettingsChanges): SettingsChanges {
  return Object.fromEntries(
    Object.entries(current).filter(([key, change]) => sent[key as keyof SettingsChanges] !== change),
  );
}
