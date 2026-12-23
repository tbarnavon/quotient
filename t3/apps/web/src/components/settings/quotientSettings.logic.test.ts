import { QuotientSettingsValues } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applyQuotientDrafts,
  durationUnit,
  formatQuotientNumber,
  parseQuotientNumber,
  parseTokenCount,
  QUOTIENT_NUMBER_FIELDS,
  settleQuotientDrafts,
  type QuotientNumberFieldId,
} from "./quotientSettings.logic";

const saved: QuotientSettingsValues = {
  budget: { max_tokens: 100_000, max_delegations: 3, timeout_ms: 600_000, max_tool_calls: 50 },
  quota: { step_percent: 10, switch_percent: 90, budget_thresholds: [50, 80] },
  parallelism: { enabled: true, max_workers: 3, native_subagents: false },
  workers: { idle_timeout_ms: 90_500, max_messages: 10, cpus: 1, memory_gb: 1 },
  permissions: { default_mode: "supervised", approval_timeout_ms: 120_000 },
  runtime: { idle_timeout_ms: 1_800_000, cpus: 1, memory_gb: 1 },
};

describe("Quotient settings drafts", () => {
  it("saves the optional automatic research setting", () => {
    expect(Schema.is(QuotientSettingsValues)(saved)).toBe(true);
    const enabled = applyQuotientDrafts(saved, { auto_model_research: { text: "true" } }).values;
    expect(enabled.auto_model_research).toBe(true);
    expect(applyQuotientDrafts(enabled, { auto_model_research: { text: "false" } }).values.auto_model_research).toBe(false);
  });

  it("saves valid fields with the saved value for invalid ones", () => {
    const result = applyQuotientDrafts(saved, {
      max_workers: { text: "40" },
      max_messages: { text: "20" },
    });
    expect(result.values.parallelism.max_workers).toBe(3);
    expect(result.values.workers.max_messages).toBe(20);
    expect([...result.invalid]).toEqual(["max_workers"]);
    expect(Object.keys(result.applied)).toEqual(["max_messages"]);
  });

  it("keeps invalid drafts and edits made during a save", () => {
    const sent = { max_messages: { text: "20" }, step_percent: { text: "5" } };
    const current = {
      ...sent,
      step_percent: { text: "6" },
      max_workers: { text: "40" },
    };
    expect(Object.keys(settleQuotientDrafts(current, sent))).toEqual([
      "step_percent",
      "max_workers",
    ]);
  });

  it("round-trips durations exactly", () => {
    for (const ms of [1000, 1001, 90_500, 120_000, 3_600_000]) {
      const unit = durationUnit(ms);
      const text = formatQuotientNumber("timeout_ms", ms, unit);
      expect(parseQuotientNumber("timeout_ms", { text, unit })).toBe(ms);
    }
  });

  it("accepts grouped token counts and rejects ambiguous text", () => {
    for (const text of ["1000000", "1,000,000", "1 000 000", "1.000.000", "10,00,000"]) {
      expect(parseTokenCount(text)).toBe(1_000_000);
    }
    expect(parseTokenCount("1.5")).toBeNull();
    expect(parseTokenCount("1,000 000")).toBeNull();
  });

  it("uses ranges the contract accepts", () => {
    for (const [id, { min, max }] of Object.entries(QUOTIENT_NUMBER_FIELDS)) {
      for (const bound of [min, max]) {
        const text = formatQuotientNumber(id as QuotientNumberFieldId, bound);
        const { values, invalid } = applyQuotientDrafts(saved, { [id]: { text } });
        expect(invalid.size).toBe(0);
        expect(Schema.is(QuotientSettingsValues)(values)).toBe(true);
      }
    }
  });
});
