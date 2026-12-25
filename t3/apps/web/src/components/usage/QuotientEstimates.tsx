import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  formatQuotaRate,
  quotaRateGroups,
  subscriptionName,
} from "@t3tools/client-runtime/quotient-usage";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { QuotientUsageWindow } from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import type { QuotientSource } from "./QuotientForecast";

/** Detail behind the forecasts: cost per model, then the records themselves. Both start closed. */
export function QuotientEstimates({
  sources,
  window,
}: {
  readonly sources: readonly QuotientSource[];
  readonly window: QuotientUsageWindow;
}) {
  const gt = useGT();
  if (sources.length === 0) return null;
  const several = sources.length > 1;
  const key = (source: QuotientSource) =>
    JSON.stringify([source.environmentId, source.instanceId]);
  return (
    <div className="mt-8 flex flex-col">
      <Disclosure title={gt`How fast each model uses your limits`}>
        <p className="text-xs text-muted-foreground">
          {gt`Estimated share of a limit that 1 million tokens use, from your recent use. Lower goes further.`}
        </p>
        {sources.map((source) => (
          <Rates key={key(source)} source={source} window={window} several={several} />
        ))}
      </Disclosure>
      <Disclosure title={gt`Manage estimate data`}>
        <p className="text-xs text-muted-foreground">
          {gt`Forecasts and model estimates are built from these records. When a subscription's limits change, during a promotion for example, start its estimates over. Nothing is deleted and your usage history stays.`}
        </p>
        {sources.map((source) => (
          <RecordedData key={key(source)} source={source} window={window} several={several} />
        ))}
      </Disclosure>
    </div>
  );
}

function Disclosure({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <Collapsible className="border-t border-border/60">
      <h2>
        <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-sm py-3 text-left text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground group-data-[panel-open]:rotate-90"
          />
          {title}
        </CollapsibleTrigger>
      </h2>
      <CollapsiblePanel>
        <div className="flex flex-col gap-4 ps-6 pb-4">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function LoadState({
  error,
  isPending,
  refresh,
}: {
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  if (error === null) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {isPending ? gt`Loading…` : gt`Nothing to show yet.`}
      </p>
    );
  }
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-destructive-foreground">{error}</span>
      <Button size="xs" variant="outline" onClick={refresh}>
        {gt`Retry`}
      </Button>
    </div>
  );
}

interface SourceProps {
  readonly source: QuotientSource;
  readonly window: QuotientUsageWindow;
  readonly several: boolean;
}

function Rates({ source, window, several }: SourceProps) {
  const gt = useGT();
  const locale = useLocale();
  const { environmentId, environmentLabel, instanceId } = source;
  const query = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
  if (query.data === null || query.error !== null) return <LoadState {...query} />;
  const groups = quotaRateGroups(query.data);
  if (groups.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {several
          ? gt`${{ environment: environmentLabel }}: not enough recorded use yet to estimate models.`
          : gt`Not enough recorded use yet to estimate models.`}
      </p>
    );
  }
  return groups.map(({ subscription, name, rows }) => (
    <table key={subscription} className="w-full max-w-xl table-fixed text-sm">
      <caption className="pb-1 text-left text-xs font-medium text-foreground">
        {several ? `${name} · ${environmentLabel}` : name}
      </caption>
      <thead>
        <tr className="border-b border-border text-xs text-muted-foreground">
          <th scope="col" className="py-1.5 text-left font-normal">
            {gt`Model`}
          </th>
          <th scope="col" className="w-20 py-1.5 text-right font-normal">
            {gt`5-hour`}
          </th>
          <th scope="col" className="w-20 py-1.5 text-right font-normal">
            {gt`Weekly`}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key} className="border-b border-border/50 tabular-nums">
            <th scope="row" className="py-1.5 text-left font-normal wrap-anywhere">
              {row.model}
              {row.lowConfidence ? (
                <span className="block text-xs text-muted-foreground">{gt`Rough: little data`}</span>
              ) : null}
            </th>
            <td className="py-1.5 text-right">{formatQuotaRate(row.fiveHour, locale)}</td>
            <td className="py-1.5 text-right">{formatQuotaRate(row.weekly, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ));
}

function RecordedData({ source, window, several }: SourceProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const { environmentId, environmentLabel, instanceId } = source;
  const query = useEnvironmentQuery(
    serverEnvironment.quotientUsageData({ environmentId, input: { instanceId } }),
  );
  const dashboard = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
  const command = serverEnvironment.updateQuotientUsageData;
  const canWrite = useAtomValue(command.permissionAtom(environmentId));
  const run = useAtomCommand(command, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Kept after close so the dialog's text survives its exit animation.
  const [subject, setSubject] = useState("");
  const [confirming, setConfirming] = useState(false);
  if (query.data === null) return <LoadState {...query} />;

  const save = async (subscription: string, reset: boolean) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setFailure(null);
    const result = await run({
      environmentId,
      input: { instanceId, change: { subscription, reset } },
    });
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Success") {
      // The rates and forecasts on this page rest on the same records.
      dashboard.refresh();
    } else if (!isAtomCommandInterrupted(result)) {
      setFailure(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not change the estimate data.`,
      );
    }
  };
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const subjectName = subscriptionName(subject, dashboard.data?.emails);

  return (
    <div className="flex flex-col gap-3">
      {several ? (
        <h3 className="text-xs font-medium text-foreground">{environmentLabel}</h3>
      ) : null}
      {failure === null ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </p>
      )}
      {query.data.subscriptions.length === 0 ? (
        <p className="text-xs text-muted-foreground">{gt`Nothing recorded yet.`}</p>
      ) : null}
      {query.data.subscriptions.map(
        ({ subscription, resetAt, readings, firstReadingAt, models }) => {
          const name = subscriptionName(subscription, dashboard.data?.emails);
          return (
            <div key={subscription} className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-48 flex-1">
                <h4 className="text-sm text-foreground">{name}</h4>
                <p className="text-xs text-muted-foreground">
                  {resetAt !== null
                    ? gt`Started over on ${{ date: date.format(resetAt) }}`
                    : firstReadingAt !== null
                      ? gt`Since ${{ date: date.format(firstReadingAt) }}`
                      : gt`Last 30 days`}
                  {" · "}
                  {gt`${{ count: number.format(readings) }} quota readings`}
                </p>
                {models.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{gt`No calls recorded yet`}</p>
                ) : (
                  <ul className="text-xs text-muted-foreground tabular-nums">
                    {models.map(({ model, calls, tokens }) => (
                      <li key={model} className="wrap-anywhere">
                        {gt`${{ model }}: ${{ calls: number.format(calls) }} calls, ${{ tokens: number.format(tokens) }} tokens`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {canWrite ? (
                <div className="flex shrink-0 gap-1">
                  {resetAt === null ? null : (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving}
                      aria-label={gt`Undo starting over for ${{ name }}`}
                      onClick={() => void save(subscription, false)}
                    >
                      {gt`Undo`}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    aria-label={gt`Start the estimates of ${{ name }} over`}
                    onClick={() => {
                      setSubject(subscription);
                      setConfirming(true);
                    }}
                  >
                    {gt`Start over…`}
                  </Button>
                </div>
              ) : null}
            </div>
          );
        },
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Start estimates over for ${{ name: subjectName }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`Its forecasts and model estimates disappear until there is enough new use. Nothing is deleted, and you can undo this.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
            <Button
              disabled={saving || !canWrite}
              onClick={() => {
                setConfirming(false);
                void save(subject, true);
              }}
            >
              {gt`Start over`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
