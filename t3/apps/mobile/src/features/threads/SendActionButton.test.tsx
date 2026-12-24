import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Action = { id: string; title: string; subactions?: Action[] };
const menu = vi.hoisted(() => ({
  actions: [] as unknown[],
  press: null as null | ((event: { nativeEvent: { event: string } }) => void),
}));
vi.mock("../../components/ComposerToolbar", () => ({
  ComposerActionButton: (props: { accessibilityLabel: string; onPress: () => void }) => (
    <button type="button" onClick={props.onPress}>
      {props.accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: { actions: unknown[]; onPressAction: typeof menu.press; children: ReactNode }) => {
    menu.actions = props.actions;
    menu.press = props.onPressAction;
    return props.children;
  },
}));
vi.mock("react-native", () => ({ Pressable: () => null, View: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en" }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "1" }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { resolveComposerSendPresentation } from "./composerSendPresentation";
import { SendActionButton } from "./SendActionButton";

function mount(running: boolean, later: boolean, canSteer = true) {
  const send = vi.fn();
  const sendLater = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <SendActionButton
        accessibilityLabel="Main"
        presentation={resolveComposerSendPresentation({
          editingQueuedMessage: false,
          running,
          canSteer,
          followUpBehavior: "steer",
          deliveryDeferred: false,
        })}
        disabled={false}
        onSend={send}
        onSendLater={later ? sendLater : undefined}
      />,
    ),
  );
  return {
    send,
    sendLater,
    buttons: () => [...container.querySelectorAll("button")],
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

describe("SendActionButton", () => {
  beforeEach(() => {
    menu.actions = [];
    menu.press = null;
  });

  it("shows both ways to send while the agent works", () => {
    using view = mount(true, true);
    expect(view.buttons().map((button) => button.textContent)).toEqual(["Queue", "Main"]);
    act(() => view.buttons()[0]!.click());
    expect(view.send).toHaveBeenLastCalledWith("queue");
    act(() => view.buttons()[1]!.click());
    expect(view.send).toHaveBeenLastCalledWith();
    expect((menu.actions as Action[]).map((action) => action.id)).toEqual([
      "steer",
      "queue",
      "later",
    ]);
    menu.press!({ nativeEvent: { event: "queue" } });
    expect(view.send).toHaveBeenLastCalledWith("queue");
    expect(view.sendLater).not.toHaveBeenCalled();
  });

  it("offers only times when nothing runs, counted from the tap", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: new Date(2026, 11, 24, 10) });
    using view = mount(false, true);
    expect(view.buttons()).toHaveLength(1);
    expect((menu.actions as Action[]).map((action) => action.id)).toEqual([
      "send-later:hour",
      "send-later:evening",
      "send-later:tomorrow",
      "send-later:pick",
    ]);
    vi.setSystemTime(new Date(2026, 11, 24, 10, 30));
    menu.press!({ nativeEvent: { event: "send-later:hour" } });
    expect(view.sendLater.mock.lastCall![0].runAt).toBe(
      new Date(2026, 11, 24, 11, 30).toISOString(),
    );
    menu.press!({ nativeEvent: { event: "send-later:pick" } });
    expect(view.sendLater).toHaveBeenLastCalledWith("pick");
    expect(view.send).not.toHaveBeenCalled();
  });

  it("is a plain button when there is nothing to choose", () => {
    using view = mount(false, false);
    expect(view.buttons()).toHaveLength(1);
    expect(menu.press).toBeNull();
  });

  it("offers one button when the turn cannot take a message", () => {
    using view = mount(true, true, false);
    expect(view.buttons()).toHaveLength(1);
  });
});
