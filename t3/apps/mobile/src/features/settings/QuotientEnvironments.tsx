import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  environmentsRefreshInterval,
  invitationCountdown,
  linkedTaskStatusLabels,
  parseQuotientLink,
  peerText,
  relaysNeedReconnect,
  relayStateLabels,
  shortEnvironmentAddress,
  sortedLinkedEnvironments,
  sortedLinkedTasks,
} from "@t3tools/client-runtime/quotient-environments";
import { networkProjectFolder } from "@t3tools/client-runtime/quotient-network";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ProviderInstanceId,
  QuotientEnvironmentsChange,
  QuotientEnvironmentsView,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { relativeTime } from "../../lib/time";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

const INPUT_CLASS =
  "flex-1 rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";
const ROW_CLASS = "border-t border-border-subtle px-4 py-3";

function Problem(props: { readonly message: string | null }) {
  return props.message ? (
    <Text accessibilityRole="alert" className="pt-1 text-sm text-danger-foreground">
      {props.message}
    </Text>
  ) : null;
}

/** Reloads the view while the screen is in front, and ticks while an invitation is open. */
function useLiveView(
  view: QuotientEnvironmentsView | null,
  isPending: boolean,
  refresh: () => void,
) {
  const focused = useIsFocused();
  const [now, setNow] = useState(() => Date.now());
  const latest = useRef({ isPending, refresh });
  useEffect(() => {
    latest.current = { isPending, refresh };
  });
  const expiresAt = view?.invitation?.expiresAt;
  useEffect(() => {
    if (!focused || expiresAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [focused, expiresAt]);
  const interval = environmentsRefreshInterval(view, now);
  useEffect(() => {
    if (!focused) return;
    const timer = setInterval(() => {
      if (!latest.current.isPending) latest.current.refresh();
    }, interval);
    return () => clearInterval(timer);
  }, [focused, interval]);
  return now;
}

/** Pairs this Quotient environment with others so their orchestrators can send each other work. */
export function QuotientEnvironments(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  /** Tells the sections of several environments apart. */
  readonly titleSuffix?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = props.environment;
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    serverEnvironment.quotientEnvironments({
      environmentId,
      input: { instanceId: props.instanceId },
    }),
  );
  const command = serverEnvironment.updateQuotientEnvironments;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const run = useAtomCommand(command, { reportFailure: false });
  const now = useLiveView(data, isPending, refresh);
  /** What is running, so its button can show it. */
  const [busy, setBusy] = useState<QuotientEnvironmentsChange["action"] | null>(null);
  const busyRef = useRef(false);
  /** The last failure, shown on the row whose key it carries. */
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  /** Edits not yet saved; null shows the stored value. */
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [relayDraft, setRelayDraft] = useState<string | null>(null);
  const [linkText, setLinkText] = useState("");
  const [paired, setPaired] = useState(false);
  const [copied, setCopied] = useState(false);
  /** The secret link lives only here: reading the view never returns it. */
  const [invite, setInvite] = useState<{ link: string; expiresAt: number } | null>(null);

  const sectionTitle = (title: string) =>
    props.titleSuffix ? `${title} · ${props.titleSuffix}` : title;
  const title = sectionTitle(gt`Linked environments`);
  const footer = gt`Let the orchestrator here send work to another computer running Quotient, and the reverse. Messages are end-to-end encrypted; the relay cannot read them.`;

  if (data === null) {
    return (
      <SettingsSection title={title} footer={footer}>
        <Text className="p-4 text-sm text-foreground-muted">
          {error
            ? gt`Linked environments are unavailable. ${{ error }}`
            : isPending
              ? gt`Loading linked environments…`
              : ""}
        </Text>
      </SettingsSection>
    );
  }

  const disabled = !canWrite || busy !== null;
  const save = async (key: string, change: QuotientEnvironmentsChange) => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(change.action);
    setFailure(null);
    const result = await run({
      environmentId,
      input: { instanceId: props.instanceId, change },
    });
    busyRef.current = false;
    setBusy(null);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      setFailure({
        key,
        message:
          errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not change the linked environments.`,
      });
    }
    return null;
  };
  const problemFor = (key: string) => (failure?.key === key ? failure.message : null);

  const countdown =
    data.invitation === null ? null : invitationCountdown(data.invitation.expiresAt, now);
  const link =
    countdown !== null && invite !== null && invite.expiresAt === data.invitation?.expiresAt
      ? invite.link
      : null;

  const createInvitation = async () => {
    setCopied(false);
    const view = await save("invite", { action: "invite" });
    const invitation = view?.invitation;
    if (invitation?.link !== undefined) {
      setInvite({ link: invitation.link, expiresAt: invitation.expiresAt });
    }
  };
  const cancelInvitation = async () => {
    if (await save("invite", { action: "cancel_invitation" })) setInvite(null);
  };
  const pair = async () => {
    if (disabled) return;
    const parsed = parseQuotientLink(linkText);
    if ("problem" in parsed) {
      setFailure({
        key: "accept",
        message:
          parsed.problem === "empty"
            ? gt`Paste an invitation link.`
            : gt`This is not an invitation link. It starts with quotient-link:`,
      });
      return;
    }
    setPaired(false);
    if (await save("accept", { action: "accept", link: parsed.link })) {
      setLinkText("");
      setPaired(true);
    }
  };
  const remove = (address: string, name: string) =>
    void Dialog.confirm({
      title: gt`Remove ${{ name }}?`,
      message: gt`The two computers can no longer send each other work until they are paired again.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => void save(`env:${address}`, { action: "forget", address }),
    });

  const textSetting = (input: {
    readonly key: "name" | "relay";
    readonly label: string;
    readonly stored: string;
    readonly draft: string | null;
    readonly setDraft: (draft: string | null) => void;
    readonly placeholder?: string;
    readonly change: (value: string) => QuotientEnvironmentsChange;
    readonly required?: boolean;
  }) => {
    const value = input.draft ?? input.stored;
    const blocked =
      disabled || value.trim() === input.stored || (input.required === true && !value.trim());
    const submit = async () => {
      if (blocked) return;
      if (await save(input.key, input.change(value.trim()))) input.setDraft(null);
    };
    return (
      <View className={ROW_CLASS}>
        <Text className="pb-1 text-sm text-foreground-muted">{input.label}</Text>
        {canWrite ? (
          <View className="flex-row items-center gap-3">
            <TextInput
              accessibilityLabel={input.label}
              className={INPUT_CLASS}
              placeholder={input.placeholder}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              editable={!disabled}
              value={value}
              onChangeText={input.setDraft}
              onSubmitEditing={() => void submit()}
            />
            <Button
              size="compact"
              label={gt`Save`}
              accessibilityLabel={gt`Save ${{ setting: input.label }}`}
              disabled={blocked}
              onPress={() => void submit()}
            />
          </View>
        ) : (
          <Text selectable className="text-base text-foreground">
            {input.stored}
          </Text>
        )}
        <Problem message={problemFor(input.key)} />
      </View>
    );
  };

  const environments = sortedLinkedEnvironments(data.environments);
  const tasks = sortedLinkedTasks(data.tasks);

  return (
    <>
      <SettingsSection title={title} footer={footer}>
        {error !== null ? (
          <View className="px-4 pt-3">
            <Problem message={error} />
          </View>
        ) : null}
        <View className="px-4 py-3">
          <View className="flex-row items-center gap-3">
            <View className="flex-1 gap-0.5">
              <Text className="text-base text-foreground">{gt`Link environments`}</Text>
              <Text className="text-sm text-foreground-muted">
                {data.enabled ? gt`On` : gt`Off`}
              </Text>
            </View>
            {canWrite ? (
              <ThemedSwitch
                accessibilityLabel={gt`Link environments`}
                disabled={disabled}
                value={data.enabled}
                onValueChange={(on) => void save("enabled", { action: "enable", enabled: on })}
              />
            ) : null}
          </View>
          <Problem message={problemFor("enabled")} />
        </View>
        {data.enabled ? (
          <>
            {textSetting({
              key: "name",
              label: gt`This environment's name`,
              stored: data.name,
              draft: nameDraft,
              setDraft: setNameDraft,
              required: true,
              change: (name) => ({ action: "configure", name }),
            })}
            {textSetting({
              key: "relay",
              label: gt`Relay address`,
              stored: data.relay ?? "",
              draft: relayDraft,
              setDraft: setRelayDraft,
              placeholder: "wss://relay.example.com",
              change: (relay) => ({ action: "configure", relay: relay === "" ? null : relay }),
            })}
            {data.relays.map((entry) => (
              <View key={entry.relay} className="px-4 py-1">
                <Text className="text-sm text-foreground-muted">
                  {`${entry.relay} · ${messages(relayStateLabels[entry.state])}`}
                </Text>
                <Problem message={entry.error ?? null} />
              </View>
            ))}
            {canWrite && relaysNeedReconnect(data) ? (
              <View className="items-start px-4 py-2">
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Reconnect`}
                  disabled={disabled}
                  onPress={() => void save("reconnect", { action: "reconnect" })}
                />
                <Problem message={problemFor("reconnect")} />
              </View>
            ) : null}
            {canWrite ? (
              <View className={`${ROW_CLASS} gap-2`}>
                <View className="flex-row flex-wrap items-center gap-3">
                  {link === null ? (
                    <Button
                      size="compact"
                      label={countdown === null ? gt`Invite an environment` : gt`New link`}
                      disabled={disabled}
                      onPress={() => void createInvitation()}
                    />
                  ) : null}
                  {countdown !== null ? (
                    <Button
                      tone="secondary"
                      size="compact"
                      label={gt`Cancel invitation`}
                      disabled={disabled}
                      onPress={() => void cancelInvitation()}
                    />
                  ) : null}
                </View>
                {countdown !== null ? (
                  <Text className="text-sm text-foreground-muted">
                    {gt`An invitation is open. It expires in ${{ time: countdown }}.`}
                  </Text>
                ) : null}
                {link !== null ? (
                  <>
                    <Text selectable className="text-sm text-foreground">
                      {link}
                    </Text>
                    <View className="items-start">
                      <Button
                        tone="secondary"
                        size="compact"
                        label={copied ? gt`Copied` : gt`Copy`}
                        onPress={() => void tryCopyTextWithHaptic(link).then(setCopied)}
                      />
                    </View>
                    <Text className="text-sm text-foreground">
                      {gt`Whoever has this link can pair once until it expires, so treat it like a password.`}
                    </Text>
                    <Text className="text-sm text-foreground-muted">
                      {gt`Next, open Linked environments on the other environment and paste it under “Join with a link”.`}
                    </Text>
                  </>
                ) : null}
                <Problem message={problemFor("invite")} />
              </View>
            ) : null}
          </>
        ) : null}
        {canWrite ? (
          <View className={`${ROW_CLASS} gap-2`}>
            <Text className="text-base text-foreground">{gt`Join with a link`}</Text>
            <Text className="text-sm text-foreground-muted">
              {gt`Paste the link created on the other environment. Pairing turns linking on.`}
            </Text>
            <View className="flex-row items-center gap-3">
              <TextInput
                accessibilityLabel={gt`Invitation link`}
                className={INPUT_CLASS}
                placeholder="quotient-link:…"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                editable={!disabled}
                value={linkText}
                onChangeText={(next) => {
                  setLinkText(next);
                  if (failure?.key === "accept") setFailure(null);
                }}
                onSubmitEditing={() => void pair()}
              />
              <Button
                size="compact"
                label={busy === "accept" ? gt`Pairing…` : gt`Pair`}
                disabled={disabled || linkText.trim() === ""}
                onPress={() => void pair()}
              />
            </View>
            <Problem message={problemFor("accept")} />
            {paired ? (
              <Text className="text-sm text-foreground">
                {gt`Paired. To receive work, turn on “Can send work here” on the computer that should receive it.`}
              </Text>
            ) : null}
          </View>
        ) : null}
      </SettingsSection>
      {environments.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Paired environments`)}
          footer={gt`“Can send work here” lets that environment's orchestrator read and change files in your projects and run commands in sandboxes here, using your subscriptions. It is off by default. Turn it on, on the computer that should receive the work.`}
        >
          {environments.map((environment) => {
            const name = peerText(environment.name) || shortEnvironmentAddress(environment.address);
            const key = `env:${environment.address}`;
            return (
              <View key={environment.address} className={`${ROW_CLASS} gap-2`}>
                <View>
                  <Text numberOfLines={1} className="text-base text-foreground">
                    {name}
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {`${shortEnvironmentAddress(environment.address)} · ${
                      environment.online ? gt`Online` : gt`Offline`
                    }`}
                  </Text>
                </View>
                <View className="flex-row items-center gap-3">
                  <Text className="flex-1 text-sm text-foreground">{gt`Can send work here`}</Text>
                  {canWrite ? (
                    <ThemedSwitch
                      accessibilityLabel={gt`Can send work here: ${{ name }}`}
                      disabled={disabled}
                      value={environment.allowWork}
                      onValueChange={(on) =>
                        void save(key, {
                          action: "allow_work",
                          address: environment.address,
                          allowed: on,
                        })
                      }
                    />
                  ) : (
                    <Text className="text-sm text-foreground-muted">
                      {environment.allowWork ? gt`On` : gt`Off`}
                    </Text>
                  )}
                </View>
                {canWrite ? (
                  <View className="items-start">
                    <Button
                      tone="secondary"
                      size="compact"
                      label={gt`Remove`}
                      accessibilityLabel={gt`Remove ${{ name }}`}
                      disabled={disabled}
                      onPress={() => remove(environment.address, name)}
                    />
                  </View>
                ) : null}
                <Problem message={problemFor(key)} />
              </View>
            );
          })}
        </SettingsSection>
      ) : null}
      {tasks.length > 0 ? (
        <SettingsSection title={sectionTitle(gt`Work received`)}>
          {tasks.map((task) => {
            const name = peerText(task.title);
            const details = [
              peerText(task.environment, 40),
              task.project === null ? null : peerText(networkProjectFolder(task.project), 40),
              peerText(task.model, 40),
              messages(linkedTaskStatusLabels[task.status]),
              relativeTime(
                new Date(task.finishedAt ?? task.startedAt).toISOString(),
                Date.now(),
                messages,
              ),
            ]
              .filter(Boolean)
              .join(" · ");
            const key = `task:${task.id}`;
            return (
              <View key={task.id} className={ROW_CLASS}>
                <View className="flex-row items-center gap-3">
                  <View className="flex-1 gap-0.5">
                    <Text numberOfLines={1} className="text-base text-foreground">
                      {name}
                    </Text>
                    <Text numberOfLines={2} className="text-sm text-foreground-muted">
                      {details}
                    </Text>
                  </View>
                  {canWrite && task.status === "running" ? (
                    <Button
                      tone="secondary"
                      size="compact"
                      label={gt`Stop`}
                      accessibilityLabel={gt`Stop ${{ name }}`}
                      disabled={disabled}
                      onPress={() => void save(key, { action: "stop_task", id: task.id })}
                    />
                  ) : null}
                </View>
                <Problem message={problemFor(key)} />
              </View>
            );
          })}
        </SettingsSection>
      ) : null}
    </>
  );
}
