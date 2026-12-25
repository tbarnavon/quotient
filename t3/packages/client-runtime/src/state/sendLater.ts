import {
  isSendLaterTask,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ProviderInteractionMode,
  type ScheduledTask,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  SEND_LATER_TASK_ID_PREFIX,
  type ThreadId,
} from "@t3tools/contracts";

export type SendLaterPreset = "hour" | "evening" | "tomorrow";

const TITLE_MAX_CHARS = 80;

function atLocalHour(now: Date, days: number, hour: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
}

/** Quick choices in the user's own time zone. This evening is left out once it is close or past. */
export function sendLaterPresets(
  now: Date,
): ReadonlyArray<{ readonly id: SendLaterPreset; readonly runAt: string }> {
  const evening = atLocalHour(now, 0, 20);
  return [
    { id: "hour", at: new Date(now.getTime() + 3_600_000) },
    ...(evening.getTime() - now.getTime() > 3_600_000
      ? [{ id: "evening" as const, at: evening }]
      : []),
    { id: "tomorrow", at: atLocalHour(now, 1, 8) },
  ].map(({ id, at }) => ({ id: id as SendLaterPreset, runAt: at.toISOString() }));
}

/** The server sends it, so it leaves on time with every client closed. */
export function sendLaterInput(input: {
  readonly uuid: string;
  readonly text: string;
  readonly runAt: string;
  readonly source: "web" | "mobile";
  readonly thread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  };
}): ScheduledTaskUpsertInput {
  const { thread } = input;
  const text = input.text.trim();
  return {
    id: ScheduledTaskId.make(`${SEND_LATER_TASK_ID_PREFIX}${input.uuid}`),
    title: text.split("\n", 1)[0]!.slice(0, TITLE_MAX_CHARS).trim(),
    prompt: text,
    enabled: true,
    schedule: { type: "once", runAt: input.runAt },
    projectId: thread.projectId,
    threadId: thread.id,
    threadMode: "continue",
    // Sent while the agent works, it waits its turn rather than interrupting.
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    createdBy: "user",
    creationSource: input.source,
  };
}

/** Messages still waiting for their time in this chat, and ones the server could not send. */
export function threadSendLaterTasks(
  tasks: ReadonlyArray<ScheduledTask>,
  threadId: ThreadId,
): ReadonlyArray<ScheduledTask> {
  // filter() already copies, and Hermes lacks toSorted.
  return tasks
    .filter((task) => task.threadId === threadId && isSendLaterTask(task))
    .sort((a, b) => sendLaterTime(a).localeCompare(sendLaterTime(b)));
}

export function sendLaterTime(task: Pick<ScheduledTask, "schedule">): string {
  return task.schedule.type === "once" ? task.schedule.runAt : "";
}
