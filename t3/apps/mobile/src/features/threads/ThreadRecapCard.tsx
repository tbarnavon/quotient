import type { ThreadRecap } from "@t3tools/client-runtime/state/thread-recap";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

/** What the user asked, how far it got and how it ended, for a chat reopened after hours. */
export function ThreadRecapCard({
  recap,
  onDismiss,
}: {
  readonly recap: ThreadRecap;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { tasks, outcome, endedAt } = recap;
  const ending = {
    needsYou: gt`Waiting for your answer`,
    working: gt`Still working`,
    completed: gt`Finished`,
    failed: gt`Stopped on an error`,
    stopped: gt`Stopped before the end`,
  }[outcome];
  return (
    <View className="mb-3 flex-row items-start gap-2 rounded-2xl bg-grouped-card p-3">
      <View className="min-w-0 flex-1 gap-1">
        <Text className="font-t3-medium text-xs text-foreground-muted">
          {gt`Where you left off`}
        </Text>
        <Text className="text-sm text-foreground" numberOfLines={2}>
          {gt`You asked: ${{ request: recap.request }}`}
        </Text>
        {tasks === null ? null : (
          <Text className="text-sm text-foreground" numberOfLines={2}>
            {tasks.next === null
              ? gt`Tasks: all ${{ total: tasks.total }} done`
              : gt`Tasks: ${{ done: tasks.done }} of ${{ total: tasks.total }} done. Next: ${{ step: tasks.next }}`}
          </Text>
        )}
        <Text className="text-sm text-foreground">
          {ending}
          {endedAt === null ? null : (
            <Text className="text-sm text-foreground-muted">
              {" · "}
              <RelativeTime timestamp={endedAt} />
            </Text>
          )}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss`}
        hitSlop={12}
        onPress={onDismiss}
        className="p-1 active:opacity-70"
      >
        <SymbolView
          name="xmark"
          size={12}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}
