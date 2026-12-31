import { useAtomValue } from "@effect/atom-react";
import {
  environmentLinkText,
  introduceBlock,
  introduceBlockText,
  introduceOutcomeText,
  type IntroduceStep,
  type UnlinkedComputer,
  unlinkedComputers,
} from "@t3tools/client-runtime/introduce";
import {
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { peerLinkHealth, type PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import * as DateTime from "effect/DateTime";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { type ReactNode, useRef, useState } from "react";
import { textDirection } from "../../textDirection";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironment, useEnvironments } from "~/state/environments";
import { useIntroduce } from "~/state/introduce";
import { useLinkAccessIO } from "~/state/linkAccess";
import { peerLinkEnvironment, useDeviceLinkStatuses, useLinkableMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import {
  applyLinkAccess,
  type LinkAccessFailure,
  type LinkDirection,
  planLinkAccess,
} from "./linkAccess.logic";
import { LinkAccessFailures } from "./LinkAccessFailures";
import { LinkAccessPicker } from "./LinkAccessPicker";
import { LinkMachineSelect } from "./LinkMachineSelect";
import { LinkSeveralEnvironmentsAction } from "./LinkSeveralEnvironments";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSearchableSetting } from "./settingsSearch";

// Console log label for the atom command.
const UNLINK_COMMAND_LABEL = "unlink environment";

const failureToast = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "error", title, description }));

export function LinkedEnvironmentsSettings({
  environmentId,
  environmentLabel,
  isSearchTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly isSearchTarget: boolean;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const links = useEnvironmentQuery(
    peerLinkEnvironment.list({ environmentId, input: {} }),
    useMessages(),
  );
  // Links made outside this client bump nothing the shared list reads, so showing the panel
  // asks again. Listing probes every linked environment, too costly for a timer nobody asked for.
  // A list still loading counts as read now, so the next return to the window asks again.
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const search = searchableSetting("linked-environments");
  const { environments } = useEnvironments();
  const status = useDeviceLinkStatuses(canLink ? [environmentId] : []).get(environmentId);
  const unlinked = unlinkedComputers(status).filter(
    (computer) =>
      links.data?.links.every((link) => link.environmentId !== computer.environmentId) === true,
  );
  const otherMachines = environments.length - 1;
  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={
        environmentLabel === null ? (
          search.title
        ) : (
          <>
            {search.title}
            {" · "}
            <span dir={textDirection(environmentLabel)}>{environmentLabel}</span>
          </>
        )
      }
      // A batch needs at least two other machines this app has saved.
      headerAction={
        canLink ? (
          <div className="flex items-center gap-2">
            {otherMachines > 1 ? (
              <LinkSeveralEnvironmentsAction environmentId={environmentId} />
            ) : null}
            <LinkEnvironmentAction environmentId={environmentId} />
          </div>
        ) : null
      }
    >
      {links.error ? (
        <SettingsRow title={gt`Could not load server links`} description={links.error} />
      ) : !links.data ? (
        <SettingsRow title={gt`Loading server links…`} role="status" />
      ) : links.data.links.length === 0 && unlinked.length === 0 ? (
        <SettingsRow
          title={gt`No server links`}
          description={gt`Link another machine running Quotient, such as a VPS, so agents here can launch and drive threads there.`}
        />
      ) : (
        <>
          {links.data.links.map((link) => (
            <LinkedEnvironmentRow
              key={link.environmentId}
              environmentId={environmentId}
              link={link}
            />
          ))}
          {unlinked.map((computer) => (
            <UnlinkedComputerRow
              key={computer.environmentId}
              environmentId={environmentId}
              computer={computer}
              label={
                environments.find((entry) => entry.environmentId === computer.environmentId)
                  ?.label ?? computer.name
              }
            />
          ))}
        </>
      )}
    </SettingsSection>
  );
}

function LinkedEnvironmentRow({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const health = peerLinkHealth(link, DateTime.makeUnsafe(nowMinute));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const { busy, forget } = useForgetPeerLink(environmentId, link);
  const status = peerLinkStatusText(health, gt);
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={status}
              dotClassName={
                health.kind === "reachable"
                  ? health.expiresInDays === null
                    ? "bg-success"
                    : "bg-warning"
                  : health.kind === "expired" || health.kind === "failing"
                    ? "bg-destructive"
                    : "bg-muted-foreground/30"
              }
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground" dir={textDirection(link.label)}>
              {link.label}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {m(accessConfig[link.access].label)} · {status}
          </p>
          <p className="truncate text-xs text-muted-foreground/80">
            {link.overRelay === true ? gt`Encrypted relay` : link.urls.join(", ")}
          </p>
        </div>
        {canUnlink ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => void forget()}
            >
              {busy ? gt`Forgetting…` : gt`Forget`}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A paired computer this environment is not linked to, with why. */
function UnlinkedComputerRow({
  environmentId,
  computer,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly computer: UnlinkedComputer;
  readonly label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-sm font-medium text-foreground" dir={textDirection(label)}>
            {label}
          </h3>
          <p className="text-xs text-muted-foreground">{environmentLinkText(computer.state, m)}</p>
        </div>
        {canLink ? (
          <LinkEnvironmentDialog
            environmentId={environmentId}
            target={computer.environmentId}
            open={open}
            onOpenChange={setOpen}
            trigger={
              <DialogTrigger
                render={
                  <Button size="xs" variant="outline">
                    {gt({ context: "verb, links an environment" })`Link`}
                  </Button>
                }
              />
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function LinkEnvironmentAction({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <LinkEnvironmentDialog
      environmentId={environmentId}
      open={open}
      onOpenChange={setOpen}
      trigger={
        <DialogTrigger
          render={
            <Button size="xs" variant="default">
              <PlusIcon className="size-3" />
              {gt({ context: "verb, links an environment" })`Link`}
            </Button>
          }
        />
      }
    />
  );
}

/**
 * The one link flow: one confirmation, then the app introduces the two computers over the
 * encrypted relay and they link each other. For a pair linked already it sets the access instead.
 */
export function LinkEnvironmentDialog({
  environmentId,
  open,
  onOpenChange,
  trigger = null,
  target: preset = null,
  targetLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger?: ReactNode;
  /** The computer to link to, when something other than the dialog's own button picked it. */
  readonly target?: EnvironmentId | null;
  /** What to call a `target` this app is not connected to. */
  readonly targetLabel?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  // Named in the title: from the map, nothing else on screen says which machine is linking.
  const source = useEnvironment(environmentId);
  const machines = useLinkableMachines(environmentId, open);
  const links = useEnvironmentQuery(
    open ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const { end, introduce } = useIntroduce();
  const [choice, setChoice] = useState<EnvironmentId | null>(preset);
  const [access, setAccess] = useState<AuthMcpClientAccess | null>(null);
  const [step, setStep] = useState<IntroduceStep | "access" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Two presses can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const accessIO = useLinkAccessIO();
  // The directions a new link sets, kept while it is retried: by then they are there already.
  const [pending, setPending] = useState<{
    readonly target: EnvironmentId;
    readonly plan: ReadonlyArray<LinkDirection>;
  } | null>(null);
  const [accessFailures, setAccessFailures] = useState<ReadonlyArray<LinkAccessFailure>>([]);
  const busy = step !== null;
  const machine = machines.find((candidate) => candidate.environmentId === choice) ?? null;
  const ends =
    choice === null
      ? null
      : ([end(environmentId), end(choice, machine?.label ?? targetLabel)] as const);
  const block = ends === null ? null : introduceBlock(ends);
  const retried = pending !== null && pending.target === choice ? pending.plan : null;
  const linked = retried === null && machine?.linked === true;
  const current = linked
    ? (links.data?.links.find((entry) => entry.environmentId === choice)?.access ?? null)
    : null;
  // The target's own links, to say before linking whether its link back is there already.
  const targetLinks = useEnvironmentQuery(
    open && !linked && block === null && choice !== null
      ? peerLinkEnvironment.list({ environmentId: choice, input: {} })
      : null,
  );
  const keepsLinkBack =
    retried !== null
      ? retried.every((direction) => direction.from.environmentId === environmentId)
      : targetLinks.data?.links.some(
          (entry) => entry.environmentId === environmentId && entry.status !== "expired",
        );
  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setChoice(preset);
      setAccess(null);
      setProblem(null);
      setPending(null);
      setAccessFailures([]);
    }
  };
  const submit = async () => {
    if (inFlight.current || ends === null || block !== null) return;
    inFlight.current = true;
    setProblem(null);
    setAccessFailures([]);
    setStep("pairing");
    const [from, to] = ends;
    const plan = linked
      ? null
      : (retried ??
        (await planLinkAccess({ ends, picked: access !== null, read: accessIO.read })));
    if (plan !== null) setPending({ target: to.environmentId, plan });
    const outcome = await introduce(ends, setStep);
    let failure = introduceOutcomeText(outcome, m);
    let notSet: ReadonlyArray<LinkAccessFailure> = [];
    // The two link each other on their own; another level replaces a link made that way.
    if (failure === null && plan !== null) {
      setStep("access");
      notSet = await applyLinkAccess({ plan, access: access ?? "approval-required", io: accessIO });
    } else if (failure === null && access !== null && access !== current) {
      setStep("access");
      failure = await accessIO.set(from, to, access);
    }
    inFlight.current = false;
    setStep(null);
    if (failure !== null || notSet.length > 0) {
      setProblem(failure);
      setAccessFailures(notSet);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Linked ${{ source: from.label }} and ${{ target: to.label }}`,
    });
    handleOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        handleOpenChange(next);
      }}
    >
      {trigger}
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {source === null ? (
              <T>Link an environment</T>
            ) : ends === null ? (
              gt`Link ${{ label: source.label }} to another machine`
            ) : (
              gt`Link ${{ source: source.label }} and ${{ target: ends[1].label }}`
            )}
          </DialogTitle>
          <DialogDescription>
            <T>
              Agents on each computer can then work on the other over the encrypted relay, with the
              access you pick. You can forget a link later in Linked environments.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {preset === null ? (
              <LinkMachineSelect
                machines={machines}
                value={choice}
                disabled={busy}
                onChange={(next) => {
                  setChoice(next);
                  setAccess(null);
                  setProblem(null);
                  setPending(null);
                  setAccessFailures([]);
                }}
              />
            ) : null}
            {linked ? (
              <>
                <p className="text-xs text-muted-foreground">
                  <T>Already linked. You can change what agents here may do there.</T>
                </p>
                <LinkAccessPicker
                  value={access ?? current ?? "full-access"}
                  onChange={setAccess}
                  disabled={busy || block !== null}
                />
              </>
            ) : ends !== null ? (
              <>
                <LinkAccessPicker
                  value={access ?? "approval-required"}
                  onChange={setAccess}
                  disabled={busy || block !== null}
                  bothWays={keepsLinkBack !== true}
                />
                <p className="text-xs text-muted-foreground">
                  {keepsLinkBack === true ? (
                    gt`${{ target: ends[1].label }} already links to ${{ source: ends[0].label }}. That link keeps its access.`
                  ) : keepsLinkBack === false ? (
                    <T>One choice for both directions.</T>
                  ) : (
                    <T>
                      One choice for every link made now. Links that already exist keep their
                      access.
                    </T>
                  )}
                </p>
              </>
            ) : null}
            {block !== null ? (
              <p className="text-xs text-warning" role="status">
                {introduceBlockText(block, m)}
              </p>
            ) : null}
            {step !== null ? (
              <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                <Spinner className="size-3.5" />
                {step === "pairing" ? (
                  <T>Pairing the two computers…</T>
                ) : step === "linking" ? (
                  <T>Waiting for the link…</T>
                ) : (
                  <T>Setting the access…</T>
                )}
              </p>
            ) : null}
            {problem !== null ? (
              <p className="text-xs text-destructive" role="alert">
                {problem}
              </p>
            ) : null}
            {accessFailures.length > 0 ? (
              <div role="alert">
                <LinkAccessFailures failures={accessFailures} />
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={busy || ends === null || block !== null} onClick={() => void submit()}>
            {busy ? gt`Linking…` : gt({ context: "verb, links an environment" })`Link`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** What a link's health means for the user, in a sentence. */
export function peerLinkStatusText(health: PeerLinkHealth, gt: ReturnType<typeof useGT>): string {
  return health.kind === "expired"
    ? gt`Expired. Link it again to renew.`
    : health.kind === "unreachable"
      ? (health.detail ?? gt`Not answering right now.`)
      : health.kind === "failing"
        ? health.detail
        : health.expiresInDays !== null
          ? gt`${plural(
              { days: health.expiresInDays },
              {
                one: part`Expires in ${{ days: health.expiresInDays }} day. Link it again to renew.`,
                other: part`Expires in ${{ days: health.expiresInDays }} days. Link it again to renew.`,
              },
            )}`
          : gt`Reachable`;
}

/** Forgets `link` from `environmentId` after the user confirms. */
export function useForgetPeerLink(environmentId: EnvironmentId, link: PeerLinkSummary) {
  const gt = useGT();
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, { label: UNLINK_COMMAND_LABEL });
  const [busy, setBusy] = useState(false);
  const forget = async () => {
    const confirmed = await (requestConfirmDialog(
      gt`Forget ${{ label: link.label }}? Agents here stop working there, and their session on ${{ label: link.label }} ends too if it answers.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    const result = await unlink({ environmentId, input: { environmentId: link.environmentId } });
    setBusy(false);
    if (result._tag === "Success") {
      if (result.value.removed && result.value.endedThere !== true) {
        toastManager.add({
          type: "warning",
          title: gt`${{ label: link.label }} did not answer`,
          description: gt`Revoke "Quotient · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(gt`Could not forget the link`, String(squashAtomCommandFailure(result)));
    }
  };
  return { busy, forget };
}
