import { useAtomValue } from "@effect/atom-react";
import {
  introduceBlock,
  introduceBlockText,
  introduceOutcomeText,
  type IntroduceStep,
} from "@t3tools/client-runtime/introduce";
import {
  type LinkableMachine,
  linkDestination,
  linkRequestAnswerInput,
  linkRequestDefaultAccess,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestInitialMachine,
  type LinkRequestItem,
  linkRequestTarget,
  rankMachinesByHint,
} from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View, type ColorValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import type { MessageResolver } from "../../i18n/messages";
import { useIntroduce } from "../../state/introduce";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { RUNTIME_MODE_CHOICES } from "./thread-settings-options";

/** The same five levels as web's access picker: read-only, then the runtime modes. */
export const LINK_ACCESS_CHOICES: ReadonlyArray<{
  readonly access: AuthMcpClientAccess;
  readonly label: string;
  readonly description: string;
}> = [
  {
    access: "read-only",
    label: msg("Read only"),
    description: msg("Read projects and threads. Cannot start, message or change anything."),
  },
  ...RUNTIME_MODE_CHOICES.map((choice) => ({ ...choice, access: choice.mode })),
];
const accessLabel = (access: AuthMcpClientAccess, resolve: MessageResolver) => {
  const label = LINK_ACCESS_CHOICES.find((choice) => choice.access === access)?.label;
  return label === undefined ? access : resolve(label);
};

const LINK_SYMBOL: AppSymbolName = { ios: "link", android: "desktop_windows" };

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (item: LinkRequestItem) =>
  item.environmentId === undefined && item.url === undefined;

/**
 * Feed card for a link an agent asked the user to make. The user picks the
 * access in a sheet, and the app introduces the two computers over the relay;
 * the pairing code it mints goes only into the answer.
 */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "link_request") return null;
  const display = linkRequestDisplay(item, visibility, (access) => accessLabel(access, m), m);
  if (display.kind === "pending") {
    return <PendingLinkRequest environmentId={props.environmentId} item={item} />;
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LINK_SYMBOL
      : display.outcome === "linked"
        ? "checkmark"
        : display.outcome === "failed"
          ? "xmark"
          : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {display.label}
      </Text>
    </View>
  );
}

function PendingLinkRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const [open, setOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "decline link request",
    reportFailure: false,
    reportDefect: false,
  });
  const canAnswer = useAtomValue(
    peerLinkEnvironment.answerRequest.permissionAtom(props.environmentId),
  );
  const decline = async () => {
    const input = linkRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    setDeclining(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() =>
      setDeclining(false),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(linkRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          {item.url === undefined
            ? gt`Link a machine to this environment`
            : gt`Link ${{ target: linkDestination(item.url) }} to this environment`}
        </Text>
        {item.reason.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">{item.reason}</Text>
        ) : null}
      </View>
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      {canAnswer ? (
        <>
          <Button
            label={picksMachine(item) ? gt`Choose machine…` : gt`Review link…`}
            disabled={declining}
            onPress={() => setOpen(true)}
            tone="primary"
            fullWidth
          />
          <View className="flex-row justify-end">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: declining }}
              disabled={declining}
              hitSlop={8}
              className="px-1 py-1 active:opacity-60 disabled:opacity-50"
              onPress={() => void decline()}
            >
              <Text className="font-sans text-xs text-foreground-muted">
                {gt({ context: "verb, refuses the link request" })`Decline`}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only a session that manages access here can answer this.</T>
        </Text>
      )}
      {open ? (
        <LinkRequestSheet
          environmentId={props.environmentId}
          item={item}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

function LinkRequestSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const insets = useSafeAreaInsets();
  const pickMachine = picksMachine(item);
  const listed = useLinkableMachines(props.environmentId, true);
  const machines = useMemo(() => rankMachinesByHint(listed, item.hint), [listed, item.hint]);
  const [choice, setChoice] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(() => linkRequestDefaultAccess(item));
  const [step, setStep] = useState<IntroduceStep | "access" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "answer link request",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const { end, introduce } = useIntroduce();
  const selected = choice ?? linkRequestInitialMachine(item, machines);
  const target = linkRequestTarget(item, machines, selected, m);
  const targetName =
    target.kind === "machine"
      ? target.label
      : item.url === undefined
        ? null
        : linkDestination(item.url);
  const useExisting = target.kind === "machine" && target.linked;
  const ends =
    target.kind === "machine"
      ? ([end(props.environmentId), end(target.environmentId, target.label)] as const)
      : null;
  const block = ends === null || useExisting ? null : introduceBlock(ends);
  const busy = step !== null;
  const ready = target.kind === "machine" && block === null;

  const prepareAnswer = async () => {
    if (target.kind !== "machine" || ends === null) return null;
    if (target.linked) {
      return linkRequestAnswerInput(item, {
        type: "use-existing",
        environmentId: target.environmentId,
      });
    }
    setStep("pairing");
    const failure = introduceOutcomeText(await introduce(ends, setStep), m);
    if (failure !== null) {
      setError(failure);
      return null;
    }
    // The two link each other on their own; the card's answer sets this side's level.
    setStep("access");
    const minted = await mintPairingCodeOn(target.environmentId, access);
    if (Result.isFailure(minted)) {
      setError(linkRequestFailureMessage(minted.failure, m));
      return null;
    }
    return linkRequestAnswerInput(item, {
      type: "link",
      target,
      access,
      pairingCode: minted.success,
    });
  };

  const submit = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setStep("access");
    setError(null);
    const input = await prepareAnswer();
    const result =
      input === null ? null : await answer({ environmentId: props.environmentId, input });
    inFlight.current = false;
    setStep(null);
    if (result === null) return;
    if (result._tag === "Success") {
      props.onClose();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(linkRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <Sheet
      title={pickMachine || targetName === null ? gt`Link a machine` : gt`Link ${{ targetName }}`}
      onClose={props.onClose}
      // An answer that lands after a close would still link, and would close a reopened sheet.
      dismissDisabled={busy}
    >
      <ScrollView
        nestedScrollEnabled
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            Agents here can then launch, message and wait on threads there, with the access you
            pick. Agents there get Supervised access here. The two connect over the encrypted relay.
          </T>
        </Text>
        {pickMachine && machines.length === 0 ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>This app knows no other machines. Add them under Environments first.</T>
          </Text>
        ) : pickMachine ? (
          <SettingsSection title={gt`Machine`}>
            {machines.map((machine, index) => (
              <MachineRow
                key={machine.environmentId}
                machine={machine}
                selected={selected === machine.environmentId}
                separated={index > 0}
                disabled={busy}
                onPress={() => {
                  setChoice(machine.environmentId);
                  setError(null);
                }}
              />
            ))}
          </SettingsSection>
        ) : null}
        {target.kind === "unknown-address" ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              This app is not connected to a machine at <Var>{target.address}</Var>. Add it under
              Settings → Environments, then ask again.
            </T>
          </Text>
        ) : useExisting ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted">
            <T>
              This environment is already linked to <Var>{targetName}</Var>. The agent can use that
              link as it is; change its access in Settings → Environments.
            </T>
          </Text>
        ) : target.kind === "none" ? null : (
          <>
            <SettingsSection title={gt`What agents here may do there`}>
              {LINK_ACCESS_CHOICES.map((choice, index) => (
                <SettingsChoiceRow
                  key={choice.access}
                  label={m(choice.label)}
                  description={m(choice.description)}
                  selected={choice.access === access}
                  separated={index > 0}
                  disabled={busy}
                  onPress={() => setAccess(choice.access)}
                />
              ))}
            </SettingsSection>
            <Text className="font-sans text-xs text-foreground-muted">
              <T>
                An agent here never gets more there than its own mode here either. Threads it starts
                there cannot change that environment's own threads, projects or settings.
              </T>
            </Text>
            {block === null ? null : (
              <Text className="font-sans text-sm leading-5 text-foreground-muted">
                {introduceBlockText(block, m)}
              </Text>
            )}
          </>
        )}
        {busy && !useExisting ? (
          <Text
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-foreground-muted"
          >
            {step === "pairing"
              ? gt`Pairing the two computers…`
              : step === "linking"
                ? gt`Waiting for the link…`
                : gt`Setting the access…`}
          </Text>
        ) : null}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
        <Button
          label={
            busy
              ? gt`Linking…`
              : useExisting
                ? gt`Use this link`
                : gt({ context: "verb, confirms linking the machine" })`Link`
          }
          disabled={busy || !ready}
          onPress={() => void submit()}
          tone="primary"
          fullWidth
        />
        <Button
          label={gt`Cancel`}
          tone="secondary"
          disabled={busy}
          onPress={props.onClose}
          fullWidth
        />
      </ScrollView>
    </Sheet>
  );
}

/** One machine in the sheet's list: its glyph, name, and whether it is linked or reachable. */
function MachineRow(props: {
  readonly machine: LinkableMachine;
  readonly selected: boolean;
  readonly separated: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { machine } = props;
  const status = machine.linked
    ? gt`Linked`
    : machine.connected
      ? null
      : machine.connectOnly
        ? "T3 Connect"
        : gt`Not connected`;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      className={
        props.separated
          ? "flex-row items-center gap-3 border-t border-border-subtle p-4 active:opacity-70"
          : "flex-row items-center gap-3 p-4 active:opacity-70"
      }
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <EnvironmentMachineSymbol
        kind={machine.machine}
        size={18}
        tintColorClassName="accent-foreground-muted"
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-lg text-foreground android:text-base" numberOfLines={1}>
          {machine.label}
        </Text>
        {status === null ? null : <Text className="text-sm text-foreground-muted">{status}</Text>}
      </View>
      {props.selected ? (
        <SymbolView
          name="checkmark"
          size={18}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="semibold"
        />
      ) : null}
    </Pressable>
  );
}
