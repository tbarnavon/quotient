import {
  introduceBlock,
  type IntroduceOutcome,
  introduceOutcomeText,
} from "@t3tools/client-runtime/introduce";
import {
  linkBatchBlockLabel,
  linkBatchCandidates,
  linkBatchSummary,
  linkListState,
  runLinkBatch,
} from "@t3tools/client-runtime/link-batch";
import type { LinkableMachine } from "@t3tools/client-runtime/link-request";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, plural, part, n } from "gt-react";
import { useId, useRef, useState } from "react";

import { useEnvironments } from "~/state/environments";
import { useIntroduce } from "~/state/introduce";
import { useLinkAccessIO } from "~/state/linkAccess";
import { peerLinkEnvironment, useLinkableMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  applyLinkAccess,
  type LinkAccessFailure,
  type LinkDirection,
  planLinkAccess,
} from "./linkAccess.logic";
import { LinkAccessFailures } from "./LinkAccessFailures";
import { LinkAccessPicker } from "./LinkAccessPicker";

const NO_MACHINES: ReadonlySet<EnvironmentId> = new Set();
const NO_OUTCOMES: ReadonlyMap<EnvironmentId, IntroduceOutcome> = new Map();
const NO_FAILURES: ReadonlyMap<EnvironmentId, ReadonlyArray<LinkAccessFailure>> = new Map();

export function LinkSeveralEnvironmentsAction({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        <T>Link several…</T>
      </Button>
      <LinkSeveralEnvironmentsDialog
        environmentId={environmentId}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

/** Links the machines this app already reaches in one go, introducing them one after another. */
export function LinkSeveralEnvironmentsDialog({
  environmentId,
  open,
  onOpenChange,
  preset,
  presetOnly = false,
  labels,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Machines picked before the dialog opened. Those a batch cannot link stay unticked. */
  readonly preset?: ReadonlyArray<EnvironmentId>;
  /** Lists only the `preset` machines: they were picked for this link, not as a suggestion. */
  readonly presetOnly?: boolean;
  /** Names of `preset` machines this app has no entry for, so they are listed with the reason. */
  readonly labels?: ReadonlyMap<EnvironmentId, string>;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const sourceLabel = useEnvironments().environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.label;
  const known = useLinkableMachines(environmentId, open);
  const machines = [
    ...(presetOnly && preset !== undefined
      ? known.filter((machine) => preset.includes(machine.environmentId))
      : known),
    // Picked on the map, but only another machine's link names them.
    ...(preset ?? [])
      .filter((id) => known.every((machine) => machine.environmentId !== id))
      .map(
        (id): LinkableMachine => ({
          environmentId: id,
          label: labels?.get(id) ?? id,
          machine: "server",
          connected: false,
          connectOnly: false,
          linked: false,
          saved: null,
          urls: [],
        }),
      ),
  ];
  // The same shared list `useLinkableMachines` reads `linked` from.
  const links = useEnvironmentQuery(
    open ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const linksState = linkListState(links);
  const writable = useEnvironmentsWithScope(machines, AuthAccessWriteScope);
  const { end, introduce } = useIntroduce();
  const [selected, setSelected] = useState<ReadonlySet<EnvironmentId>>(() => new Set(preset));
  const [outcomes, setOutcomes] = useState(NO_OUTCOMES);
  const [linking, setLinking] = useState(NO_MACHINES);
  const accessIO = useLinkAccessIO();
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  const [accessFailures, setAccessFailures] = useState(NO_FAILURES);
  // What each machine's link sets, kept for a retry: by then part of it may be there already.
  const plans = useRef(new Map<EnvironmentId, ReadonlyArray<LinkDirection>>());
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const candidates = linkBatchCandidates(machines, writable, linksState);
  const selectable = candidates.flatMap(({ machine, blocked }) =>
    blocked === null && outcomes.get(machine.environmentId)?.kind !== "linked" ? [machine] : [],
  );
  const chosen = selectable.filter((machine) => selected.has(machine.environmentId));
  const busy = linking.size > 0;
  const summary = linkBatchSummary(outcomes);

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setSelected(NO_MACHINES);
      setOutcomes(NO_OUTCOMES);
      setAccess("approval-required");
      setAccessFailures(NO_FAILURES);
      plans.current.clear();
    }
  };
  const toggle = (id: EnvironmentId, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const submit = async () => {
    if (inFlight.current || chosen.length === 0) return;
    inFlight.current = true;
    setLinking(new Set(chosen.map((machine) => machine.environmentId)));
    const results = await runLinkBatch({
      machines: chosen.map((machine) => machine.environmentId),
      introduce: async (id) => {
        const ends = [
          end(environmentId),
          end(id, chosen.find((machine) => machine.environmentId === id)?.label),
        ] as const;
        // Nothing is read from a machine that cannot be linked anyway.
        const plan =
          plans.current.get(id) ??
          (introduceBlock(ends) === null
            ? await planLinkAccess({ ends, picked: true, read: accessIO.read })
            : null);
        if (plan !== null) plans.current.set(id, plan);
        const outcome = await introduce(ends);
        if (outcome.kind === "linked" && plan !== null) {
          const failures = await applyLinkAccess({ plan, access, io: accessIO });
          if (failures.length > 0) {
            setAccessFailures((current) => new Map(current).set(id, failures));
          }
        }
        return outcome;
      },
      onOutcome: (id, outcome) => {
        setOutcomes((current) => new Map(current).set(id, outcome));
        setLinking((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      },
    });
    links.refresh();
    inFlight.current = false;
    setLinking(NO_MACHINES);
    // What failed stays picked, so linking again retries only those.
    setSelected(new Set(linkBatchSummary(results).failed));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        handleOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {sourceLabel === undefined
              ? gt`Link several environments`
              : gt`Link several machines from ${{ source: sourceLabel }}`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Agents here and on each computer you pick can then work on each other over the
              encrypted relay, with the access you pick. You can forget a link later in Linked
              environments.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>This app knows no other machines. Add them under Environments first.</T>
              </p>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Machines</T>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={busy || selectable.length === 0}
                    onClick={() =>
                      setSelected(
                        chosen.length === selectable.length
                          ? NO_MACHINES
                          : new Set(selectable.map((machine) => machine.environmentId)),
                      )
                    }
                  >
                    {chosen.length === selectable.length && selectable.length > 0
                      ? gt`Select none`
                      : gt`Select all`}
                  </Button>
                </div>
                {linksState === "loaded" ? null : (
                  <div
                    role="status"
                    className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                  >
                    {linksState === "loading" ? (
                      <T>Checking which machines are already linked…</T>
                    ) : (
                      <>
                        <span className="text-destructive">
                          {gt`Could not check which machines are already linked, so none can be picked: ${{ error: links.error ?? "" }}`}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={links.isPending}
                          onClick={links.refresh}
                        >
                          <T>Retry</T>
                        </Button>
                      </>
                    )}
                  </div>
                )}
                <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
                  {candidates.map(({ machine, blocked }) => {
                    const id = machine.environmentId;
                    const outcome = outcomes.get(id);
                    const available = blocked === null && outcome?.kind !== "linked";
                    const failure = outcome === undefined ? null : introduceOutcomeText(outcome, m);
                    const notSet = accessFailures.get(id);
                    const status = linking.has(id)
                      ? gt`Linking…`
                      : outcome?.kind === "linked"
                        ? gt({ context: "status of a machine that was just linked" })`Linked`
                        : outcome !== undefined
                          ? gt`Not linked`
                          : blocked === null
                            ? null
                            : linkBatchBlockLabel(blocked, m);
                    return (
                      <li key={id}>
                        <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm has-data-disabled:cursor-default">
                          <Checkbox
                            checked={available && selected.has(id)}
                            disabled={busy || !available}
                            onCheckedChange={(checked) => toggle(id, checked)}
                          />
                          <EnvironmentMachineIcon
                            kind={machine.machine}
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{machine.label}</span>
                            {failure === null ? null : (
                              <span className="block text-xs text-destructive">{failure}</span>
                            )}
                            {notSet === undefined ? null : (
                              <LinkAccessFailures failures={notSet} />
                            )}
                          </span>
                          {status === null ? null : (
                            <span
                              className={
                                failure !== null
                                  ? "shrink-0 text-xs text-destructive"
                                  : "shrink-0 text-xs text-muted-foreground"
                              }
                            >
                              {status}
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {candidates.length === 0 ? null : (
              <>
                <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} bothWays />
                <p className="text-xs text-muted-foreground">
                  <T>
                    One choice for every link made now. Links that already exist keep their access.
                  </T>
                </p>
              </>
            )}
            {accessFailures.size > 0 && !busy ? (
              <p role="alert" className="text-xs text-destructive">
                <T>Some access levels were not set.</T>
              </p>
            ) : null}
            {outcomes.size > 0 && !busy ? (
              <p role="status" className="text-xs text-muted-foreground">
                {summary.failed.length === 0
                  ? gt`${plural(
                      { linked: summary.linked },
                      {
                        one: part`Linked ${n} machine.`,
                        other: part`Linked ${n} machines.`,
                      },
                    )}`
                  : gt`Linked ${{ linked: summary.linked }} of ${{ total: outcomes.size }}. The ones that failed stay selected, so you can try them again.`}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            {outcomes.size > 0 ? gt`Done` : gt`Cancel`}
          </DialogClose>
          {outcomes.size > 0 && !busy && chosen.length === 0 ? null : (
            <Button form={formId} type="submit" disabled={busy || chosen.length === 0}>
              {busy
                ? gt`Linking…`
                : gt`${plural(
                    { count: chosen.length },
                    {
                      one: part`Link ${n} machine`,
                      other: part`Link ${n} machines`,
                    },
                  )}`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
