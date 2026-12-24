import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

/** The records behind the quota estimates, with a restart for when a provider changes its limits. */
export function QuotientUsageData({
  environmentId,
  environmentLabel,
  instanceId,
  window,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly window: QuotientUsageWindow;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const { data } = useEnvironmentQuery(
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
  // An older core has no such records to show.
  if (data === null || data.subscriptions.length === 0) return null;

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
          gt`Could not reset the usage data.`,
      );
    }
  };
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });

  return (
    <section className="mt-6 flex flex-col gap-3">
      <div>
        <h2 className="text-sm font-medium text-foreground">{gt`Data behind the estimates`}</h2>
        <p className="text-xs text-muted-foreground">
          {gt`Reset a subscription when its limits change, during a promotion for example. Its estimates start over from then; your usage history stays.`}
        </p>
      </div>
      {failure === null ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </p>
      )}
      {data.subscriptions.map(({ subscription, resetAt, readings, firstReadingAt, models }) => (
        <div key={subscription} className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm text-foreground">{subscription}</h3>
            <p className="text-xs text-muted-foreground">
              {environmentLabel}
              {" · "}
              {resetAt !== null
                ? gt`Reset on ${{ date: date.format(resetAt) }}`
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
                  aria-label={gt`Undo the reset of ${{ subscription }}`}
                  onClick={() => void save(subscription, false)}
                >
                  {gt`Undo reset`}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={saving}
                aria-label={gt`Reset the estimates of ${{ subscription }}`}
                onClick={() => void save(subscription, true)}
              >
                {gt({ context: "verb, button" })`Reset`}
              </Button>
            </div>
          ) : null}
        </div>
      ))}
    </section>
  );
}
