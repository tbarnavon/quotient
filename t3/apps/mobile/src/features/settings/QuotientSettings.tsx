import { useAtomValue } from "@effect/atom-react";
import {
  QuotientSettingsValues,
  type ProviderInstanceId,
  type QuotientSettingsChange,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

const isValid = Schema.is(QuotientSettingsValues);
type Mode = QuotientSettingsValues["permissions"]["default_mode"];
type Edit = (current: QuotientSettingsValues, value: number) => QuotientSettingsValues;

function Row(props: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <View className="flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
      <View className="flex-1 gap-0.5">
        <Text className="text-base text-foreground">{props.title}</Text>
        <Text className="text-sm text-foreground-muted">{props.description}</Text>
      </View>
      {props.children}
    </View>
  );
}

function Field(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly numeric?: boolean;
  readonly onChange: (text: string) => void;
  readonly onCommit: () => void;
}) {
  return (
    <TextInput
      accessibilityLabel={props.label}
      className="w-24 rounded-lg border border-border-subtle px-3 py-2 text-right text-base text-foreground"
      keyboardType={props.numeric === false ? "numbers-and-punctuation" : "decimal-pad"}
      editable={!props.disabled}
      value={props.value}
      onChangeText={props.onChange}
      onEndEditing={props.onCommit}
      returnKeyType="done"
    />
  );
}

/** Orchestrator behaviour the Quotient core stores; each field saves when editing ends. */
export function QuotientSettings(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const { data, error, isPending } = useEnvironmentQuery(
    serverEnvironment.quotientSettings({
      environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientSettings;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const run = useAtomCommand(command);
  const [draft, setDraft] = useState<QuotientSettingsValues | null>(null);
  const [texts, setTexts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);

  if (data === null) {
    return (
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">{gt`Orchestrator`}</Text>
        <Text className="text-sm text-foreground-muted">
          {error ?? (isPending ? gt`Loading the Quotient settings…` : "")}
        </Text>
      </View>
    );
  }

  const values = draft ?? data.values;
  const disabled = !canWrite;
  const valid = isValid(values);
  const dirty = draft !== null || Object.keys(texts).length > 0;
  const thresholdText = texts.thresholds ?? values.quota.budget_thresholds.join(", ");
  const submit = async (change: QuotientSettingsChange) => {
    setSaving(true);
    const result = await run({
      environmentId,
      input: { instanceId: props.instanceId, change },
    });
    setSaving(false);
    if (result._tag !== "Success") return;
    if (change.action === "reset") {
      setDraft(null);
      setTexts({});
      return;
    }
    // Keep edits made while this save was in flight.
    const sent = JSON.stringify(change.values);
    setDraft((current) => {
      if (JSON.stringify(current) !== sent) return current;
      setTexts({});
      return null;
    });
  };
  const commit = () => {
    if (dirty && valid) void submit({ action: "save", values });
  };
  const saveNow = (changed: QuotientSettingsValues) => {
    setDraft(changed);
    if (isValid(changed)) void submit({ action: "save", values: changed });
  };
  const number = (key: string, label: string, value: number, edit: Edit, scale = 1) => (
    <Field
      label={label}
      disabled={disabled}
      value={texts[key] ?? String(Math.round((value / scale) * 10) / 10)}
      onChange={(text) => {
        setTexts((current) => ({ ...current, [key]: text }));
        // A blank or unreadable entry stays in the draft, so nothing saves until it is fixed.
        const parsed = text.trim() === "" ? Number.NaN : Number(text.replace(",", "."));
        setDraft(edit(values, Math.round(parsed * scale)));
      }}
      onCommit={commit}
    />
  );
  const toggle = (
    label: string,
    value: boolean,
    edit: (current: QuotientSettingsValues, on: boolean) => QuotientSettingsValues,
  ) => (
    <ThemedSwitch
      accessibilityLabel={label}
      disabled={disabled}
      value={value}
      onValueChange={(on) => saveNow(edit(values, on))}
    />
  );
  const modeLabels: Record<Mode, string> = {
    supervised: gt`Ask before every action`,
    "auto-edits": gt`Allow file edits`,
    "full-access": gt`Full access`,
  };
  const permissionsLabel = gt`Default permissions`;

  return (
    <View>
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">{gt`Orchestrator`}</Text>
        <Text className="text-sm text-foreground-muted">
          {gt`How Quotient delegates work, spends quotas and waits. Saved on the Quotient server.`}
        </Text>
      </View>
      <Row
        title={permissionsLabel}
        description={gt`What new Quotient chats may do without asking.`}
      >
        {disabled ? (
          <Text className="text-sm text-foreground">
            {modeLabels[values.permissions.default_mode]}
          </Text>
        ) : (
          <Menu
            title={permissionsLabel}
            actions={(Object.keys(modeLabels) as Mode[]).map((mode) => ({
              id: mode,
              title: modeLabels[mode],
              state: mode === values.permissions.default_mode ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => {
              const mode = (Object.keys(modeLabels) as Mode[]).find(
                (candidate) => candidate === nativeEvent.event,
              );
              if (mode) {
                saveNow({ ...values, permissions: { ...values.permissions, default_mode: mode } });
              }
            }}
          >
            <ControlPill
              variant="pill"
              label={modeLabels[values.permissions.default_mode]}
              accessibilityLabel={permissionsLabel}
            />
          </Menu>
        )}
      </Row>
      <Row
        title={gt`Approval timeout (seconds)`}
        description={gt`How long a permission request waits for an answer before it is refused.`}
      >
        {number(
          "approval",
          gt`Approval timeout`,
          values.permissions.approval_timeout_ms,
          (current, ms) => ({
            ...current,
            permissions: { ...current.permissions, approval_timeout_ms: ms },
          }),
          1000,
        )}
      </Row>
      <Row
        title={gt`Parallel workers`}
        description={gt`Let the orchestrator run several delegated tasks at once.`}
      >
        {toggle(gt`Parallel workers`, values.parallelism.enabled, (current, on) => ({
          ...current,
          parallelism: { ...current.parallelism, enabled: on },
        }))}
      </Row>
      <Row title={gt`Most workers at once`} description={gt`From 1 to 10.`}>
        {number(
          "workers",
          gt`Most workers at once`,
          values.parallelism.max_workers,
          (current, value) => ({
            ...current,
            parallelism: { ...current.parallelism, max_workers: value },
          }),
        )}
      </Row>
      <Row
        title={gt`Native subagents`}
        description={gt`Let workers start their own CLI's subagents.`}
      >
        {toggle(gt`Native subagents`, values.parallelism.native_subagents, (current, on) => ({
          ...current,
          parallelism: { ...current.parallelism, native_subagents: on },
        }))}
      </Row>
      <Row
        title={gt`Delegations per turn`}
        description={gt`Handoffs to other models in one turn before Quotient asks you for more.`}
      >
        {number(
          "delegations",
          gt`Delegations per turn`,
          values.budget.max_delegations,
          (current, value) => ({
            ...current,
            budget: { ...current.budget, max_delegations: value },
          }),
        )}
      </Row>
      <Row
        title={gt`Tokens per turn`}
        description={gt`Tokens one turn may spend across every model before Quotient asks you for more.`}
      >
        {number("tokens", gt`Tokens per turn`, values.budget.max_tokens, (current, value) => ({
          ...current,
          budget: { ...current.budget, max_tokens: value },
        }))}
      </Row>
      <Row
        title={gt`Tool calls per turn`}
        description={gt`Orchestrator tool calls in one turn before Quotient asks you for more.`}
      >
        {number(
          "tools",
          gt`Tool calls per turn`,
          values.budget.max_tool_calls,
          (current, value) => ({
            ...current,
            budget: { ...current.budget, max_tool_calls: value },
          }),
        )}
      </Row>
      <Row title={gt`Turn timeout (seconds)`} description={gt`A turn stops after this long.`}>
        {number(
          "turnTimeout",
          gt`Turn timeout`,
          values.budget.timeout_ms,
          (current, ms) => ({ ...current, budget: { ...current.budget, timeout_ms: ms } }),
          1000,
        )}
      </Row>
      <Row
        title={gt`Switch models at (% used)`}
        description={gt`Paid models whose quota is used past this are skipped. Free models are never skipped for credits.`}
      >
        {number("switch", gt`Switch models at`, values.quota.switch_percent, (current, value) => ({
          ...current,
          quota: { ...current.quota, switch_percent: value },
        }))}
      </Row>
      <Row
        title={gt`Quota note step (%)`}
        description={gt`How often the orchestrator is told about quota use.`}
      >
        {number("step", gt`Quota note step`, values.quota.step_percent, (current, value) => ({
          ...current,
          quota: { ...current.quota, step_percent: value },
        }))}
      </Row>
      <Row
        title={gt`Budget warnings (%)`}
        description={gt`The orchestrator is warned as a worker passes these shares of its token budget. Up to five, separated by commas.`}
      >
        <Field
          label={gt`Budget warnings`}
          disabled={disabled}
          numeric={false}
          value={thresholdText}
          onCommit={commit}
          onChange={(text) => {
            setTexts((current) => ({ ...current, thresholds: text }));
            setDraft({
              ...values,
              quota: {
                ...values.quota,
                budget_thresholds: text
                  .split(/[\s,;]+/)
                  .filter(Boolean)
                  .map(Number),
              },
            });
          }}
        />
      </Row>
      <Row
        title={gt`Worker idle timeout (seconds)`}
        description={gt`A worker waiting for follow-ups closes after this long.`}
      >
        {number(
          "workerIdle",
          gt`Worker idle timeout`,
          values.workers.idle_timeout_ms,
          (current, ms) => ({ ...current, workers: { ...current.workers, idle_timeout_ms: ms } }),
          1000,
        )}
      </Row>
      <Row
        title={gt`Messages per worker`}
        description={gt`How many follow-ups one worker can take.`}
      >
        {number(
          "messages",
          gt`Messages per worker`,
          values.workers.max_messages,
          (current, value) => ({
            ...current,
            workers: { ...current.workers, max_messages: value },
          }),
        )}
      </Row>
      <Row
        title={gt`Session idle timeout (seconds)`}
        description={gt`An unused provider session closes after this long.`}
      >
        {number(
          "sessionIdle",
          gt`Session idle timeout`,
          values.runtime.idle_timeout_ms,
          (current, ms) => ({ ...current, runtime: { ...current.runtime, idle_timeout_ms: ms } }),
          1000,
        )}
      </Row>
      {canWrite && dirty && !valid ? (
        <View className="flex-row flex-wrap items-center justify-end gap-2 border-t border-border-subtle p-4">
          <Text className="flex-1 text-sm text-danger-foreground">
            {gt`A value is out of range and was not saved.`}
          </Text>
          <Button
            tone="secondary"
            size="compact"
            label={gt`Discard`}
            onPress={() => {
              setDraft(null);
              setTexts({});
            }}
          />
        </View>
      ) : canWrite && data.customized && !dirty ? (
        <View className="flex-row justify-end border-t border-border-subtle p-4">
          <Button
            tone="secondary"
            size="compact"
            label={gt`Reset to defaults`}
            loading={saving}
            disabled={saving}
            onPress={() => void submit({ action: "reset" })}
          />
        </View>
      ) : null}
    </View>
  );
}
