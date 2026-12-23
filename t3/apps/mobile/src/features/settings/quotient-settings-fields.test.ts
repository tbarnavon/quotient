import { QuotientSettingsValues } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applySettingsChanges,
  formatNumberField,
  NUMBER_FIELDS,
  parseNumberField,
  withoutSaved,
  type NumberKey,
} from "./quotient-settings-fields";

const saved: QuotientSettingsValues = {
  budget: { max_tokens: 200_000, max_delegations: 3, timeout_ms: 600_000, max_tool_calls: 50 },
  quota: { step_percent: 10, switch_percent: 90, budget_thresholds: [50, 80] },
  parallelism: { enabled: true, max_workers: 3, native_subagents: false },
  workers: { idle_timeout_ms: 100_000, max_messages: 10, cpus: 1, memory_gb: 1 },
  permissions: { default_mode: "supervised", approval_timeout_ms: 120_000 },
  runtime: { idle_timeout_ms: 1_800_000, cpus: 1, memory_gb: 1 },
};
const isValid = Schema.is(QuotientSettingsValues);

describe("quotient settings fields", () => {
  it("saves the optional automatic research setting", () => {
    expect(isValid(saved)).toBe(true);
    const { values, included } = applySettingsChanges(saved, { auto_model_research: true });
    expect(values.auto_model_research).toBe(true);
    expect(included).toEqual({ auto_model_research: true });
    expect(applySettingsChanges(values, { auto_model_research: false }).values.auto_model_research).toBe(false);
  });

  it("keeps each field's bounds equal to the schema's", () => {
    for (const key of Object.keys(NUMBER_FIELDS) as NumberKey[]) {
      const { min, max, set } = NUMBER_FIELDS[key];
      expect([key, isValid(set(saved, min)), isValid(set(saved, max))]).toEqual([key, true, true]);
      expect([key, isValid(set(saved, min - 1)), isValid(set(saved, max + 1))]).toEqual([
        key,
        false,
        false,
      ]);
    }
  });

  it("round-trips durations that are not whole minutes", () => {
    for (const ms of [1000, 1001, 90_000, 100_000, 3_599_999, 3_600_000]) {
      expect(parseNumberField("turnTimeout", formatNumberField("turnTimeout", ms, false))).toBe(ms);
    }
    expect(formatNumberField("turnTimeout", 90_000, false)).toBe("1.5");
    expect(parseNumberField("turnTimeout", "1,5")).toBe(90_000);
  });

  it("reads grouped token counts as whole numbers, never as decimals", () => {
    for (const text of ["200000", "200,000", "200.000", "200 000", "200\u202f000"]) {
      expect(parseNumberField("tokens", text)).toBe(200_000);
    }
    expect(parseNumberField("tokens", "1,5")).toBeNull();
    expect(parseNumberField("tokens", "1000,5")).toBeNull();
  });

  it("saves valid changes over saved values and leaves invalid drafts out", () => {
    const { values, included } = applySettingsChanges(saved, {
      workers: "99",
      tokens: "5,000",
      parallel: false,
    });
    expect(values.parallelism).toEqual({ ...saved.parallelism, enabled: false });
    expect(values.budget.max_tokens).toBe(5000);
    expect(included).toEqual({ tokens: "5,000", parallel: false });
  });

  it("keeps changes edited again while a save was in flight", () => {
    expect(
      withoutSaved({ tools: "7", step: "20", workers: "99" }, { tools: "7", step: "2" }),
    ).toEqual({ step: "20", workers: "99" });
  });
});
