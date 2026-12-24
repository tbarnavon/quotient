import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { quotaForecastRows } from "@t3tools/client-runtime/provider-clients";
import { useGT, useLocale } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** When each quota window runs out if use goes on at the recent pace. */
export function QuotientQuotaForecast({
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
  const locale = useLocale();
  const { data } = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
  const forecasts = quotaForecastRows(data);
  if (forecasts.length === 0) return null;

  // Rounded to the hour: the pace is too rough an estimate for minutes.
  const time = new Intl.DateTimeFormat(locale, { weekday: "long", hour: "numeric" });
  return (
    <section className="mt-6 flex flex-col gap-2">
      <h2 className="text-sm font-medium text-foreground">{gt`At the current pace (estimate)`}</h2>
      {forecasts.map(({ key, subscription, fiveHour, reachesAt, resetsAt }) => {
        const when = time.format(reachesAt ?? resetsAt);
        return (
          <div key={key} className="flex flex-col">
            <p className="text-sm text-foreground">
              {reachesAt === null
                ? fiveHour
                  ? gt`${{ subscription }}: the 5-hour limit lasts until its reset, ${{ when }}`
                  : gt`${{ subscription }}: the weekly limit lasts until its reset, ${{ when }}`
                : fiveHour
                  ? gt`${{ subscription }}: the 5-hour limit will be reached around ${{ when }}`
                  : gt`${{ subscription }}: the weekly limit will be reached around ${{ when }}`}
            </p>
            <p className="text-xs text-muted-foreground">{environmentLabel}</p>
          </div>
        );
      })}
    </section>
  );
}
