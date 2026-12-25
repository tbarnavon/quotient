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
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
    <View className="gap-3">
      <Disclosure title={gt`How fast each model uses your limits`}>
        <Text className="text-sm text-foreground-muted">
          {gt`Estimated share of a limit that 1 million tokens use, from your recent use. Lower goes further.`}
        </Text>
        {sources.map((source) => (
          <Rates key={key(source)} source={source} window={window} several={several} />
        ))}
      </Disclosure>
      <Disclosure title={gt`Manage estimate data`}>
        <Text className="text-sm text-foreground-muted">
          {gt`Forecasts and model estimates are built from these records. When a subscription's limits change, during a promotion for example, start its estimates over. Nothing is deleted and your usage history stays.`}
        </Text>
        {sources.map((source) => (
          <RecordedData key={key(source)} source={source} window={window} several={several} />
        ))}
      </Disclosure>
    </View>
  );
}

function Disclosure({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View className="rounded-[24px] border-continuous bg-grouped-card px-4">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        className="min-h-[52px] flex-row items-center gap-2 py-2 active:opacity-60"
      >
        <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">{title}</Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-tertiary"
        />
      </Pressable>
      {open ? <View className="gap-4 pb-4">{children}</View> : null}
    </View>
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
      <Text className="text-sm text-foreground-muted">
        {isPending ? gt`Loading…` : gt`Nothing to show yet.`}
      </Text>
    );
  }
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
        {error}
      </Text>
      <Button size="compact" label={gt`Retry`} onPress={refresh} />
    </View>
  );
}

interface SourceProps {
  readonly source: QuotientSource;
  readonly window: QuotientUsageWindow;
  readonly several: boolean;
}

function Rates({ source, window, several }: SourceProps) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { environmentId, environmentLabel, instanceId } = source;
  const query = useEnvironmentQuery(
    serverEnvironment.quotientUsageDashboard({ environmentId, input: { instanceId, window } }),
  );
  if (query.data === null || query.error !== null) return <LoadState {...query} />;
  const groups = quotaRateGroups(query.data);
  if (groups.length === 0) {
    return (
      <Text className="text-sm text-foreground-muted">
        {several
          ? gt`${{ environment: environmentLabel }}: not enough recorded use yet to estimate models.`
          : gt`Not enough recorded use yet to estimate models.`}
      </Text>
    );
  }
  return groups.map(({ subscription, name, rows }) => (
    <View key={subscription}>
      <View className="flex-row items-end gap-2 border-b border-border-subtle pb-1">
        <Text
          accessibilityRole="header"
          className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
        >
          {several ? `${name} · ${environmentLabel}` : name}
        </Text>
        <Text className="w-16 text-right text-xs text-foreground-muted">{gt`5-hour`}</Text>
        <Text className="w-16 text-right text-xs text-foreground-muted">{gt`Weekly`}</Text>
      </View>
      {rows.map((row) => {
        const model = row.model;
        const fiveHour = formatQuotaRate(row.fiveHour, locale);
        const weekly = formatQuotaRate(row.weekly, locale);
        const rough = row.lowConfidence ? gt`Rough: little data` : null;
        const label = gt`${{ model }}: 5-hour ${{ fiveHour }}, weekly ${{ weekly }}`;
        return (
          <View
            key={row.key}
            accessible
            accessibilityLabel={rough === null ? label : `${label}. ${rough}`}
            className="flex-row items-start gap-2 py-1.5"
          >
            <View className="min-w-0 flex-1">
              <Text className="text-sm text-foreground">{model}</Text>
              {rough === null ? null : (
                <Text className="text-xs text-foreground-muted">{rough}</Text>
              )}
            </View>
            <Text className="w-16 text-right text-sm tabular-nums text-foreground">{fiveHour}</Text>
            <Text className="w-16 text-right text-sm tabular-nums text-foreground">{weekly}</Text>
          </View>
        );
      })}
    </View>
  ));
}

function RecordedData({ source, window, several }: SourceProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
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
  const confirm = (subscription: string, name: string) =>
    Dialog.alert(
      gt`Start estimates over for ${{ name }}?`,
      gt`Its forecasts and model estimates disappear until there is enough new use. Nothing is deleted, and you can undo this.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Start over`, onPress: () => void save(subscription, true) },
      ],
    );
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });

  return (
    <View className="gap-4">
      {several ? (
        <Text accessibilityRole="header" className="text-sm font-t3-medium text-foreground">
          {environmentLabel}
        </Text>
      ) : null}
      {failure === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {failure}
        </Text>
      )}
      {query.data.subscriptions.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{gt`Nothing recorded yet.`}</Text>
      ) : null}
      {query.data.subscriptions.map(
        ({ subscription, resetAt, readings, firstReadingAt, models }) => {
          const name = subscriptionName(subscription, dashboard.data?.emails);
          return (
            <View key={subscription} className="gap-1 border-t border-border-subtle pt-3">
              <Text className="text-sm font-t3-medium text-foreground">{name}</Text>
              <Text className="text-xs text-foreground-muted">
                {[
                  resetAt !== null
                    ? gt`Started over on ${{ date: date.format(resetAt) }}`
                    : firstReadingAt !== null
                      ? gt`Since ${{ date: date.format(firstReadingAt) }}`
                      : gt`Last 30 days`,
                  gt`${{ count: number.format(readings) }} quota readings`,
                ].join(" · ")}
              </Text>
              {models.length === 0 ? (
                <Text className="text-xs text-foreground-muted">{gt`No calls recorded yet`}</Text>
              ) : (
                models.map(({ model, calls, tokens }) => (
                  <Text key={model} className="text-xs text-foreground-muted">
                    {gt`${{ model }}: ${{ calls: number.format(calls) }} calls, ${{ tokens: number.format(tokens) }} tokens`}
                  </Text>
                ))
              )}
              {canWrite ? (
                <View className="flex-row justify-end gap-2 pt-1">
                  {resetAt === null ? null : (
                    <Button
                      tone="text"
                      size="compact"
                      label={gt`Undo`}
                      accessibilityLabel={gt`Undo starting over for ${{ name }}`}
                      disabled={saving}
                      onPress={() => void save(subscription, false)}
                    />
                  )}
                  <Button
                    tone="secondary"
                    size="compact"
                    label={gt`Start over…`}
                    accessibilityLabel={gt`Start the estimates of ${{ name }} over`}
                    disabled={saving}
                    onPress={() => confirm(subscription, name)}
                  />
                </View>
              ) : null}
            </View>
          );
        },
      )}
    </View>
  );
}
