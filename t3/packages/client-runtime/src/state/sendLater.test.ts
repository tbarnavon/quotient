import { ProjectId, ProviderInstanceId, ThreadId, type ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { sendLaterInput, sendLaterPresets, threadSendLaterTasks } from "./sendLater.ts";

const thread = {
  id: ThreadId.make("thread:a"),
  projectId: ProjectId.make("project:a"),
  modelSelection: { instanceId: ProviderInstanceId.make("quotient"), model: "auto" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
};

describe("send later", () => {
  it("offers this evening only while it is over an hour away", () => {
    const ids = (hour: number) =>
      sendLaterPresets(new Date(2026, 11, 24, hour)).map((preset) => preset.id);
    expect(ids(10)).toEqual(["hour", "evening", "tomorrow"]);
    expect(ids(19)).toEqual(["hour", "tomorrow"]);
    expect(ids(23)).toEqual(["hour", "tomorrow"]);
    expect(new Date(sendLaterPresets(new Date(2026, 11, 31, 23))[1]!.runAt)).toEqual(
      new Date(2027, 0, 1, 8),
    );
  });

  it("keeps the whole message and titles it with its first line", () => {
    const input = sendLaterInput({
      uuid: "1",
      text: `  ${"a".repeat(100)}\nsecond line `,
      runAt: "2026-12-25T08:00:00.000Z",
      source: "web",
      thread,
    });
    expect(input.id).toBe("send-later:1");
    expect(input.title).toBe("a".repeat(80));
    expect(input.prompt).toBe(`${"a".repeat(100)}\nsecond line`);
  });

  it("lists only this chat's messages, soonest first", () => {
    const task = (uuid: string, runAt: string, overrides: object = {}) =>
      ({
        ...sendLaterInput({ uuid, text: uuid, runAt, source: "web", thread }),
        ...overrides,
      }) as unknown as ScheduledTask;
    const tasks = [
      task("late", "2026-12-26T08:00:00.000Z"),
      task("soon", "2026-12-25T08:00:00.000Z"),
      task("other", "2026-12-25T08:00:00.000Z", { threadId: "thread:b" }),
      task("old", "2026-12-25T08:00:00.000Z", { id: "scheduled-task:old" }),
    ];
    expect(threadSendLaterTasks(tasks, thread.id).map((entry) => entry.prompt)).toEqual([
      "soon",
      "late",
    ]);
  });
});
