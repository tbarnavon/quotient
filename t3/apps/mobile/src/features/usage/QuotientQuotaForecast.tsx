import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { quotaForecastRows } from "@t3tools/client-runtime/provider-clients";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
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
  const locale = useFormattingLocale();
  const { data } = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
  const forecasts = quotaForecastRows(data);
  if (forecasts.length === 0) return null;

  // Rounded to the hour: the pace is too rough an estimate for minutes.
  const time = new Intl.DateTimeFormat(locale, { weekday: "long", hour: "numeric" });
  return (
    <View className="gap-2">
      <Text className="text-sm font-t3-medium text-foreground">
        {gt`At the current pace (estimate)`}
      </Text>
      {forecasts.map(({ key, subscription, fiveHour, reachesAt, resetsAt }) => {
        const when = time.format(reachesAt ?? resetsAt);
        return (
          <View key={key} className="gap-0.5">
            <Text className="text-sm text-foreground">
              {reachesAt === null
                ? fiveHour
                  ? gt`${{ subscription }}: the 5-hour limit lasts until its reset, ${{ when }}`
                  : gt`${{ subscription }}: the weekly limit lasts until its reset, ${{ when }}`
                : fiveHour
                  ? gt`${{ subscription }}: the 5-hour limit will be reached around ${{ when }}`
                  : gt`${{ subscription }}: the weekly limit will be reached around ${{ when }}`}
            </Text>
            <Text className="text-xs text-foreground-muted">{environmentLabel}</Text>
          </View>
        );
      })}
    </View>
  );
}
