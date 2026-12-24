// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ tasks: [] as unknown[], remove: vi.fn() }));
vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => "24h",
}));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { tasks: mocks.tasks }, error: null }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { scheduledTasksLive: () => null },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.remove }));

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { SendLaterList } from "./SendLater";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const labels = () =>
  [...host.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

it("shows both ways to send while the agent works, and the clock whenever there is text", async () => {
  const props = {
    compact: false,
    canOperateThread: true,
    pendingAction: null,
    isRunning: true,
    canInterrupt: true,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: true,
    onPreviousPendingQuestion: vi.fn(),
    onInterrupt: vi.fn(),
    onSubmitMessage: vi.fn((event) => event.preventDefault()),
    onSubmitAlternate: vi.fn(),
    onSendLater: vi.fn(),
  } satisfies ComponentProps<typeof ComposerPrimaryActions>;
  const show = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) =>
    act(async () => root.render(<ComposerPrimaryActions {...props} {...overrides} />));

  await show();
  expect(labels()).toEqual(["Send later", "Send after the current work", "Steer message"]);
  await act(async () => button("Send after the current work").click());
  expect(props.onSubmitAlternate).toHaveBeenCalledTimes(1);
  expect(props.onSubmitMessage).not.toHaveBeenCalled();

  await show({ followUpBehavior: "queue" });
  expect(labels()).toEqual(["Send later", "Send now, into the current work", "Queue message"]);
  await show({ canSteer: false });
  expect(labels()).toEqual(["Send later", "Queue message"]);
  await show({ isRunning: false });
  expect(labels()).toEqual(["Send later", "Submit message"]);
  await show({ isRunning: false, onSendLater: null });
  expect(labels()).toEqual(["Submit message"]);
  await show({ hasSendableContent: false });
  expect(labels()).toEqual(["Stop generation"]);
});

it("lists this chat's scheduled messages and gives the text back on cancel", async () => {
  const task = (id: string, threadId: string, overrides: object = {}) => ({
    id,
    threadId,
    prompt: `text ${id}`,
    schedule: { type: "once", runAt: "2030-01-01T08:00:00.000Z" },
    lastRunStatus: "never",
    lastRunError: null,
    ...overrides,
  });
  mocks.tasks = [
    task("send-later:a", "thread:a"),
    task("send-later:b", "thread:b"),
    task("old", "thread:a"),
  ];
  mocks.remove.mockResolvedValue({ _tag: "Success" });
  const cancelled = vi.fn();
  await act(async () =>
    root.render(
      <SendLaterList
        environmentId={EnvironmentId.make("env")}
        threadId={ThreadId.make("thread:a")}
        canOperateThread
        onCancelled={cancelled}
      />,
    ),
  );
  expect(host.querySelectorAll("li")).toHaveLength(1);
  await act(async () => button("Cancel this scheduled message").click());
  expect(mocks.remove).toHaveBeenCalledWith({
    environmentId: "env",
    input: { id: "send-later:a" },
  });
  expect(cancelled).toHaveBeenCalledWith("text send-later:a");
});
