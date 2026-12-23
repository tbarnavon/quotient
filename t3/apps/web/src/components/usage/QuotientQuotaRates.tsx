import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { quotaRateRows } from "@t3tools/client-runtime/provider-clients";
import { useGT, useLocale } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

export function QuotientQuotaRates({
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
  const rates = quotaRateRows(data);
  if (rates.length === 0) return null;

  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 2 });
  const rate = (value: number | undefined) =>
    value === undefined ? "-" : percent.format(value / 100);
  return (
    <section className="mt-6 flex flex-col gap-2">
      <h2 className="text-sm font-medium text-foreground">
        {gt`Quota used per 1M tokens (estimate)`}
      </h2>
      {rates.map(({ key, subscription, model, fiveHour, weekly, lowConfidence }) => {
        const fiveHourShare = rate(fiveHour);
        const weeklyShare = rate(weekly);
        return (
          <div key={key} className="flex flex-col">
            <dl className="flex items-baseline justify-between gap-4 text-sm text-foreground">
              <dt className="min-w-0 truncate">{model}</dt>
              <dd className="shrink-0 tabular-nums">
                {gt`5-hour ${{ fiveHourShare }} · weekly ${{ weeklyShare }}`}
              </dd>
            </dl>
            <p className="text-xs text-muted-foreground">
              {lowConfidence
                ? gt`${{ environmentLabel }} · ${{ subscription }} · low confidence`
                : gt`${{ environmentLabel }} · ${{ subscription }}`}
            </p>
          </div>
        );
      })}
    </section>
  );
}
