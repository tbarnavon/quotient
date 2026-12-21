import * as Schema from "effect/Schema";

const Int = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

/** Behaviour the Quotient core lets the operator tune; deployment wiring stays in quotient.yaml. */
export const QuotientSettingsValues = Schema.Struct({
  budget: Schema.Struct({
    max_tokens: Int(100, 100_000_000),
    max_delegations: Int(0, 10),
    timeout_ms: Int(1000, 3_600_000),
    max_tool_calls: Int(1, 1000),
  }),
  quota: Schema.Struct({
    step_percent: Int(1, 100),
    switch_percent: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
    budget_thresholds: Schema.Array(Int(1, 99)).check(Schema.isMaxLength(5)),
  }),
  parallelism: Schema.Struct({
    enabled: Schema.Boolean,
    max_workers: Int(1, 10),
    native_subagents: Schema.Boolean,
  }),
  workers: Schema.Struct({
    idle_timeout_ms: Int(1000, 3_600_000),
    max_messages: Int(1, 100),
  }),
  permissions: Schema.Struct({
    default_mode: Schema.Literals(["supervised", "auto-edits", "full-access"]),
    approval_timeout_ms: Int(1000, 600_000),
  }),
  runtime: Schema.Struct({ idle_timeout_ms: Int(1000, 3_600_000) }),
});
export type QuotientSettingsValues = typeof QuotientSettingsValues.Type;

export const QuotientSettingsView = Schema.Struct({
  values: QuotientSettingsValues,
  /** The starting values from quotient.yaml, restored by reset. */
  defaults: QuotientSettingsValues,
  customized: Schema.Boolean,
});
export type QuotientSettingsView = typeof QuotientSettingsView.Type;

export const QuotientSettingsChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("save"), values: QuotientSettingsValues }),
  Schema.Struct({ action: Schema.Literal("reset") }),
]);
export type QuotientSettingsChange = typeof QuotientSettingsChange.Type;

export class QuotientSettingsError extends Schema.TaggedError<QuotientSettingsError>()(
  "QuotientSettingsError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
