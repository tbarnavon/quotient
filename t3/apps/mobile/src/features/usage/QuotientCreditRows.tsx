import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { quotaRateRows, quotientProviderAppearance } from "@t3tools/client-runtime/provider-clients";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { reportedSubscriptionCredits } from "./usageDetails";

export function QuotientCreditRows({
  environmentId,
  environmentLabel,
  instanceId,
  window,
  showCredits,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly window: QuotientUsageWindow;
  readonly showCredits: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { data } = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({
      environmentId,
      input: { instanceId, window },
    }),
  );
  const credits = showCredits ? reportedSubscriptionCredits(data) : [];
  const rates = quotaRateRows(data);
  if (!data || (credits.length === 0 && rates.length === 0)) return null;

  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: window.timeZone,
  });
  const from = date.format(data.period.from);
  const to = date.format(data.period.to);
  const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 2 });
  const rate = (value: number | undefined) =>
    value === undefined ? "-" : percent.format(value / 100);
  return (
    <View className="gap-2">
      {credits.map(({ provider, account, credits }) => {
        const name = quotientProviderAppearance(provider)?.label ?? provider;
        const subscription = account === "default" ? name : `${name} / ${account}`;
        const count = amount.format(credits);
        return (
          <View key={JSON.stringify([provider, account])} className="gap-0.5">
            <View className="flex-row flex-wrap items-baseline justify-between gap-x-2">
              <Text className="text-sm font-t3-medium text-foreground">{subscription}</Text>
              <Text className="text-sm tabular-nums text-foreground">
                {gt`${{ count }} credits used`}
              </Text>
            </View>
            <Text className="text-xs text-foreground-muted">
              {gt`${{ environmentLabel }} · ${{ from }} to ${{ to }}`}
            </Text>
          </View>
        );
      })}
      {rates.length === 0 ? null : (
        <Text className="text-sm font-t3-medium text-foreground">
          {gt`Quota used per 1M tokens (estimate)`}
        </Text>
      )}
      {rates.map(({ key, subscription, model, fiveHour, weekly, lowConfidence }) => {
        const fiveHourShare = rate(fiveHour);
        const weeklyShare = rate(weekly);
        return (
          <View key={key} className="gap-0.5">
            <View className="flex-row flex-wrap items-baseline justify-between gap-x-2">
              <Text className="text-sm text-foreground">{model}</Text>
              <Text className="text-sm tabular-nums text-foreground">
                {gt`5-hour ${{ fiveHourShare }} · weekly ${{ weeklyShare }}`}
              </Text>
            </View>
            <Text className="text-xs text-foreground-muted">
              {lowConfidence
                ? gt`${{ environmentLabel }} · ${{ subscription }} · low confidence`
                : gt`${{ environmentLabel }} · ${{ subscription }}`}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
