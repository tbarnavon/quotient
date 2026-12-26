import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ allowed: true }));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: { tasks: [task] }, error: null })) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const environment = stack.move();
  return { container, renderPanel, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
// Quotient does not run scheduled tasks, so task permission must not bring the controls back.
it.each([true, false])("offers no way to run scheduled work (task permission: %s)", async (allowed) => {
  await using fixture = await setup();
  const { container, renderPanel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  expect(container.textContent).toContain("Daily review");
  expect(container.textContent).toContain("Quotient does not run scheduled tasks.");
  expect(container.querySelector('[aria-label="Manage scheduled tasks"]')).not.toBeNull();
  for (const label of ["Run Daily review now", "Pause Daily review", "Edit Daily review"]) {
    expect(container.querySelector(`[aria-label="${label}"]`), label).toBeNull();
  }
  expect(container.querySelector('[role="switch"]')).toBeNull();
});
