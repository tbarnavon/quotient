import { useAtomValue } from "@effect/atom-react";
import type { ProviderInstanceId, QuotientSettingsChange } from "@t3tools/contracts";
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
import { SettingsSection } from "./components/SettingsSection";
import {
  applySettingsChanges,
  formatNumberField,
  NUMBER_FIELDS,
  parseNumberField,
  parseThresholds,
  withoutSaved,
  type Mode,
  type NumberKey,
  type SettingsChanges,
} from "./quotient-settings-fields";
import type { SettingsTarget } from "./settings-environment-filter";

function Row(props: {
  readonly title: string;
  readonly description: string;
  readonly first?: boolean;
  readonly error?: string | null;
  readonly children: ReactNode;
}) {
  return (
    <View className={props.first ? "px-4 py-3" : "border-t border-border-subtle px-4 py-3"}>
      <View className="flex-row items-center gap-3">
        <View className="flex-1 gap-0.5">
          <Text className="text-base text-foreground">{props.title}</Text>
          <Text className="text-sm text-foreground-muted">{props.description}</Text>
        </View>
        {props.children}
      </View>
      {props.error ? (
        <Text accessibilityRole="alert" className="pt-1 text-right text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
    </View>
  );
}

function Field(props: {
  readonly label: string;
  readonly value: string;
  /** Shown while the field has focus, when it differs from the resting text. */
  readonly editingValue?: string;
  readonly disabled: boolean;
  readonly numeric?: boolean;
  readonly onChange: (text: string) => void;
  readonly onCommit: () => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      accessibilityLabel={props.label}
      className={`w-32 rounded-lg border border-border-subtle px-3 py-2 text-right text-base ${props.disabled ? "text-foreground-muted" : "text-foreground"}`}
      keyboardType={props.numeric === false ? "numbers-and-punctuation" : "decimal-pad"}
      editable={!props.disabled}
      value={focused ? (props.editingValue ?? props.value) : props.value}
      onChangeText={props.onChange}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onEndEditing={props.onCommit}
      returnKeyType="done"
    />
  );
}

/** Orchestrator behaviour the Quotient core stores; each field saves when editing ends. */
export function QuotientSettings(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  /** Tells the sections of several environments apart. */
  readonly titleSuffix?: string;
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
  const [changes, setChanges] = useState<SettingsChanges>({});
  const [saving, setSaving] = useState(false);
  const sectionTitle = (title: string) =>
    props.titleSuffix ? `${title} · ${props.titleSuffix}` : title;

  if (data === null) {
    return (
      <SettingsSection title={sectionTitle(gt`Orchestrator settings`)}>
        <Text className="p-4 text-sm text-foreground-muted">
          {error ?? (isPending ? gt`Loading the Quotient settings…` : "")}
        </Text>
      </SettingsSection>
    );
  }

  const saved = data.values;
  const values = applySettingsChanges(saved, changes).values;
  const disabled = !canWrite;
  const dirty = Object.keys(changes).length > 0;
  const submit = async (change: QuotientSettingsChange, sent: SettingsChanges) => {
    setSaving(true);
    const result = await run({
      environmentId,
      input: { instanceId: props.instanceId, change },
    });
    setSaving(false);
    if (result._tag !== "Success") return;
    setChanges((current) => (change.action === "reset" ? {} : withoutSaved(current, sent)));
  };
  const save = (next: SettingsChanges) => {
    const { values: merged, included } = applySettingsChanges(saved, next);
    if (Object.keys(included).length > 0) {
      void submit({ action: "save", values: merged }, included);
    }
  };
  const commit = () => save(changes);
  const saveNow = (change: SettingsChanges) => {
    const next = { ...changes, ...change };
    setChanges(next);
    save(next);
  };
  const discard = (key: keyof SettingsChanges) =>
    setChanges((current) => {
      const rest = { ...current };
      delete rest[key];
      return rest;
    });

  const rangeError = (key: NumberKey) => {
    const { unit, min, max } = NUMBER_FIELDS[key];
    switch (unit) {
      case "seconds":
        return gt`Not saved. Enter ${{ min: min / 1000 }} to ${{ max: max / 1000 }} seconds.`;
      case "minutes":
        return gt`Not saved. Enter up to ${{ max: max / 60_000 }} minutes, and at least 1 second.`;
      case "percent":
        return gt`Not saved. Enter a number from ${{ min }} to ${{ max }}.`;
      case "count":
      case "tokens":
        return gt`Not saved. Enter a whole number from ${{ min: min.toLocaleString() }} to ${{ max: max.toLocaleString() }}.`;
    }
  };
  const errorRow = (key: keyof SettingsChanges, message: string) => (
    <View className="flex-row items-center justify-end gap-2 px-4 pb-3">
      <Text accessibilityRole="alert" className="flex-1 text-sm text-danger-foreground">
        {message}
      </Text>
      <Button tone="secondary" size="compact" label={gt`Discard`} onPress={() => discard(key)} />
    </View>
  );
  const number = (
    key: NumberKey,
    title: string,
    label: string,
    description: string,
    options?: { readonly first?: boolean; readonly disabled?: boolean },
  ) => {
    const text = changes[key];
    const invalid = text !== undefined && parseNumberField(key, text) === null;
    const value = NUMBER_FIELDS[key].get(values);
    return (
      <View>
        <Row title={title} description={description} first={options?.first}>
          <Field
            label={label}
            disabled={disabled || options?.disabled === true}
            value={text ?? formatNumberField(key, value, true)}
            editingValue={text ?? formatNumberField(key, value, false)}
            onChange={(next) => setChanges((current) => ({ ...current, [key]: next }))}
            onCommit={commit}
          />
        </Row>
        {canWrite && invalid ? errorRow(key, rangeError(key)) : null}
      </View>
    );
  };
  const toggle = (
    label: string,
    value: boolean,
    key: "parallel" | "subagents" | "auto_model_research",
  ) => (
    <ThemedSwitch
      accessibilityLabel={label}
      disabled={disabled}
      value={value}
      onValueChange={(on) => saveNow({ [key]: on })}
    />
  );
  const modeLabels: Record<Mode, string> = {
    supervised: gt`Ask before every action`,
    "auto-edits": gt`Allow file edits`,
    "full-access": gt`Full access`,
  };
  const permissionsLabel = gt`Default permissions`;
  const thresholdsInvalid =
    changes.thresholds !== undefined && parseThresholds(changes.thresholds) === null;

  return (
    <>
      <SettingsSection
        title={sectionTitle(gt`Permissions`)}
        footer={gt`How Quotient delegates work, spends quotas and waits. Saved on the Quotient server.`}
      >
        <Row
          first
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
                if (mode) saveNow({ mode });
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
        {number(
          "approval",
          gt`Approval timeout (seconds)`,
          gt`Approval timeout`,
          gt`How long a permission request waits for an answer before it is refused.`,
        )}
      </SettingsSection>
      <SettingsSection title={sectionTitle(gt`Workers`)}>
        <Row
          first
          title={gt`Parallel workers`}
          description={gt`Let the orchestrator run several delegated tasks at once.`}
        >
          {toggle(gt`Parallel workers`, values.parallelism.enabled, "parallel")}
        </Row>
        {number("workers", gt`Most workers at once`, gt`Most workers at once`, gt`From 1 to 10.`, {
          disabled: !values.parallelism.enabled,
        })}
        <Row
          title={gt`Native subagents`}
          description={gt`Let workers start their own CLI's subagents.`}
        >
          {toggle(gt`Native subagents`, values.parallelism.native_subagents, "subagents")}
        </Row>
        {number(
          "messages",
          gt`Messages per worker`,
          gt`Messages per worker`,
          gt`How many follow-ups one worker can take.`,
        )}
        {number(
          "workerIdle",
          gt`Worker idle timeout (minutes)`,
          gt`Worker idle timeout`,
          gt`A worker waiting for follow-ups closes after this long.`,
        )}
        {number(
          "workerCpus",
          gt`CPU cores per worker`,
          gt`CPU cores per worker`,
          gt`CPU cores each worker's commands may use. New workers get the change; the host's own count is the limit.`,
        )}
        {number(
          "workerMemory",
          gt`Memory per worker (GB)`,
          gt`Memory per worker`,
          gt`Memory each worker's commands may use. Workers running at once each get this much, so leave room for them all.`,
        )}
      </SettingsSection>
      <SettingsSection title={sectionTitle(gt`Limits`)}>
        {number(
          "delegations",
          gt`Delegations per turn`,
          gt`Delegations per turn`,
          gt`Handoffs to other models in one turn before Quotient asks you for more.`,
          { first: true },
        )}
        {number(
          "tokens",
          gt`Tokens per turn`,
          gt`Tokens per turn`,
          gt`Tokens one turn may spend across every model before Quotient asks you for more.`,
        )}
        {number(
          "tools",
          gt`Tool calls per turn`,
          gt`Tool calls per turn`,
          gt`Orchestrator tool calls in one turn before Quotient asks you for more.`,
        )}
        {number(
          "turnTimeout",
          gt`Turn timeout (minutes)`,
          gt`Turn timeout`,
          gt`A chat turn stops after this long without any activity. Unattended runs, such as research, stop after this long in total.`,
        )}
        <Row
          title={gt`Budget warnings (%)`}
          description={gt`The orchestrator is warned as a worker passes these shares of its token budget. Up to five, separated by commas.`}
        >
          <Field
            label={gt`Budget warnings`}
            disabled={disabled}
            numeric={false}
            value={changes.thresholds ?? values.quota.budget_thresholds.join(", ")}
            onChange={(text) => setChanges((current) => ({ ...current, thresholds: text }))}
            onCommit={commit}
          />
        </Row>
        {canWrite && thresholdsInvalid
          ? errorRow("thresholds", gt`Not saved. Enter up to five whole numbers from 1 to 99.`)
          : null}
        {number(
          "orchestratorCpus",
          gt`Orchestrator CPU cores`,
          gt`Orchestrator CPU cores`,
          gt`CPU cores for commands the orchestrator runs itself, and for chats with one model. Applies when a chat's sandbox next starts.`,
        )}
        {number(
          "orchestratorMemory",
          gt`Orchestrator memory (GB)`,
          gt`Orchestrator memory`,
          gt`Memory for commands the orchestrator runs itself, and for chats with one model. Applies when a chat's sandbox next starts.`,
        )}
      </SettingsSection>
      <SettingsSection title={sectionTitle(gt`Advanced`)}>
        <Row
          first
          title={gt`Automatic model research`}
          description={gt`Research due models and prompting guides automatically, at most once a week. Uses subscription quota.`}
        >
          {toggle(
            gt`Automatic model research`,
            values.auto_model_research ?? false,
            "auto_model_research",
          )}
        </Row>
        {number(
          "switch",
          gt`Switch models at (% used)`,
          gt`Switch models at`,
          gt`Paid models whose quota is used past this are skipped. Free models are never skipped for credits.`,
        )}
        {number(
          "step",
          gt`Quota note step (%)`,
          gt`Quota note step`,
          gt`How often the orchestrator is told about quota use.`,
        )}
        {number(
          "sessionIdle",
          gt`Session idle timeout (minutes)`,
          gt`Session idle timeout`,
          gt`An unused provider session closes after this long.`,
        )}
      </SettingsSection>
      {canWrite && data.customized && !dirty ? (
        <View className="flex-row justify-end">
          <Button
            tone="secondary"
            size="compact"
            label={gt`Reset to defaults`}
            loading={saving}
            disabled={saving}
            onPress={() => void submit({ action: "reset" }, {})}
          />
        </View>
      ) : null}
    </>
  );
}
