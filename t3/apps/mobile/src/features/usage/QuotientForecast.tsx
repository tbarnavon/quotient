import {
  type QuotientForecast,
  quotaCardKeys,
  quotaForecastText,
  quotaKey,
  quotientForecasts,
} from "@t3tools/client-runtime/quotient-usage";
import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react-native";
import { createContext, use } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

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
  fine: {
    icon: "checkmark.circle",
    tint: "accent-foreground-muted",
    text: "text-foreground-muted",
  },
  tight: {
    icon: "exclamationmark.triangle",
    tint: "accent-warning-foreground",
    text: "text-warning-foreground",
  },
  out: {
    icon: "exclamationmark.circle",
    tint: "accent-danger-foreground",
    text: "text-danger-foreground",
  },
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
  environment,
}: {
  readonly forecast: QuotientForecast;
  readonly now: number;
  readonly environment: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const style = STATE_STYLE[forecast.state];
  const text = quotaForecastText(forecast, now, locale, m);
  return (
    <View className="flex-row items-start gap-1.5">
      <View className="pt-0.5">
        <SymbolView name={style.icon} size={14} tintColorClassName={style.tint} />
      </View>
      <Text className={`min-w-0 flex-1 text-sm ${style.text}`}>
        {environment === null ? text : gt`${{ environment }}: ${{ forecast: text }}`}
      </Text>
    </View>
  );
}

type Pool = Parameters<typeof quotaCardKeys>[0];

export function QuotientForecastLines({
  pool,
  now,
}: {
  readonly pool: Pool;
  readonly now: number;
}) {
  const scope = use(QuotientForecastContext);
  if (scope === null) return null;
  const keys = new Set(quotaCardKeys(pool));
  return scope.sources.map((source) => (
    <SourceLines
      key={JSON.stringify([source.environmentId, source.instanceId])}
      source={source}
      window={scope.window}
      keys={keys}
      now={now}
      showEnvironment={scope.sources.length > 1}
    />
  ));
}

function SourceLines({
  source,
  window,
  keys,
  now,
  showEnvironment,
}: {
  readonly source: QuotientSource;
  readonly window: QuotientUsageWindow;
  readonly keys: ReadonlySet<string>;
  readonly now: number;
  readonly showEnvironment: boolean;
}) {
  const { data } = useDashboard(source, window);
  return quotientForecasts(data)
    .filter((forecast) => keys.has(quotaKey(source.environmentId, forecast.windowId)))
    .map((forecast) => (
      <ForecastSentence
        key={forecast.key}
        forecast={forecast}
        now={now}
        environment={showEnvironment ? source.environmentLabel : null}
      />
    ));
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
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="text-sm text-foreground-muted">
          {gt`${{ environment }}: could not load forecasts.`}
        </Text>
        <Button size="compact" label={gt`Retry`} onPress={refresh} />
      </View>
    );
  }
  if (data === null) {
    return isPending ? (
      <Text className="text-sm text-foreground-muted">
        {gt`Estimating how long your limits will last…`}
      </Text>
    ) : null;
  }
  const forecasts = quotientForecasts(data).filter(
    (forecast) => !shownKeys.has(quotaKey(source.environmentId, forecast.windowId)),
  );
  if (forecasts.length === 0) return null;
  return (
    <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
      <Text accessibilityRole="header" className="text-base font-t3-medium text-foreground">
        {gt`Other limits · ${{ environment }}`}
      </Text>
      {forecasts.map((forecast) => {
        const { subscription } = forecast;
        // No card above shows how much is left or when it resets.
        const percent = Math.max(0, Math.round(100 - forecast.percent));
        const duration = formatDuration(Math.max(0, forecast.resetsAt - now), m);
        return (
          <View key={forecast.key} className="gap-1">
            <Text className="text-sm font-t3-medium text-foreground">
              {forecast.fiveHour
                ? gt`${{ subscription }} · 5-hour limit`
                : gt`${{ subscription }} · Weekly limit`}
            </Text>
            <Text className="text-sm tabular-nums text-foreground">
              {gt`${{ percent }}% left · resets in ${{ duration }}`}
            </Text>
            <ForecastSentence forecast={forecast} now={now} environment={null} />
          </View>
        );
      })}
    </View>
  );
}
