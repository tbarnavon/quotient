import { pipe } from "effect/Function";
import { useAtomValue } from "@effect/atom-react";
import {
  introduceBlock,
  introduceBlockText,
  introduceOutcomeText,
  type IntroduceStep,
} from "@t3tools/client-runtime/introduce";
import {
  type LinkableMachine,
  linkRequestAnswerInput,
  linkRequestDefaultAccess,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestInitialMachine,
  type LinkRequestItem,
  linkRequestTarget,
  linkRequestTargetName,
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
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, LinkIcon, MinusIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useIntroduce } from "../../state/introduce";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { useAtomCommand } from "../../state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { LinkAccessPicker } from "../settings/LinkAccessPicker";
import { LinkMachineBadge } from "../settings/LinkMachineSelect";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { WorkLogRow } from "./WorkLog";

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (item: LinkRequestItem) =>
  item.environmentId === undefined && item.url === undefined;

/**
 * Inline card for a link an agent asked the user to make. The user picks the
 * access in a dialog, and the app introduces the two computers over the relay;
 * the pairing code it mints goes only into the answer.
 */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = linkRequestDisplay(
    item,
    props.visibility,
    (access: AuthMcpClientAccess) => messages(accessConfig[access].label),
    messages,
  );
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LinkIcon
        : display.outcome === "linked"
          ? CheckIcon
          : display.outcome === "failed"
            ? XIcon
            : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={display.label}
      />
    );
  }
  return <PendingLinkRequest environmentId={props.environmentId} item={item} />;
}

function PendingLinkRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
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
  const target = linkRequestTargetName(item, messages);

  const decline = async () => {
    const input = linkRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    setDeclining(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() =>
      setDeclining(false),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => linkRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  return (
    <div
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-medium text-foreground">
          {item.url === undefined
            ? gt`Link a machine to this environment`
            : gt`Link ${{ target }} to this environment`}
        </p>
        {item.reason.trim() ? <p className="text-sm text-muted-foreground">{item.reason}</p> : null}
      </div>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {canAnswer ? (
        <div className="flex min-w-0 items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={declining}
            onClick={() => void decline()}
          >
            <T>Decline</T>
          </Button>
          <Button type="button" size="xs" disabled={declining} onClick={() => setOpen(true)}>
            {picksMachine(item) ? gt`Choose machine…` : gt`Review link…`}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Only a session that manages access here can answer this.</T>
        </p>
      )}
      <LinkRequestDialog
        environmentId={props.environmentId}
        item={item}
        open={open}
        onOpenChange={setOpen}
      />
    </div>
  );
}

function LinkRequestDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const pickMachine = picksMachine(item);
  const listed = useLinkableMachines(props.environmentId, props.open);
  const machines = rankMachinesByHint(listed, item.hint);
  // Null until the user picks; until then the hint's best match is picked.
  const [choice, setChoice] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(() => linkRequestDefaultAccess(item));
  const [step, setStep] = useState<IntroduceStep | "access" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "answer link request",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const { end, introduce } = useIntroduce();
  const selected = choice ?? linkRequestInitialMachine(item, machines);
  const target = linkRequestTarget(item, machines, selected, messages);
  const targetName =
    target.kind === "machine" ? target.label : linkRequestTargetName(item, messages);
  // Without a catalog entry or an address, the name is the generic "a machine".
  const unnamed =
    item.url === undefined &&
    !(
      target.kind === "machine" &&
      machines.some((machine) => machine.environmentId === target.environmentId)
    );
  const useExisting = target.kind === "machine" && target.linked;
  const ends =
    target.kind === "machine"
      ? ([end(props.environmentId), end(target.environmentId, target.label)] as const)
      : null;
  const block = ends === null || useExisting ? null : introduceBlock(ends);
  const busy = step !== null;
  const ready = target.kind === "machine" && block === null;

  const reset = () => {
    setChoice(null);
    setAccess(linkRequestDefaultAccess(item));
    setError(null);
  };

  // Every close resets, so a reopened dialog never shows the last answer.
  const close = () => {
    props.onOpenChange(false);
    reset();
  };

  // Settles to the answer to send, an error to show, or nothing to do.
  const prepareAnswer = async () => {
    if (target.kind !== "machine" || ends === null) return null;
    if (target.linked) {
      return linkRequestAnswerInput(item, {
        type: "use-existing",
        environmentId: target.environmentId,
      });
    }
    setStep("pairing");
    const failure = introduceOutcomeText(await introduce(ends, setStep), messages);
    if (failure !== null) {
      setError(failure);
      return null;
    }
    // The two link each other on their own; the card's answer sets this side's level.
    setStep("access");
    const minted = await mintPairingCodeOn(target.environmentId, access);
    if (Result.isFailure(minted)) {
      setError(linkRequestFailureMessage(minted.failure, messages));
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
      // The card switches to its answered row once the item updates.
      close();
    } else if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => linkRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        // An answer that lands after a close would still link, and would close a reopened dialog.
        if (!next && busy) return;
        if (next) props.onOpenChange(true);
        else close();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={pickMachine || unnamed ? gt`Link a machine` : gt`Link ${{ targetName }}`}
          description={gt`Agents here can then launch, message and wait on threads there, with the access you pick. Agents there get Supervised access here. The two connect over the encrypted relay.`}
        />
        <WizardPanel holdHeight={busy}>
          <form
            id={formId}
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {pickMachine ? (
              <MachinePicker
                machines={machines}
                value={selected}
                disabled={busy}
                onChange={(next) => {
                  setChoice(next);
                  setError(null);
                }}
              />
            ) : null}
            {target.kind === "unknown-address" ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  This app is not connected to a machine at <Var>{target.address}</Var>. Add it
                  under Settings → Environments, then ask again.
                </T>
              </p>
            ) : useExisting ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  This environment is already linked to <Var>{targetName}</Var>. The agent can use
                  that link as it is; change its access in Settings → Environments.
                </T>
              </p>
            ) : (
              <>
                <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
                {block === null ? null : (
                  <p className="text-xs text-muted-foreground">
                    {introduceBlockText(block, messages)}
                  </p>
                )}
              </>
            )}
            {busy && !useExisting ? (
              <p role="status" className="text-xs text-muted-foreground">
                {step === "pairing"
                  ? gt`Pairing the two computers…`
                  : step === "linking"
                    ? gt`Waiting for the link…`
                    : gt`Setting the access…`}
              </p>
            ) : null}
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </WizardPanel>
        <WizardFooter>
          <Button variant="outline" type="button" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button form={formId} type="submit" disabled={busy || !ready}>
            {busy
              ? gt`Linking…`
              : useExisting
                ? gt`Use this link`
                : gt({ context: "verb, button that links two machines" })`Link`}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

/** The user's other machines, best match for the agent's hint first. */
function MachinePicker(props: {
  readonly machines: ReadonlyArray<LinkableMachine>;
  readonly value: EnvironmentId | null;
  readonly disabled: boolean;
  readonly onChange: (value: EnvironmentId) => void;
}) {
  const gt = useGT();
  const labelId = useId();
  if (props.machines.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>This app knows no other machines. Add them under Environments first.</T>
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <span id={labelId} className="block text-xs font-medium">
        {gt({ context: "label for a list of machines to choose from" })`Machine`}
      </span>
      <RadioGroup
        aria-labelledby={labelId}
        value={props.value}
        disabled={props.disabled}
        onValueChange={(next) => props.onChange(next as EnvironmentId)}
      >
        {props.machines.map((machine) => (
          <label
            key={machine.environmentId}
            className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm"
          >
            <Radio value={machine.environmentId} />
            <EnvironmentMachineIcon
              kind={machine.machine}
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1 truncate font-medium">{machine.label}</span>
            <LinkMachineBadge machine={machine} />
          </label>
        ))}
      </RadioGroup>
    </div>
  );
}
