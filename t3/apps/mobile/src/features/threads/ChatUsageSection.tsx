import {
  formatChatTokens,
  formatQuotaPercent,
  type QuotientChatTarget,
} from "@t3tools/client-runtime/state/quotient-chat-usage";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** What this Quotient chat has used. Nothing for other chats and older servers. */
export function ChatUsageSection({
  environmentId,
  target,
  onFreshSession,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: QuotientChatTarget | null;
  /** Present when the thread can start a fresh session now. */
  readonly onFreshSession?: (() => void) | undefined;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.quotientChatUsage({
          environmentId,
          input: { instanceId: target.instanceId, chatId: target.chatId },
        }),
  );
  const endedTurns = target?.endedTurns;
  const seenTurns = useRef(endedTurns);
  const { refresh } = query;
  useEffect(() => {
    if (seenTurns.current === endedTurns) return;
    seenTurns.current = endedTurns;
    refresh();
  }, [endedTurns, refresh]);
  const usage = target === null ? null : query.data;
  if (!usage || usage.totals.total === 0) return null;
  const line = (key: string, label: string, value: string) => (
    <View key={key} className="flex-row justify-between gap-3">
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        {label}
      </Text>
      <Text className="text-xs text-foreground-muted">{value}</Text>
    </View>
  );
  return (
    <View className="gap-1 border-t border-border-subtle px-4 py-3">
      <View className="flex-row justify-between gap-3">
        <Text className="text-sm text-foreground">{gt`This chat`}</Text>
        <Text className="text-sm text-foreground">
          {gt`${{ tokens: formatChatTokens(usage.totals.total) }} tokens`}
        </Text>
      </View>
      {usage.byModel.map((row) =>
        line(
          JSON.stringify([row.provider, row.account, row.model]),
          `${row.model} · ${row.account === "default" ? row.provider : `${row.provider}/${row.account}`}`,
          formatChatTokens(row.total),
        ),
      )}
      {usage.quota.map((share) =>
        line(
          JSON.stringify([share.subscription, share.window]),
          `${share.subscription} · ${share.window}`,
          gt`about ${{ percent: formatQuotaPercent(share.percent) }} (estimate)`,
        ),
      )}
      {usage.expensive ? (
        <View className="flex-row items-center gap-3 pt-1">
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
            {gt`This chat is getting expensive. A fresh one costs less.`}
          </Text>
          {onFreshSession ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={onFreshSession}
              className="active:opacity-60"
            >
              <Text className="text-xs font-t3-medium text-foreground">{gt`Start fresh`}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
