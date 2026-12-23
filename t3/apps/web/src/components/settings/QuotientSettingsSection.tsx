import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderInstanceId,
  QuotientSettingsChange,
  QuotientSettingsValues,
} from "@t3tools/contracts";
import { plural, T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  applyQuotientDrafts,
  durationUnit,
  formatQuotientNumber,
  QUOTIENT_NUMBER_FIELDS,
  readQuotientNumber,
  settleQuotientDrafts,
  type QuotientDraft,
  type QuotientDrafts,
  type QuotientFieldId,
  type QuotientNumberFieldId,
} from "./quotientSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Mode = QuotientSettingsValues["permissions"]["default_mode"];

function GroupHeading({ children }: { readonly children: ReactNode }) {
  return (
    <h3 className="px-3 pt-4 pb-1 font-medium text-muted-foreground text-xs sm:px-4">{children}</h3>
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
  const [drafts, setDrafts] = useState<QuotientDrafts>({});
  const [saving, setSaving] = useState(false);

  if (data === null) {
    return (
      <SettingsSection id="quotient-orchestrator-settings" title={gt`Orchestrator`}>
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          {error ?? (isPending ? gt`Loading the Quotient settings…` : null)}
        </p>
      </SettingsSection>
    );
  }

  const { values, invalid } = applyQuotientDrafts(data.values, drafts);
  const dirty = Object.keys(drafts).length > 0;
  // Fields stay editable while a save runs, so moving to the next field keeps focus.
  const disabled = !canWrite;
  const submit = async (change: QuotientSettingsChange, sent: QuotientDrafts) => {
    setSaving(true);
    const result = await run({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, change },
    });
    setSaving(false);
    if (result._tag !== "Success") return;
    setDrafts((current) => (change.action === "reset" ? {} : settleQuotientDrafts(current, sent)));
  };
  const save = (next: QuotientDrafts) => {
    const result = applyQuotientDrafts(data.values, next);
    if (Object.keys(result.applied).length === 0) return;
    void submit({ action: "save", values: result.values }, result.applied);
  };
  const edit = (id: QuotientFieldId, draft: QuotientDraft) =>
    setDrafts((current) => ({ ...current, [id]: draft }));
  const editAndSave = (id: QuotientFieldId, text: string) => {
    const next = { ...drafts, [id]: { text } };
    setDrafts(next);
    save(next);
  };
  const commit = () => save(drafts);

  const row = (title: string, description: ReactNode, control: ReactNode, problem?: string) => (
    <SettingsRow
      title={title}
      description={description}
      control={control}
      status={
        problem ? (
          <span role="alert" className="text-destructive-foreground">
            {problem}
          </span>
        ) : undefined
      }
    />
  );
  const textInput = (
    id: QuotientFieldId,
    label: string,
    value: string,
    draft: (text: string) => QuotientDraft,
    options: {
      readonly type?: "number" | "text";
      readonly className?: string;
      readonly disabled?: boolean;
    } = {},
  ) => (
    <Input
      type={options.type ?? "text"}
      step={options.type === "number" ? "any" : undefined}
      inputMode={id === "budget_thresholds" ? "text" : "decimal"}
      size="sm"
      className={options.className ?? "w-28"}
      aria-label={label}
      aria-invalid={invalid.has(id) || undefined}
      disabled={disabled || options.disabled}
      value={value}
      onChange={(event) => edit(id, draft(event.currentTarget.value))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
  const range = (id: QuotientNumberFieldId, minutes: boolean) => {
    const { kind, min, max } = QUOTIENT_NUMBER_FIELDS[id];
    if (kind !== "duration") {
      return gt`Enter a value from ${{ min: min.toLocaleString() }} to ${{ max: max.toLocaleString() }}. Not saved.`;
    }
    return minutes
      ? gt`Enter a time from 1 second to ${{ max: (max / 60_000).toLocaleString() }} minutes. Not saved.`
      : gt`Enter a time from 1 to ${{ max: (max / 1000).toLocaleString() }} seconds. Not saved.`;
  };
  const numberRow = (
    id: QuotientNumberFieldId,
    title: string,
    description: ReactNode,
    label: string,
    fieldDisabled = false,
  ) => {
    const { kind } = QUOTIENT_NUMBER_FIELDS[id];
    const value = readQuotientNumber(data.values, id);
    return row(
      title,
      description,
      textInput(
        id,
        label,
        drafts[id]?.text ?? formatQuotientNumber(id, value),
        (text) => ({ text }),
        {
          type: kind === "tokens" ? "text" : "number",
          className: kind === "tokens" ? "w-36" : "w-28",
          disabled: fieldDisabled,
        },
      ),
      invalid.has(id) ? range(id, false) : undefined,
    );
  };
  const durationRow = (
    id: QuotientNumberFieldId,
    titles: Record<"seconds" | "minutes", string>,
    description: ReactNode,
    label: string,
  ) => {
    const value = readQuotientNumber(data.values, id);
    // A draft keeps the unit it was typed in, even if the saved value changes meanwhile.
    const unit = drafts[id]?.unit ?? durationUnit(value);
    return row(
      titles[unit],
      description,
      textInput(
        id,
        label,
        drafts[id]?.text ?? formatQuotientNumber(id, value, unit),
        (text) => ({ text, unit }),
        { type: "number" },
      ),
      invalid.has(id) ? range(id, unit === "minutes") : undefined,
    );
  };
  const switchRow = (
    id: "parallel_enabled" | "native_subagents" | "auto_model_research",
    title: string,
    description: ReactNode,
    checked: boolean,
  ) =>
    row(
      title,
      description,
      <Switch
        checked={checked}
        disabled={disabled}
        aria-label={title}
        onCheckedChange={(next) => editAndSave(id, String(Boolean(next)))}
      />,
    );

  const modeLabels: Record<Mode, string> = {
    supervised: gt`Ask before every action`,
    "auto-edits": gt`Allow file edits`,
    "full-access": gt`Full access`,
  };

  return (
    <SettingsSection
      id="quotient-orchestrator-settings"
      title={gt`Orchestrator`}
      description={gt`How Quotient delegates work, spends quotas and waits. Saved on the Quotient server.`}
      headerAction={
        canWrite ? (
          <div className="flex items-center gap-2">
            {invalid.size > 0 ? (
              <span className="text-destructive-foreground text-xs">
                {gt`${plural(
                  { count: invalid.size },
                  {
                    one: "A value is out of range and was not saved.",
                    other: "Some values are out of range and were not saved.",
                  },
                )}`}
              </span>
            ) : null}
            {data.customized && !dirty ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => void submit({ action: "reset" }, {})}
              >
                <T>Reset to defaults</T>
              </Button>
            ) : null}
            {invalid.size > 0 ? (
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDrafts({})}>
                <T>Discard</T>
              </Button>
            ) : null}
          </div>
        ) : null
      }
    >
      <GroupHeading>
        <T>Permissions</T>
      </GroupHeading>
      {row(
        gt`Default permissions`,
        gt`What new Quotient chats may do without asking.`,
        <Select
          value={values.permissions.default_mode}
          disabled={disabled}
          onValueChange={(mode) => mode && editAndSave("default_mode", mode)}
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
      {durationRow(
        "approval_timeout_ms",
        {
          seconds: gt`Approval timeout (seconds)`,
          minutes: gt`Approval timeout (minutes)`,
        },
        gt`How long a permission request waits for an answer before it is refused.`,
        gt`Approval timeout`,
      )}
      <GroupHeading>
        <T>Workers</T>
      </GroupHeading>
      {switchRow(
        "parallel_enabled",
        gt`Parallel workers`,
        gt`Let the orchestrator run several delegated tasks at once.`,
        values.parallelism.enabled,
      )}
      {numberRow(
        "max_workers",
        gt`Most workers at once`,
        gt`From 1 to 10.`,
        gt`Most workers at once`,
        !values.parallelism.enabled,
      )}
      {switchRow(
        "native_subagents",
        gt`Native subagents`,
        gt`Let workers start their own CLI's subagents.`,
        values.parallelism.native_subagents,
      )}
      {durationRow(
        "worker_idle_timeout_ms",
        {
          seconds: gt`Worker idle timeout (seconds)`,
          minutes: gt`Worker idle timeout (minutes)`,
        },
        gt`A worker waiting for follow-ups closes after this long.`,
        gt`Worker idle timeout`,
      )}
      {numberRow(
        "max_messages",
        gt`Messages per worker`,
        gt`How many follow-ups one worker can take.`,
        gt`Messages per worker`,
      )}
      {numberRow(
        "worker_cpus",
        gt`CPU cores per worker`,
        gt`CPU cores each worker's commands may use. New workers get the change; the host's own count is the limit.`,
        gt`CPU cores per worker`,
      )}
      {numberRow(
        "worker_memory_gb",
        gt`Memory per worker (GB)`,
        gt`Memory each worker's commands may use. Workers running at once each get this much, so leave room for them all.`,
        gt`Memory per worker`,
      )}
      <GroupHeading>
        <T>Limits</T>
      </GroupHeading>
      {numberRow(
        "max_delegations",
        gt`Delegations per turn`,
        gt`Handoffs to other models in one turn before Quotient asks you for more.`,
        gt`Delegations per turn`,
      )}
      {numberRow(
        "max_tokens",
        gt`Tokens per turn`,
        gt`Tokens one turn may spend across every model before Quotient asks you for more.`,
        gt`Tokens per turn`,
      )}
      {numberRow(
        "max_tool_calls",
        gt`Tool calls per turn`,
        gt`Orchestrator tool calls in one turn before Quotient asks you for more.`,
        gt`Tool calls per turn`,
      )}
      {durationRow(
        "timeout_ms",
        { seconds: gt`Turn timeout (seconds)`, minutes: gt`Turn timeout (minutes)` },
        gt`A chat turn stops after this long without any activity. Unattended runs, such as research, stop after this long in total.`,
        gt`Turn timeout`,
      )}
      {row(
        gt`Budget warnings (%)`,
        gt`The orchestrator is warned as a worker passes these shares of its token budget. Up to five, separated by commas.`,
        textInput(
          "budget_thresholds",
          gt`Budget warnings`,
          drafts.budget_thresholds?.text ?? data.values.quota.budget_thresholds.join(", "),
          (text) => ({ text }),
          { className: "w-36" },
        ),
        invalid.has("budget_thresholds")
          ? gt`Enter up to five whole numbers from 1 to 99. Not saved.`
          : undefined,
      )}
      {numberRow(
        "orchestrator_cpus",
        gt`Orchestrator CPU cores`,
        gt`CPU cores for commands the orchestrator runs itself, and for chats with one model. Applies when a chat's sandbox next starts.`,
        gt`Orchestrator CPU cores`,
      )}
      {numberRow(
        "orchestrator_memory_gb",
        gt`Orchestrator memory (GB)`,
        gt`Memory for commands the orchestrator runs itself, and for chats with one model. Applies when a chat's sandbox next starts.`,
        gt`Orchestrator memory`,
      )}
      <GroupHeading>
        <T>Advanced</T>
      </GroupHeading>
      {switchRow(
        "auto_model_research",
        gt`Automatic model research`,
        gt`Research due models and prompting guides automatically, at most once a week. Uses subscription quota.`,
        values.auto_model_research ?? false,
      )}
      {numberRow(
        "switch_percent",
        gt`Switch models at (% used)`,
        gt`Paid models whose quota is used past this are skipped. Free models are never skipped for credits.`,
        gt`Switch models at`,
      )}
      {numberRow(
        "step_percent",
        gt`Quota note step (%)`,
        gt`How often the orchestrator is told about quota use.`,
        gt`Quota note step`,
      )}
      {durationRow(
        "session_idle_timeout_ms",
        {
          seconds: gt`Session idle timeout (seconds)`,
          minutes: gt`Session idle timeout (minutes)`,
        },
        gt`An unused provider session closes after this long.`,
        gt`Session idle timeout`,
      )}
    </SettingsSection>
  );
}
