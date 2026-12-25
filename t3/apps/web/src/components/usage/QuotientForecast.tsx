import {
  type QuotientForecast,
  type QuotaCard,
  quotaCardAccounts,
  quotaForecastText,
  quotaKey,
  quotientForecasts,
} from "@t3tools/client-runtime/quotient-usage";
import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import { CircleAlertIcon, CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import { createContext, use } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

export interface QuotientSource {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
}

/** Lets the limit cards show the forecast for their own window. */
export const QuotientForecastContext = createContext<{
  readonly sources: readonly QuotientSource[];
  readonly window: QuotientUsageWindow;
} | null>(null);

const STATE_STYLE = {
  fine: { Icon: CircleCheckIcon, className: "text-muted-foreground" },
  tight: { Icon: TriangleAlertIcon, className: "text-warning-foreground" },
  out: { Icon: CircleAlertIcon, className: "text-destructive-foreground" },
} as const;

function useDashboard(source: QuotientSource, window: QuotientUsageWindow) {
  const { environmentId, instanceId } = source;
  return useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
}

function ForecastSentence({
  forecast,
  now,
  subject,
}: {
  readonly forecast: QuotientForecast;
  readonly now: number;
  /** Whose limit this is, where the place it is shown does not say. */
  readonly subject: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { Icon, className } = STATE_STYLE[forecast.state];
  const text = quotaForecastText(forecast, now, locale, m);
  return (
    <p className={cn("flex items-start gap-1.5 text-xs md:col-span-2", className)}>
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>{subject === null ? text : gt`${{ environment: subject }}: ${{ forecast: text }}`}</span>
    </p>
  );
}

export function QuotientForecastLines({
  pool,
  now,
}: {
  readonly pool: QuotaCard;
  readonly now: number;
}) {
  const scope = use(QuotientForecastContext);
  if (scope === null) return null;
  const accounts = quotaCardAccounts(pool);
  return scope.sources.map((source) => (
    <SourceLines
      key={JSON.stringify([source.environmentId, source.instanceId])}
      source={source}
      window={scope.window}
      accounts={accounts}
      now={now}
      showEnvironment={scope.sources.length > 1}
    />
  ));
}

function SourceLines({
  source,
  window,
  accounts,
  now,
  showEnvironment,
}: {
  readonly source: QuotientSource;
  readonly window: QuotientUsageWindow;
  /** The account of each limit on the card, by key. */
  readonly accounts: ReadonlyMap<string, string | null>;
  readonly now: number;
  readonly showEnvironment: boolean;
}) {
  const { data } = useDashboard(source, window);
  return quotientForecasts(data).flatMap((forecast) => {
    const account = accounts.get(quotaKey(source.environmentId, forecast.windowId));
    if (account === undefined) return [];
    const subject = [account, showEnvironment ? source.environmentLabel : null]
      .filter((name) => name !== null)
      .join(" · ");
    return [
      <ForecastSentence
        key={forecast.key}
        forecast={forecast}
        now={now}
        subject={subject || null}
      />,
    ];
  });
}

/** Loading and failure of the forecasts, and those that no limit card above covers. */
export function QuotientOtherLimits({
  shownKeys,
  now,
}: {
  readonly shownKeys: ReadonlySet<string>;
  readonly now: number;
}) {
  const scope = use(QuotientForecastContext);
  if (scope === null) return null;
  return scope.sources.map((source) => (
    <SourceOtherLimits
      key={JSON.stringify([source.environmentId, source.instanceId])}
      source={source}
      window={scope.window}
      shownKeys={shownKeys}
      now={now}
    />
  ));
}

function SourceOtherLimits({
  source,
  window,
  shownKeys,
  now,
}: {
  readonly source: QuotientSource;
  readonly window: QuotientUsageWindow;
  readonly shownKeys: ReadonlySet<string>;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { data, error, isPending, refresh } = useDashboard(source, window);
  const environment = source.environmentLabel;
  if (error !== null) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">
          {gt`${{ environment }}: could not load forecasts.`}
        </span>
        <Button size="xs" variant="outline" onClick={refresh}>
          {gt`Retry`}
        </Button>
      </div>
    );
  }
  if (data === null) {
    return isPending ? (
      <p role="status" className="text-xs text-muted-foreground">
        {gt`Estimating how long your limits will last…`}
      </p>
    ) : null;
  }
  const forecasts = quotientForecasts(data).filter(
    (forecast) => !shownKeys.has(quotaKey(source.environmentId, forecast.windowId)),
  );
  if (forecasts.length === 0) return null;
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border/60 p-4">
      <h2 className="text-sm font-medium text-foreground">
        {gt`Other limits · ${{ environment }}`}
      </h2>
      {forecasts.map((forecast) => {
        const { subscription } = forecast;
        // No card above shows how much is left or when it resets.
        const percent = Math.max(0, Math.round(100 - forecast.percent));
        const duration = formatDuration(Math.max(0, forecast.resetsAt - now), m);
        return (
          <div key={forecast.key} className="flex flex-col gap-0.5">
            <h3 className="text-xs font-medium text-foreground">
              {forecast.fiveHour
                ? gt`${{ subscription }} · 5-hour limit`
                : gt`${{ subscription }} · Weekly limit`}
            </h3>
            <p className="text-xs text-foreground tabular-nums">
              {gt`${{ percent }}% left · resets in ${{ duration }}`}
            </p>
            <ForecastSentence forecast={forecast} now={now} subject={null} />
          </div>
        );
      })}
    </section>
  );
}
