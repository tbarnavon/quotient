import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId, QuotientUsageWindow } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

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
  const locale = useFormattingLocale();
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
    <View className="gap-3">
      <View className="gap-0.5">
        <Text className="text-sm font-t3-medium text-foreground">
          {gt`Data behind the estimates`}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt`Reset a subscription when its limits change, during a promotion for example. Its estimates start over from then; your usage history stays.`}
        </Text>
      </View>
      {failure === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {failure}
        </Text>
      )}
      {data.subscriptions.map(({ subscription, resetAt, readings, firstReadingAt, models }) => (
        <View key={subscription} className="gap-1">
          <Text className="text-sm text-foreground">{subscription}</Text>
          <Text className="text-xs text-foreground-muted">
            {[
              environmentLabel,
              resetAt !== null
                ? gt`Reset on ${{ date: date.format(resetAt) }}`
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
            <View className="flex-row justify-end gap-2">
              {resetAt === null ? null : (
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Undo reset`}
                  accessibilityLabel={gt`Undo the reset of ${{ subscription }}`}
                  disabled={saving}
                  onPress={() => void save(subscription, false)}
                />
              )}
              <Button
                tone="secondary"
                size="compact"
                label={gt({ context: "verb, button" })`Reset`}
                accessibilityLabel={gt`Reset the estimates of ${{ subscription }}`}
                disabled={saving}
                onPress={() => void save(subscription, true)}
              />
            </View>
          ) : null}
        </View>
      ))}
    </View>
  );
}
