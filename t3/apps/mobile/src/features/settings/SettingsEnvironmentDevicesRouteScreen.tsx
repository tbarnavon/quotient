import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type DeviceLinkInvitation,
  type DeviceLinkStatus,
  type EnvironmentId,
  type LinkedDevice,
  type QuotientLinkedTask,
} from "@t3tools/contracts";
import { isDevicePairingText, parseDevicePairing } from "@t3tools/shared/phoneLink";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Share, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { environmentCatalog } from "../../connection/catalog";
import { entryLinkAddress } from "../../connection/quotientLink";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { devicePhoneName } from "../../lib/devicePhoneName";
import { relativeTime } from "../../lib/time";
import { deviceLinkEnvironment } from "../../state/deviceLink";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const INPUT_CLASS = "rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";
const ROW_CLASS = "gap-2 px-4 py-3";
const DIVIDED_ROW_CLASS = "gap-2 border-t border-border-subtle px-4 py-3";

const TASK_STATUS_LABELS: Record<QuotientLinkedTask["status"], string> = {
  running: msg("Running"),
  ok: msg("Done"),
  error: msg("Failed"),
  cancelled: msg("Stopped"),
  escalated: msg("Needs attention"),
};

/** Time left as `m:ss`, or null once it ran out. */
function countdownText(expiresAt: number, now: number): string | null {
  const seconds = Math.ceil((expiresAt - now) / 1000);
  if (seconds <= 0) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function SettingsEnvironmentDevicesRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Devices`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {/* Keyed: an invitation and a pasted link belong to one computer. */}
        <EnvironmentDevices
          key={route.params.environmentId}
          environmentId={route.params.environmentId}
        />
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Note(props: { readonly children: string }) {
  return <Text className="px-2 text-base text-foreground-muted">{props.children}</Text>;
}

/** Checks what has to be true before the list of devices can be asked for. */
function EnvironmentDevices({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const environment = useRemoteConnections().connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const allowed = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthAccessWriteScope);
  if (!environment) return <Note>{gt`This environment is no longer saved on this device.`}</Note>;
  const name = environment.environmentLabel;
  if (!environment.isEnabled || environment.connectionState !== "connected") {
    return <Note>{gt`Connect to ${{ name }} to see its devices.`}</Note>;
  }
  if (denied) {
    return (
      <Note>{gt`You don't have permission to manage the devices of ${{ name }}. Ask its owner.`}</Note>
    );
  }
  if (!allowed) return <Note>{gt`Loading devices…`}</Note>;
  return <Devices environmentId={environmentId} name={name} />;
}

function Devices({
  environmentId,
  name,
}: {
  readonly environmentId: EnvironmentId;
  /** The computer whose devices these are. */
  readonly name: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(deviceLinkEnvironment.status({ environmentId, input: {} }));
  const status = query.data;
  if (status === null) {
    // A server that predates devices answers with "Unknown request tag".
    const tooOld = String(query.failure).includes("Unknown request tag");
    return (
      <Note>
        {tooOld
          ? gt`Update ${{ name }} to pair devices with it.`
          : query.error !== null
            ? gt`Could not load the devices. ${{ error: query.error }}`
            : gt`Loading devices…`}
      </Note>
    );
  }
  if (status.unavailable === "policy") {
    return <Note>{gt`Pairing devices is turned off on ${{ name }}.`}</Note>;
  }
  if (status.unavailable === "no-auth") {
    return <Note>{gt`${{ name }} runs without sign-in, so it cannot pair devices.`}</Note>;
  }
  return (
    <ManageDevices
      environmentId={environmentId}
      name={name}
      status={status}
      loadError={query.error}
    />
  );
}

function ManageDevices({
  environmentId,
  name,
  status,
  loadError,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly status: DeviceLinkStatus;
  readonly loadError: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const options = { reportFailure: false, reportDefect: false };
  const createInvitation = useAtomCommand(deviceLinkEnvironment.createInvitation, options);
  const cancelInvitation = useAtomCommand(deviceLinkEnvironment.cancelInvitation, options);
  const join = useAtomCommand(deviceLinkEnvironment.join, options);
  const setAllowed = useAtomCommand(deviceLinkEnvironment.setAllowed, options);
  const removeDevice = useAtomCommand(deviceLinkEnvironment.remove, options);
  const stopTask = useAtomCommand(deviceLinkEnvironment.stopTask, options);
  const setRelay = useAtomCommand(deviceLinkEnvironment.setRelay, options);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  // This phone's own entry is only recognisable by its name, and only if it pairs through here.
  const phoneName =
    entryLinkAddress(catalog.entries.get(environmentId)) ===
    null
      ? null
      : devicePhoneName();

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  /** The invitation's text is a password: it lives here only. */
  const [invite, setInvite] = useState<DeviceLinkInvitation | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [linkText, setLinkText] = useState("");
  const [allowBack, setAllowBack] = useState(true);
  const [joined, setJoined] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [relayDraft, setRelayDraft] = useState<string | null>(null);

  /** Runs one change at a time; returns its value, or null if it did not happen. */
  const run = async <A,>(
    key: string,
    command: () => Promise<AtomCommandResult<A, unknown>>,
    fallback: string,
  ): Promise<{ readonly value: A } | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(key);
    setFailure(null);
    const result = await command();
    busyRef.current = false;
    setBusy(null);
    if (result._tag === "Success") return { value: result.value };
    if (!isAtomCommandInterrupted(result)) {
      setFailure({
        key,
        message: errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? fallback,
      });
    }
    return null;
  };
  const problem = (key: string) =>
    failure?.key === key ? (
      <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
        {failure.message}
      </Text>
    ) : null;

  // An invitation nobody is looking at is cancelled.
  const focused = useIsFocused();
  const present = useRef(false);
  const openInvitation = useRef<string | null>(null);
  const cancelRef = useRef<(id: string) => void>(() => undefined);
  useEffect(() => {
    cancelRef.current = (id) => void cancelInvitation({ environmentId, input: { id } });
  });
  useEffect(() => {
    if (!focused) return;
    present.current = true;
    return () => {
      present.current = false;
      const id = openInvitation.current;
      openInvitation.current = null;
      if (id !== null) {
        setInvite(null);
        cancelRef.current(id);
      }
    };
  }, [focused]);

  const countdown = invite === null ? null : countdownText(invite.expiresAt, now);
  const pairedName =
    invite !== null && status.paired?.invitationId === invite.id ? status.paired.name : null;
  // Another screen's newer invitation ends this one.
  const replaced =
    invite !== null &&
    status.invitation !== null &&
    status.invitation.id !== invite.id &&
    status.invitation.expiresAt > invite.expiresAt;
  const shown = countdown !== null && pairedName === null && !replaced ? invite : null;
  const ticking = shown !== null;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  const create = async () => {
    setCopied(false);
    const result = await run(
      "invite",
      () => createInvitation({ environmentId, input: {} }),
      gt`Could not create a link.`,
    );
    if (result === null) return;
    if (!present.current) return cancelRef.current(result.value.id);
    openInvitation.current = result.value.id;
    setNow(Date.now());
    setInvite(result.value);
  };
  const cancel = async (id: string) => {
    const result = await run(
      "invite",
      () => cancelInvitation({ environmentId, input: { id } }),
      gt`Could not cancel the link.`,
    );
    if (result === null) return;
    openInvitation.current = null;
    setInvite(null);
  };
  const connect = async () => {
    const text = linkText.trim();
    if (!text || busyRef.current) return;
    setJoined(null);
    if (!isDevicePairingText(text) || parseDevicePairing(text) === null) {
      setFailure({
        key: "join",
        message: gt`This is not a device link. Copy it again from the other computer.`,
      });
      return;
    }
    // The computer is then added to this app by itself, as any that this environment can use.
    const result = await run(
      "join",
      () => join({ environmentId, input: { text, allow: allowBack } }),
      gt`Could not connect. Create a new link on the other computer and try again.`,
    );
    if (result === null) return;
    setLinkText("");
    setJoined(result.value.name);
  };
  const remove = (device: LinkedDevice) => {
    const deviceName = device.name;
    const warning =
      device.kind === "phone" && phoneName !== null && deviceName === phoneName
        ? ` ${gt`This looks like the phone you are holding: it will be disconnected from ${{ name }}.`}`
        : "";
    void Dialog.confirm({
      title: gt`Remove ${{ device: deviceName }}?`,
      message: `${gt`This signs the device out and ends the pairing on both sides.`}${warning}`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () =>
        void run(
          `device:${device.address}`,
          () => removeDevice({ environmentId, input: { address: device.address } }),
          gt`Could not remove the device.`,
        ),
    });
  };
  const deviceStatus = (device: LinkedDevice) =>
    device.connected ? gt`Connected` : device.online ? gt`Connecting…` : gt`Offline`;
  const orchestratorText = {
    ready: gt`The orchestrator can send it work.`,
    pending: gt`Setting up so the orchestrator can send it work…`,
    "not-allowed": gt`It doesn't allow ${{ name }} to send it work.`,
    unavailable: gt`No orchestrator there, so it cannot get work.`,
  };
  const relayValue = relayDraft ?? status.relayUrl ?? "";
  const saveRelay = async () => {
    const relayUrl = relayValue.trim();
    if (relayUrl === (status.relayUrl ?? "")) return;
    const result = await run(
      "relay",
      () => setRelay({ environmentId, input: { relayUrl: relayUrl || null } }),
      gt`Could not save the relay address.`,
    );
    if (result !== null) setRelayDraft(null);
  };
  const connectionProblem =
    status.connection === "replaced"
      ? gt`Another copy of ${{ name }} took over its connection, so devices cannot reach this one.`
      : status.connection === "waiting"
        ? gt`${{ name }} cannot reach the relay. It keeps trying.`
        : null;

  return (
    <>
      {[loadError, connectionProblem, status.error].map((message) =>
        message ? (
          <Text key={message} accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
            {message}
          </Text>
        ) : null,
      )}
      <SettingsSection
        title={gt`Paired devices`}
        footer={gt`A device that can use ${{ name }} can open its projects and conversations. A computer can also send it work, which may change files and run commands there.`}
      >
        {status.devices.length === 0 ? (
          <Text className="p-4 text-base text-foreground-muted">
            {gt`No devices yet. Add a phone or another computer below.`}
          </Text>
        ) : (
          status.devices.map((device, index) => {
            const key = `device:${device.address}`;
            return (
              <View key={device.address} className={index > 0 ? DIVIDED_ROW_CLASS : ROW_CLASS}>
                <View className="flex-row items-center gap-3">
                  <SymbolView
                    name={device.kind === "phone" ? "iphone" : "desktopcomputer"}
                    size={24}
                    tintColorClassName="accent-icon"
                  />
                  <View className="min-w-0 flex-1">
                    <Text numberOfLines={1} className="text-base text-foreground">
                      {device.name}
                    </Text>
                    <Text className="text-sm text-foreground-muted">{deviceStatus(device)}</Text>
                  </View>
                </View>
                <View className="flex-row items-center gap-3">
                  <Text className="flex-1 text-base text-foreground">{gt`Can use ${{ name }}`}</Text>
                  <ThemedSwitch
                    accessibilityLabel={gt`${{ device: device.name }} can use ${{ name }}`}
                    disabled={busy !== null}
                    value={device.allowed}
                    onValueChange={(allowed) =>
                      void run(
                        key,
                        () =>
                          setAllowed({
                            environmentId,
                            input: { address: device.address, allowed },
                          }),
                        gt`Could not change this.`,
                      )
                    }
                  />
                </View>
                {device.kind === "computer" && device.orchestrator !== null ? (
                  <Text className="text-sm text-foreground-muted">
                    {orchestratorText[device.orchestrator]}
                  </Text>
                ) : null}
                <Button
                  tone="text"
                  size="compact"
                  label={gt`Remove`}
                  accessibilityLabel={gt`Remove ${{ device: device.name }}`}
                  disabled={busy !== null}
                  onPress={() => remove(device)}
                />
                {problem(key)}
              </View>
            );
          })
        )}
      </SettingsSection>

      <SettingsSection title={gt`Add a device`}>
        <View className={ROW_CLASS}>
          {shown !== null ? (
            <>
              <Text className="text-base text-foreground">
                {gt`Send this link to the new device and paste it there. On a phone: Add Environment. On a computer: Devices.`}
              </Text>
              <Text selectable numberOfLines={3} className="text-sm text-foreground-muted">
                {shown.text}
              </Text>
              <Text className="text-sm text-foreground">
                {gt`It works once and expires in ${{ time: countdown ?? "" }}. Treat it like a password.`}
              </Text>
              <View className="flex-row flex-wrap gap-3">
                <Button
                  tone="primary"
                  size="compact"
                  label={gt`Share`}
                  onPress={() => void Share.share({ message: shown.text }).catch(() => undefined)}
                />
                <Button
                  size="compact"
                  label={copied ? gt`Copied` : gt`Copy`}
                  onPress={() => void tryCopyTextWithHaptic(shown.text).then(setCopied)}
                />
                <Button
                  tone="text"
                  size="compact"
                  label={gt`Cancel`}
                  disabled={busy !== null}
                  onPress={() => void cancel(shown.id)}
                />
              </View>
            </>
          ) : (
            <>
              {pairedName !== null ? (
                <Text className="text-base text-foreground">{gt`Added ${{ device: pairedName }}.`}</Text>
              ) : null}
              <Text className="text-sm text-foreground-muted">
                {status.relayUrl === null
                  ? gt`To add a device, first enter a relay address under Advanced.`
                  : gt`Create a link for a phone or computer that should use ${{ name }}.`}
              </Text>
              <Button
                tone="primary"
                size="compact"
                label={gt`Add a device`}
                loading={busy === "invite"}
                disabled={busy !== null || status.relayUrl === null}
                onPress={() => void create()}
              />
            </>
          )}
          {problem("invite")}
        </View>
      </SettingsSection>

      <SettingsSection title={gt`Connect ${{ name }} to another computer`}>
        <View className={ROW_CLASS}>
          <Text className="text-sm text-foreground-muted">
            {gt`On the other computer, choose Devices, then Add a device, and paste its link here.`}
          </Text>
          <TextInput
            accessibilityLabel={gt`Device link`}
            className={INPUT_CLASS}
            placeholder={gt`Paste the link`}
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect={false}
            spellCheck={false}
            importantForAutofill="no"
            returnKeyType="done"
            editable={busy === null}
            value={linkText}
            onChangeText={(text) => {
              setLinkText(text);
              setJoined(null);
              if (failure?.key === "join") setFailure(null);
            }}
          />
          <View className="flex-row items-center gap-3">
            <Text className="flex-1 text-base text-foreground">
              {gt`Let it use ${{ name }} too`}
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Let it use ${{ name }} too`}
              disabled={busy !== null}
              value={allowBack}
              onValueChange={setAllowBack}
            />
          </View>
          <Button
            tone="primary"
            size="compact"
            label={gt`Connect`}
            loading={busy === "join"}
            disabled={busy !== null || linkText.trim() === ""}
            onPress={() => void connect()}
          />
          {joined !== null ? (
            <Text className="text-base text-foreground">
              {gt`${{ name }} is now connected to ${{ device: joined }}.`}
            </Text>
          ) : null}
          {problem("join")}
        </View>
      </SettingsSection>

      {status.tasks.length > 0 ? (
        <SettingsSection title={gt`Work received`}>
          {status.tasks.map((task, index) => {
            const key = `task:${task.id}`;
            const details = [
              task.environment,
              task.model,
              messages(TASK_STATUS_LABELS[task.status]),
              relativeTime(
                new Date(task.finishedAt ?? task.startedAt).toISOString(),
                Date.now(),
                messages,
              ),
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <View key={task.id} className={index > 0 ? DIVIDED_ROW_CLASS : ROW_CLASS}>
                <View className="flex-row items-center gap-3">
                  <View className="min-w-0 flex-1">
                    <Text numberOfLines={1} className="text-base text-foreground">
                      {task.title}
                    </Text>
                    <Text numberOfLines={2} className="text-sm text-foreground-muted">
                      {details}
                    </Text>
                  </View>
                  {task.status === "running" ? (
                    <Button
                      size="compact"
                      label={gt`Stop`}
                      accessibilityLabel={gt`Stop ${{ task: task.title }}`}
                      disabled={busy !== null}
                      onPress={() =>
                        void run(
                          key,
                          () => stopTask({ environmentId, input: { id: task.id } }),
                          gt`Could not stop the work.`,
                        )
                      }
                    />
                  ) : null}
                </View>
                {problem(key)}
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      <SettingsSection>
        <View className={ROW_CLASS}>
          <Button
            tone="text"
            size="compact"
            label={advanced ? gt`Hide advanced` : gt`Advanced`}
            onPress={() => setAdvanced((value) => !value)}
          />
          {advanced ? (
            <>
              <Text className="text-sm text-foreground-muted">
                {status.relaySource === "server"
                  ? gt`Relay address, set by the server. Enter another one to replace it.`
                  : gt`Relay address: the service that passes encrypted messages between devices.`}
              </Text>
              <TextInput
                accessibilityLabel={gt`Relay address`}
                className={INPUT_CLASS}
                placeholder="wss://relay.example.com"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                editable={busy === null}
                value={relayValue}
                onChangeText={setRelayDraft}
                onSubmitEditing={() => void saveRelay()}
              />
              <Button
                size="compact"
                label={gt`Save`}
                disabled={busy !== null || relayValue.trim() === (status.relayUrl ?? "")}
                onPress={() => void saveRelay()}
              />
              {problem("relay")}
            </>
          ) : null}
        </View>
      </SettingsSection>
    </>
  );
}
