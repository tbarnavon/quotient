import {
  sendLaterInput,
  sendLaterPresets,
  sendLaterTime,
  threadSendLaterTasks,
  type SendLaterPreset,
} from "@t3tools/client-runtime/state/send-later";
import type { EnvironmentId, ScheduledTask, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages, msg } from "gt-react";
import { ClockIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

const PRESET_LABELS = {
  hour: msg("In 1 hour"),
  evening: msg("This evening at 20:00"),
  tomorrow: msg("Tomorrow at 08:00"),
} satisfies Record<SendLaterPreset, unknown>;

/** Resolves true once the server holds the message; a failure is shown to the user. */
export function useSendLater(
  environmentId: EnvironmentId,
  thread: Parameters<typeof sendLaterInput>[0]["thread"] | undefined,
) {
  const gt = useGT();
  const save = useAtomCommand(serverEnvironment.upsertScheduledTask);
  return async (text: string, runAt: string): Promise<boolean> => {
    if (!thread) return false;
    const result = await save({
      environmentId,
      input: sendLaterInput({ uuid: randomUUID(), text, runAt, source: "web", thread }),
    });
    if (result._tag === "Success") return true;
    toastManager.add({ type: "error", title: gt`Could not schedule the message` });
    return false;
  };
}

export function SendLaterButton(props: {
  readonly disabled: boolean;
  readonly onSendLater: (runAt: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                className="rounded-full"
                disabled={props.disabled}
                aria-label={gt`Send later`}
              />
            }
          />
        }
        label={gt`Send later`}
      >
        <ClockIcon />
      </SharedTooltipTrigger>
      <MenuPopup align="end" side="top">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Send later</T>
          </MenuGroupLabel>
          {open
            ? sendLaterPresets(new Date()).map((preset) => (
                <MenuItem key={preset.id} onClick={() => props.onSendLater(preset.runAt)}>
                  {m(PRESET_LABELS[preset.id])}
                </MenuItem>
              ))
            : null}
          <MenuItem
            onClick={() => {
              void requestCustomSnooze("send").then((choice) => {
                if (choice) props.onSendLater(choice.snoozedUntil);
              });
            }}
          >
            <T>Pick a date and time…</T>
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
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
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    useMessages(),
  );
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask);
  const [removing, setRemoving] = useState<ScheduledTask["id"] | null>(null);
  const tasks = threadSendLaterTasks(query.data?.tasks ?? [], props.threadId);
  if (tasks.length === 0) return null;
  const cancel = async (task: ScheduledTask) => {
    setRemoving(task.id);
    const result = await remove({ environmentId: props.environmentId, input: { id: task.id } });
    setRemoving(null);
    if (result._tag === "Success") props.onCancelled(task.prompt);
    else toastManager.add({ type: "error", title: gt`Could not cancel the message` });
  };
  return (
    <ul
      aria-label={gt`Scheduled messages`}
      className="m-0 mb-2 flex max-h-32 list-none flex-col gap-0.5 overflow-y-auto rounded-lg border border-border bg-card p-1 text-sm"
    >
      {tasks.map((task) => {
        const time = formatUpcomingTimestamp(sendLaterTime(task), timestampFormat);
        return (
          <li key={task.id} className="flex min-w-0 items-center gap-2 px-2">
            <ClockIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span
              className={
                task.lastRunStatus === "failed"
                  ? "shrink-0 text-destructive-foreground"
                  : "shrink-0 text-muted-foreground"
              }
              title={task.lastRunError ?? undefined}
            >
              {task.lastRunStatus === "failed" ? gt`Not sent` : time}
            </span>
            <span className="min-w-0 flex-1 truncate" dir={textDirection(task.prompt)}>
              {task.prompt}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Cancel this scheduled message`}
              disabled={
                !props.canOperateThread || removing !== null || task.lastRunStatus === "running"
              }
              onClick={() => void cancel(task)}
            >
              <XIcon />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
