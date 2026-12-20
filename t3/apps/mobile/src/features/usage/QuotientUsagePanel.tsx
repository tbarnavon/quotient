import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { formatCount, formatPercent, formatUsageElapsed } from "@t3tools/shared/usageFormat";
import { quotientProviderAppearance } from "@t3tools/client-runtime/provider-clients";
import { useGT, useLocale } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { useUsageLimitColor } from "./usageProviders";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

export function QuotientUsagePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly window: QuotientUsageWindow;
}) {
  const gt = useGT();
  const locale = useLocale();
  const colorForDriver = useUsageLimitColor();
  const usage = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, window: props.window },
    }),
  );
  const modes = usage.data?.modes ?? [];
  const maxTokens = Math.max(1, ...modes.map((mode) => mode.measuredTokens + mode.estimatedTokens));
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const count = (value: number) => formatCount(value, locale);
  return (
    <View className="gap-3 rounded-xl border border-border p-3">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1">
          <View className="flex-row items-center gap-2">
            <ProviderIcon provider="quotient" />
            <Text
              accessibilityRole="header"
              className="text-base font-t3-semibold text-foreground"
            >{gt`Quotient usage`}</Text>
          </View>
          <Text className="text-xs text-foreground-muted">{props.environmentLabel}</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={usage.isPending}
          onPress={usage.refresh}
          className="min-h-11 justify-center px-2"
        >
          <Text className="text-sm font-t3-medium text-primary">{gt`Refresh`}</Text>
        </Pressable>
      </View>
      {usage.error ? (
        <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
          {usage.error}
        </Text>
      ) : null}
      {!usage.data && !usage.error ? (
        <Text className="text-sm text-foreground-muted">{gt`Loading usage…`}</Text>
      ) : null}
      {usage.data ? (
        <>
          <Text
            accessibilityRole="header"
            className="text-sm font-t3-medium text-foreground"
          >{gt`Orchestrator modes`}</Text>
          {modes.map((mode) => (
            <View key={mode.mode} className="gap-2 rounded-lg bg-subtle p-3">
              <Text accessibilityRole="header" className="font-t3-medium text-foreground">
                {mode.mode === "efficient" ? gt`Efficient` : gt`Fast`}
              </Text>
              {mode.runs === 0 ? (
                <Text className="text-sm text-foreground-muted">{gt`No finished runs in this period.`}</Text>
              ) : (
                <>
                  <View className="flex-row flex-wrap gap-y-2">
                    <Metric label={gt`Completed`} value={count(mode.completed)} />
                    <Metric label={gt`Failed`} value={count(mode.failed)} />
                    <Metric label={gt`Cancelled`} value={count(mode.cancelled)} />
                    <Metric
                      label={gt`Average elapsed time`}
                      value={
                        mode.averageElapsedMs === null
                          ? gt`No timing`
                          : formatUsageElapsed(mode.averageElapsedMs, locale)
                      }
                    />
                  </View>
                  {mode.elapsedSamples < mode.runs ? (
                    <Text className="text-xs text-foreground-muted">{gt`Timing recorded for ${{ count: mode.elapsedSamples }} of ${{ total: mode.runs }} runs.`}</Text>
                  ) : null}
                  <View className="flex-row">
                    <Metric label={gt`Measured tokens`} value={count(mode.measuredTokens)} />
                    <Metric label={gt`Estimated tokens`} value={count(mode.estimatedTokens)} />
                  </View>
                  <View
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    className="h-1.5 flex-row overflow-hidden rounded-full bg-screen"
                  >
                    <View
                      className="bg-primary"
                      style={{ width: `${(100 * mode.measuredTokens) / maxTokens}%` }}
                    />
                    <View
                      className="bg-primary/40"
                      style={{ width: `${(100 * mode.estimatedTokens) / maxTokens}%` }}
                    />
                  </View>
                </>
              )}
            </View>
          ))}
          {usage.data.subscriptions.length ? (
            <Text
              accessibilityRole="header"
              className="text-sm font-t3-medium text-foreground"
            >{gt`Subscriptions`}</Text>
          ) : null}
          {usage.data.subscriptions.map((sub) => {
            const provider = quotientProviderAppearance(sub.provider);
            const color = colorForDriver(provider?.driverKind ?? sub.provider);
            return (
              <View
                key={JSON.stringify([sub.provider, sub.account])}
                className="gap-2 rounded-lg border border-border p-3"
              >
                <View className="flex-row items-center gap-2">
                  {provider ? <ProviderIcon provider={provider.driverKind} /> : null}
                  <Text
                    accessibilityRole="header"
                    className="font-t3-medium capitalize text-foreground"
                  >
                    {provider?.label ?? sub.provider}
                    {sub.account === "default" ? "" : ` / ${sub.account}`}
                  </Text>
                </View>
                <View className="flex-row">
                  <Metric label={gt`Measured tokens`} value={count(sub.measuredTokens)} />
                  <Metric label={gt`Estimated tokens`} value={count(sub.estimatedTokens)} />
                </View>
                {sub.windows.length ? (
                  <View className="gap-2 border-t border-border pt-2">
                    {sub.windows.map((quota) => (
                      <View key={quota.window} className="gap-1">
                        <View className="flex-row flex-wrap justify-between gap-x-3">
                          <Text className="text-sm capitalize text-foreground">
                            {quota.window === "unknown"
                              ? gt`Quota`
                              : quota.window.replaceAll("_", " ")}
                          </Text>
                          <Text className="text-sm text-foreground-muted">
                            {quota.limited
                              ? gt`Limited`
                              : quota.percent === null
                                ? gt`Usage unknown`
                                : formatPercent(quota.percent / 100, 1, locale)}
                            {quota.resetsAt === null || quota.source === "expired"
                              ? null
                              : ` · ${
                                  sub.provider === "qoder" && quota.window === "plan"
                                    ? gt`Expires ${{ time: date.format(quota.resetsAt) }}`
                                    : gt`Resets ${{ time: date.format(quota.resetsAt) }}`
                                }`}
                          </Text>
                        </View>
                        {quota.percent === null ? null : (
                          <View
                            accessibilityElementsHidden
                            importantForAccessibility="no-hide-descendants"
                            className="h-1 overflow-hidden rounded-full bg-subtle"
                          >
                            <View
                              className="h-full rounded-full bg-foreground-muted"
                              style={{
                                width: `${Math.min(100, quota.percent)}%`,
                                ...(color ? { backgroundColor: color } : {}),
                              }}
                            />
                          </View>
                        )}
                      </View>
                    ))}
                  </View>
                ) : (
                  <Text className="text-sm text-foreground-muted">{gt`No quota reading yet.`}</Text>
                )}
              </View>
            );
          })}
        </>
      ) : null}
    </View>
  );
}

function Metric({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View className="w-1/2 shrink-0 pr-2">
      <Text className="text-xs text-foreground-muted">{label}</Text>
      <Text className="text-sm font-t3-medium tabular-nums text-foreground">{value}</Text>
    </View>
  );
}
