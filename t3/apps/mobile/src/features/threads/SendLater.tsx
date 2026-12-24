import {
  sendLaterInput,
  sendLaterPresets,
  sendLaterTime,
  threadSendLaterTasks,
  type SendLaterPreset,
} from "@t3tools/client-runtime/state/send-later";
import type { EnvironmentId, ScheduledTask, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const PRESET_LABELS = {
  hour: msg("In 1 hour"),
  evening: msg("This evening at 20:00"),
  tomorrow: msg("Tomorrow at 08:00"),
} satisfies Record<SendLaterPreset, unknown>;

const ACTION_PREFIX = "send-later:";
const PICK_ACTION = `${ACTION_PREFIX}pick`;

export function sendLaterMenuActions(resolve: MessageResolver) {
  return [
    ...sendLaterPresets(new Date()).map((preset) => ({
      id: `${ACTION_PREFIX}${preset.id}`,
      title: resolve(PRESET_LABELS[preset.id]),
    })),
    { id: PICK_ACTION, title: resolve(msg("Pick a date and time…")) },
  ];
}

/** Null for other menu actions. Times count from the tap, not from when the menu was drawn. */
export function sendLaterChoice(actionId: string): { readonly runAt: string } | "pick" | null {
  if (!actionId.startsWith(ACTION_PREFIX)) return null;
  if (actionId === PICK_ACTION) return "pick";
  const id = actionId.slice(ACTION_PREFIX.length);
  return sendLaterPresets(new Date()).find((preset) => preset.id === id) ?? "pick";
}

/** Resolves true once the server holds the message; a failure is shown to the user. */
export function useSendLater(
  environmentId: EnvironmentId,
  thread: Parameters<typeof sendLaterInput>[0]["thread"],
) {
  const gt = useGT();
  const save = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "send later",
    reportFailure: false,
  });
  return async (text: string, runAt: string): Promise<boolean> => {
    const result = await save({
      environmentId,
      input: sendLaterInput({ uuid: uuidv4(), text, runAt, source: "mobile", thread }),
    });
    if (result._tag === "Success") return true;
    Dialog.alert(
      gt`Could not schedule the message`,
      gt`Your text is still in the composer. Check the connection and choose a time in the future.`,
    );
    return false;
  };
}

/** This chat's scheduled messages, above the composer. */
export function SendLaterList(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperateThread: boolean;
  /** Takes the text of a cancelled message, so cancelling never loses it. */
  readonly onCancelled: (text: string) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
  );
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "cancel scheduled message",
    reportFailure: false,
  });
  const [removing, setRemoving] = useState<ScheduledTask["id"] | null>(null);
  const tasks = threadSendLaterTasks(query.data?.tasks ?? [], props.threadId);
  if (tasks.length === 0) return null;
  const cancel = async (task: ScheduledTask) => {
    setRemoving(task.id);
    const result = await remove({ environmentId: props.environmentId, input: { id: task.id } });
    setRemoving(null);
    if (result._tag === "Success") props.onCancelled(task.prompt);
    else Dialog.alert(gt`Could not cancel the message`, gt`Try again.`);
  };
  return (
    <View className="px-4 pb-1">
      {tasks.map((task) => {
        const failed = task.lastRunStatus === "failed";
        const locked =
          !props.canOperateThread || removing !== null || task.lastRunStatus === "running";
        const time = new Date(sendLaterTime(task)).toLocaleString(locale, {
          weekday: "short",
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        });
        return (
          <View key={task.id} className="flex-row items-center gap-2">
            <SymbolView
              name="calendar.badge.clock"
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
              <Text className={failed ? "text-danger-foreground" : "text-foreground-muted"}>
                {failed ? gt`Not sent` : time}
              </Text>
              {`  ${task.prompt}`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Cancel this scheduled message`}
              accessibilityState={{ disabled: locked }}
              disabled={locked}
              className="size-[44px] items-center justify-center active:opacity-70"
              onPress={() => void cancel(task)}
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground-muted" />
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}
