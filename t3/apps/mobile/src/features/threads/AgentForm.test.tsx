import { expect, it, vi } from "vite-plus/test";
import { basic, charts, parseSurface, tables } from "@t3tools/shared/a2ui";
import { AgentForm, FormSender } from "./AgentForm";
import { act } from "react";
import { createRoot } from "react-dom/client";
let layout: ((event: object) => void) | undefined;
vi.mock("react-native", () => {
  type Props = import("react").PropsWithChildren<{
    onPress?: () => void;
    disabled?: boolean;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    onLayout?: (event: object) => void;
  }>;
  const Box = ({ children, accessibilityLabel, onLayout }: Props) => {
    if (onLayout) layout = onLayout;
    return <div aria-label={accessibilityLabel}>{children}</div>;
  };
  return {
    View: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Modal: Box,
    Platform: { OS: "android" },
    Pressable: ({ children, onPress, disabled, accessibilityRole, accessibilityLabel }: Props) => (
      <button
        onClick={onPress}
        disabled={disabled}
        data-role={accessibilityRole}
        aria-label={accessibilityLabel}
      >
        {children}
      </button>
    ),
  };
});
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: import("react").PropsWithChildren) => <span>{children}</span>,
  AppTextInput: (props: {
    accessibilityLabel?: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(event) => props.onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => <i data-checked /> }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: import("react").PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: (props: {
    options: { value: number; label: string }[];
    onSelect: (value: number) => void;
  }) =>
    props.options.map((option) => (
      <button key={option.value} onClick={() => props.onSelect(option.value)}>
        {option.label}
      </button>
    )),
}));
vi.mock("../../components/ui/SliderRow", () => ({
  SliderRow: (props: { value: number; step: number; onChange: (value: number) => void }) => (
    <button data-slider onClick={() => props.onChange(props.value + props.step)}>
      slide
    </button>
  ),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../components/ui/OverlayPortal", () => ({
  OverlayPortal: ({ children }: import("react").PropsWithChildren) => <>{children}</>,
}));
vi.mock("../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({ colors: {}, colorScheme: "light" }),
}));
vi.mock("../../i18n/formattingLocale", () => ({ useFormattingLocale: () => "en-US" }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: async () => true }));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => null }));
vi.mock("expo-image", () => ({ Image: () => <img alt="remote" /> }));
vi.mock("@expo/ui/community/datetime-picker", () => ({
  DateTimePicker: (props: { onValueChange: (event: null, date: Date) => void }) => (
    <button onClick={() => props.onValueChange(null, new Date(2026, 2, 29, 12))}>pick day</button>
  ),
}));
vi.mock("./AgentFormIcon", () => ({ AgentFormIcon: () => null }));
vi.mock("react-native-svg", () => {
  const Shape = ({ children }: import("react").PropsWithChildren) => <g>{children}</g>;
  return {
    default: ({ children }: import("react").PropsWithChildren) => <svg>{children}</svg>,
    Circle: Shape,
    Line: Shape,
    Path: Shape,
    Rect: () => <rect />,
    Text: Shape,
  };
});

/** Mounts a surface and drives it the way a user would. */
async function mount(components: object[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const send = vi.fn(async (_text: string) => {});
  const surface = parseSurface(
    JSON.stringify({
      version: "1.0",
      createSurface: { surfaceId: "test", catalogId: basic, components },
    }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <FormSender value={send}>
        <AgentForm surface={surface} />
      </FormSender>,
    ),
  );
  const button = (name: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (el) => el.textContent === name || el.getAttribute("aria-label")?.startsWith(name),
    )!;
  return {
    host,
    send,
    button,
    press: (name: string) => act(async () => button(name).click()),
    type: (label: string, text: string) =>
      act(async () => {
        const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          text,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    sent: () => JSON.parse(send.mock.calls[0]![0].replace(/^[^{]*/, "")).action.context,
    unmount: async () => {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}
const text = (id: string, value: string) => ({ component: "Text", id, text: value });
const go = [
  { component: "Button", id: "go", child: "goLabel", action: { event: { name: "save" } } },
  text("goLabel", "Send"),
];

it("renders native content and submits selected values once on explicit press", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const send = vi.fn(async (_text: string) => {});
  const surface = parseSurface(
    JSON.stringify({
      version: "1.0",
      createSurface: {
        surfaceId: "test",
        catalogId: basic,
        components: [
          { component: "Column", id: "root", children: ["choice", "table", "go"] },
          {
            component: "ChoicePicker",
            id: "choice",
            label: "Team",
            options: [{ label: "Blue", value: "blue" }],
            variant: "multipleSelection",
            value: { "@path": "/team" },
          },
          {
            component: "Table",
            id: "table",
            "@catalogId": tables,
            columns: ["City"],
            rows: [["Paris"]],
          },
          { component: "Button", id: "go", child: "title", action: { event: { name: "save" } } },
          { component: "Text", id: "title", text: "Send" },
        ],
      },
    }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <FormSender value={send}>
        <AgentForm surface={surface} />
      </FormSender>,
    ),
  );
  expect(host.textContent).toContain("Paris");
  expect(send).not.toHaveBeenCalled();
  expect(host.querySelector("[data-checked]")).toBeNull();
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector("[data-checked]")).not.toBeNull();
  const submit = Array.from(host.querySelectorAll("button")).find(
    (el) => el.textContent === "Send",
  )!;
  await act(async () => {
    submit.click();
    submit.click();
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toContain('"team":["blue"]');
  expect(send.mock.calls[0]?.[0]).toContain('"name":"save"');
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps typed values across tabs and sends typed slider, checkbox and date values", async () => {
  const form = await mount([
    { component: "Column", id: "root", children: ["tabs", "go"] },
    {
      component: "Tabs",
      id: "tabs",
      tabs: [
        { title: "Who", child: "name" },
        { title: "When", child: "rest" },
      ],
    },
    { component: "TextField", id: "name", label: "Name", value: { "@path": "/name" } },
    { component: "Column", id: "rest", children: ["level", "agree", "day"] },
    { component: "Slider", id: "level", label: "Level", max: 10, value: { "@path": "/level" } },
    { component: "CheckBox", id: "agree", label: "Agree", value: { "@path": "/agree" } },
    {
      component: "DateTimeInput",
      id: "day",
      label: "Day",
      enableDate: true,
      max: "2026-04-30",
      value: { "@path": "/day" },
    },
    ...go,
  ]);
  await form.type("Name", "Ada");
  await form.press("When");
  await form.press("slide");
  await form.press("Agree");
  await form.press("Day, Choose a date");
  await form.press("pick day");
  // The iOS picker is inline and commits on Done; Android's dialog commits by itself.
  if (form.button("Done")) await form.press("Done");
  await form.press("Who");
  expect(form.host.querySelector("input")!.value).toBe("Ada");
  await form.press("Send");
  expect(form.sent()).toEqual({ name: "Ada", level: 1, agree: true, day: "2026-03-29" });
  await form.unmount();
});

it("blocks sending until a check passes and explains it", async () => {
  const form = await mount([
    { component: "Column", id: "root", children: ["mail", "go"] },
    {
      component: "TextField",
      id: "mail",
      label: "Mail",
      value: { "@path": "/mail" },
      "@checks": [
        {
          condition: { "@call": "required", args: { value: { "@path": "/mail" } } },
          message: "Give a mail",
        },
      ],
    },
    ...go,
  ]);
  // Before any typing only the note by the button shows the message.
  expect(form.host.textContent!.split("Give a mail")).toHaveLength(2);
  expect(form.button("Send").disabled).toBe(true);
  await form.type("Mail", "a");
  await form.type("Mail", "");
  expect(form.host.textContent!.split("Give a mail")).toHaveLength(3);
  await form.type("Mail", "a@b.co");
  expect(form.host.textContent).not.toContain("Give a mail");
  await form.press("Send");
  expect(form.sent()).toEqual({ mail: "a@b.co" });
  await form.unmount();
});

it("opens a modal without sending, and requests no image before the press", async () => {
  const form = await mount([
    { component: "Column", id: "root", children: ["more", "tabs"] },
    { component: "Modal", id: "more", trigger: "open", content: "inside" },
    { component: "Button", id: "open", child: "openLabel", action: { event: { name: "open" } } },
    text("openLabel", "Details"),
    text("inside", "Hidden text"),
    {
      component: "Tabs",
      id: "tabs",
      tabs: [
        { title: "One", child: "first" },
        { title: "Two", child: "second" },
      ],
    },
    { component: "Image", id: "first", url: "https://example.com/a.png", description: "A" },
    { component: "Image", id: "second", url: "https://example.org/b.png", description: "B" },
  ]);
  expect(form.host.textContent).not.toContain("Hidden text");
  await form.press("Details");
  expect(form.host.textContent).toContain("Hidden text");
  await form.press("Close");
  expect(form.host.textContent).not.toContain("Hidden text");
  expect(form.send).not.toHaveBeenCalled();
  expect(form.host.querySelector("img")).toBeNull();
  expect(form.host.textContent).toContain("example.com");
  await form.press("Load image, A");
  expect(form.host.querySelector("img")).not.toBeNull();
  await form.press("Two");
  expect(form.host.querySelector("img")).toBeNull();
  await form.unmount();
});

it("draws a pie chart once measured, with its legend and no footer", async () => {
  const form = await mount([
    {
      component: "Chart",
      id: "root",
      "@catalogId": charts,
      type: "pie",
      title: "Share",
      labels: ["Cats", "Dogs"],
      series: [{ name: "Pets", values: [1, 3] }],
    },
  ]);
  expect(form.host.textContent).toContain("Share");
  expect(form.host.textContent).not.toContain("Agent form");
  await act(async () => layout?.({ nativeEvent: { layout: { width: 300 } } }));
  expect(form.host.querySelector("svg")).not.toBeNull();
  expect(form.host.textContent).toContain("3 · 75%");
  await form.unmount();
});

it("keeps answers through updates and reopens only for a new question", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const send = vi.fn(async (_text: string) => {});
  const make = (note: string, label = "Name") =>
    parseSurface(
      JSON.stringify({
        version: "1.0",
        createSurface: {
          surfaceId: "live",
          catalogId: basic,
          components: [
            { component: "Column", id: "root", children: ["note", "name", "go"] },
            { component: "Text", id: "note", text: note },
            { component: "TextField", id: "name", label, value: { "@path": "/name" } },
            { component: "Button", id: "go", child: "title", action: { event: { name: "save" } } },
            { component: "Text", id: "title", text: "Send" },
          ],
        },
      }),
    );
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (surface: ReturnType<typeof make>) =>
    act(async () =>
      root.render(
        <FormSender value={send}>
          <AgentForm surface={surface} />
        </FormSender>,
      ),
    );
  const field = () => host.querySelector("input")!;
  const submit = () =>
    Array.from(host.querySelectorAll("button")).find((el) => el.textContent === "Send")!;
  await show(make("Step 1"));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "Zoe");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await show(make("Step 2"));
  expect(host.textContent).toContain("Step 2");
  expect(field().value).toBe("Zoe");
  await act(async () => submit().click());
  expect(send).toHaveBeenCalledTimes(1);
  await show(make("Step 3"));
  expect(submit().disabled).toBe(true);
  await show(make("Step 4", "Full name"));
  expect(submit().disabled).toBe(false);
  await act(async () => submit().click());
  expect(send).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
