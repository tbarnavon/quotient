import { subscriptionName } from "@t3tools/client-runtime/quotient-usage";
import type { QuotientUsageWindow } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import type { QuotientSource } from "./QuotientForecast";
import { reportedSubscriptionCredits } from "./usageDetails";

/** Credits spent in the selected period, for subscriptions that bill in them. */
export function QuotientCredits({
  source: { environmentId, environmentLabel, instanceId },
  window,
}: {
  readonly source: QuotientSource;
  readonly window: QuotientUsageWindow;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
  if (error !== null) {
    return (
      <View className="flex-row flex-wrap items-center gap-2">
        <Text className="text-sm text-foreground-muted">
          {gt`${{ environment: environmentLabel }}: could not load subscription credits.`}
        </Text>
        <Button size="compact" label={gt`Retry`} onPress={refresh} />
      </View>
    );
  }
  const credits = reportedSubscriptionCredits(data);
  if (!data || credits.length === 0) return null;

  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: window.timeZone,
  });
  const from = date.format(data.period.from);
  const to = date.format(data.period.to);
  const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
  return (
    <View className="gap-2 rounded-[24px] border-continuous bg-grouped-card p-4">
      <Text accessibilityRole="header" className="text-base font-t3-medium text-foreground">
        {gt`Subscription credits`}
      </Text>
      {credits.map(({ provider, account, credits }) => (
        <View
          key={JSON.stringify([provider, account])}
          className="flex-row flex-wrap items-baseline justify-between gap-x-2"
        >
          <Text className="text-sm text-foreground">
            {subscriptionName(`${provider}/${account}`, data.emails)}
          </Text>
          <Text className="text-sm tabular-nums text-foreground">
            {gt`${{ count: amount.format(credits) }} credits used`}
          </Text>
        </View>
      ))}
      <Text className="text-xs text-foreground-muted">
        {gt`${{ environment: environmentLabel }} · ${{ from }} to ${{ to }}`}
      </Text>
    </View>
  );
}
