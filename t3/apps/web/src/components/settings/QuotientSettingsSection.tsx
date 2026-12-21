import { useAtomValue } from "@effect/atom-react";
import {
  QuotientSettingsValues,
  type EnvironmentId,
  type ProviderInstanceId,
  type QuotientSettingsChange,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const isValid = Schema.is(QuotientSettingsValues);
type Mode = QuotientSettingsValues["permissions"]["default_mode"];

function NumberInput(props: {
  readonly label: string;
  readonly value: number;
  readonly disabled: boolean;
  readonly onChange: (value: number) => void;
  readonly onCommit: () => void;
}) {
  return (
    <Input
      type="number"
      inputMode="decimal"
      size="sm"
      className="w-28"
      aria-label={props.label}
      disabled={props.disabled}
      value={Number.isFinite(props.value) ? String(props.value) : ""}
      onChange={(event) => props.onChange(event.currentTarget.valueAsNumber)}
      onBlur={props.onCommit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

/** Orchestrator behaviour stored by the Quotient core; each field saves when it is committed. */
export function QuotientSettingsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientSettings({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientSettings;
  const canWrite = useAtomValue(command.permissionAtom(props.environmentId)) && !props.readOnly;
  const run = useAtomCommand(command);
  const [draft, setDraft] = useState<QuotientSettingsValues | null>(null);
  const [thresholds, setThresholds] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (data === null) {
    return (
      <SettingsSection title={gt`Orchestrator`}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {error ?? (isPending ? gt`Loading the Quotient settings…` : null)}
        </p>
      </SettingsSection>
    );
  }

  const values = draft ?? data.values;
  const thresholdText = thresholds ?? values.quota.budget_thresholds.join(", ");
  const parsedThresholds = thresholdText
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  const dirty = draft !== null || thresholds !== null;
  // Fields stay editable while a save runs, so moving to the next field keeps focus.
  const disabled = !canWrite;
  const candidate = {
    ...values,
    quota: { ...values.quota, budget_thresholds: parsedThresholds },
  };
  const valid = isValid(candidate);
  const edit = (next: (current: QuotientSettingsValues) => QuotientSettingsValues) =>
    setDraft(next(values));
  const seconds = (ms: number) => Math.round(ms / 100) / 10;
  const submit = async (change: QuotientSettingsChange) => {
    setSaving(true);
    const result = await run({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, change },
    });
    setSaving(false);
    if (result._tag !== "Success") return;
    if (change.action === "reset") {
      setDraft(null);
      setThresholds(null);
      return;
    }
    // Keep edits made while this save was in flight.
    const sent = JSON.stringify(change.values);
    setDraft((current) => (JSON.stringify(current) === sent ? null : current));
  };
  const editAndSave = (next: (current: QuotientSettingsValues) => QuotientSettingsValues) => {
    const changed = next(candidate);
    setDraft(changed);
    setThresholds(null);
    if (isValid(changed)) void submit({ action: "save", values: changed });
  };
  const commit = () => {
    if (!dirty || !valid) return;
    setDraft(candidate);
    setThresholds(null);
    void submit({ action: "save", values: candidate });
  };

  const row = (title: string, description: ReactNode, control: ReactNode) => (
    <SettingsRow title={title} description={description} control={control} />
  );
  const number = (
    label: string,
    value: number,
    onChange: (current: QuotientSettingsValues, value: number) => QuotientSettingsValues,
  ) => (
    <NumberInput
      label={label}
      value={value}
      disabled={disabled}
      onChange={(next) => edit((current) => onChange(current, next))}
      onCommit={commit}
    />
  );
  const msField = (
    label: string,
    value: number,
    onChange: (current: QuotientSettingsValues, ms: number) => QuotientSettingsValues,
  ) => number(label, seconds(value), (current, next) => onChange(current, Math.round(next * 1000)));

  const modeLabels: Record<Mode, string> = {
    supervised: gt`Ask before every action`,
    "auto-edits": gt`Allow file edits`,
    "full-access": gt`Full access`,
  };

  return (
    <SettingsSection
      title={gt`Orchestrator`}
      description={gt`How Quotient delegates work, spends quotas and waits. Saved on the Quotient server.`}
      headerAction={
        canWrite ? (
          <div className="flex items-center gap-2">
            {dirty && !valid ? (
              <span className="text-destructive-foreground text-xs">
                <T>A value is out of range and was not saved.</T>
              </span>
            ) : null}
            {data.customized && !dirty ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => void submit({ action: "reset" })}
              >
                <T>Reset to defaults</T>
              </Button>
            ) : null}
            {dirty && !valid ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setDraft(null);
                    setThresholds(null);
                  }}
                >
                  <T>Discard</T>
                </Button>
              </>
            ) : null}
          </div>
        ) : null
      }
    >
      {row(
        gt`Default permissions`,
        gt`What new Quotient chats may do without asking.`,
        <Select
          value={values.permissions.default_mode}
          disabled={disabled}
          onValueChange={(mode) =>
            mode &&
            editAndSave((current) => ({
              ...current,
              permissions: { ...current.permissions, default_mode: mode },
            }))
          }
        >
          <SelectTrigger size="sm" className="w-48" aria-label={gt`Default permissions`}>
            <SelectValue>{(mode: Mode) => modeLabels[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(Object.keys(modeLabels) as Mode[]).map((mode) => (
              <SelectItem key={mode} value={mode}>
                {modeLabels[mode]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>,
      )}
      {row(
        gt`Approval timeout (seconds)`,
        gt`How long a permission request waits for an answer before it is refused.`,
        msField(gt`Approval timeout`, values.permissions.approval_timeout_ms, (current, ms) => ({
          ...current,
          permissions: { ...current.permissions, approval_timeout_ms: ms },
        })),
      )}
      {row(
        gt`Parallel workers`,
        gt`Let the orchestrator run several delegated tasks at once.`,
        <Switch
          checked={values.parallelism.enabled}
          disabled={disabled}
          aria-label={gt`Parallel workers`}
          onCheckedChange={(enabled) =>
            editAndSave((current) => ({
              ...current,
              parallelism: { ...current.parallelism, enabled: Boolean(enabled) },
            }))
          }
        />,
      )}
      {row(
        gt`Most workers at once`,
        gt`From 1 to 10.`,
        number(gt`Most workers at once`, values.parallelism.max_workers, (current, value) => ({
          ...current,
          parallelism: { ...current.parallelism, max_workers: value },
        })),
      )}
      {row(
        gt`Native subagents`,
        gt`Let workers start their own CLI's subagents.`,
        <Switch
          checked={values.parallelism.native_subagents}
          disabled={disabled}
          aria-label={gt`Native subagents`}
          onCheckedChange={(enabled) =>
            editAndSave((current) => ({
              ...current,
              parallelism: { ...current.parallelism, native_subagents: Boolean(enabled) },
            }))
          }
        />,
      )}
      {row(
        gt`Delegations per turn`,
        gt`Handoffs to other models in one turn before Quotient asks you for more.`,
        number(gt`Delegations per turn`, values.budget.max_delegations, (current, value) => ({
          ...current,
          budget: { ...current.budget, max_delegations: value },
        })),
      )}
      {row(
        gt`Tokens per turn`,
        gt`Tokens one turn may spend across every model before Quotient asks you for more.`,
        number(gt`Tokens per turn`, values.budget.max_tokens, (current, value) => ({
          ...current,
          budget: { ...current.budget, max_tokens: value },
        })),
      )}
      {row(
        gt`Tool calls per turn`,
        gt`Orchestrator tool calls in one turn before Quotient asks you for more.`,
        number(gt`Tool calls per turn`, values.budget.max_tool_calls, (current, value) => ({
          ...current,
          budget: { ...current.budget, max_tool_calls: value },
        })),
      )}
      {row(
        gt`Turn timeout (seconds)`,
        gt`A turn stops after this long.`,
        msField(gt`Turn timeout`, values.budget.timeout_ms, (current, ms) => ({
          ...current,
          budget: { ...current.budget, timeout_ms: ms },
        })),
      )}
      {row(
        gt`Switch models at (% used)`,
        gt`Paid models whose quota is used past this are skipped. Free models are never skipped for credits.`,
        number(gt`Switch models at`, values.quota.switch_percent, (current, value) => ({
          ...current,
          quota: { ...current.quota, switch_percent: value },
        })),
      )}
      {row(
        gt`Quota note step (%)`,
        gt`How often the orchestrator is told about quota use.`,
        number(gt`Quota note step`, values.quota.step_percent, (current, value) => ({
          ...current,
          quota: { ...current.quota, step_percent: value },
        })),
      )}
      {row(
        gt`Budget warnings (%)`,
        gt`The orchestrator is warned as a worker passes these shares of its token budget. Up to five, separated by commas.`,
        <Input
          size="sm"
          className="w-36"
          aria-label={gt`Budget warnings`}
          disabled={disabled}
          value={thresholdText}
          onChange={(event) => setThresholds(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />,
      )}
      {row(
        gt`Worker idle timeout (seconds)`,
        gt`A worker waiting for follow-ups closes after this long.`,
        msField(gt`Worker idle timeout`, values.workers.idle_timeout_ms, (current, ms) => ({
          ...current,
          workers: { ...current.workers, idle_timeout_ms: ms },
        })),
      )}
      {row(
        gt`Messages per worker`,
        gt`How many follow-ups one worker can take.`,
        number(gt`Messages per worker`, values.workers.max_messages, (current, value) => ({
          ...current,
          workers: { ...current.workers, max_messages: value },
        })),
      )}
      {row(
        gt`Session idle timeout (seconds)`,
        gt`An unused provider session closes after this long.`,
        msField(gt`Session idle timeout`, values.runtime.idle_timeout_ms, (current, ms) => ({
          ...current,
          runtime: { ...current.runtime, idle_timeout_ms: ms },
        })),
      )}
    </SettingsSection>
  );
}
