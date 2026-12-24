// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { basic, charts, icons, parseSurface, tables } from "@t3tools/shared/a2ui";
import { AgentForm } from "./AgentForm";
import { act } from "react";
import { createRoot } from "react-dom/client";
vi.mock("gt-react", async (original) => ({
  ...(await original<typeof import("gt-react")>()),
  useGT: () => {
    const gt = (parts: unknown, ...args: Record<string, string>[]): unknown =>
      Array.isArray(parts)
        ? parts.reduce((text, part, i) => text + part + Object.values(args[i] ?? {}).join(""), "")
        : gt;
    return gt;
  },
}));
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
  await act(async () => root.render(<AgentForm surface={surface} send={send} />));
  expect(host.textContent).toContain("Paris");
  expect(send).not.toHaveBeenCalled();
  await act(async () => host.querySelector("input")!.click());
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
const cleanups: (() => void)[] = [];
afterEach(() => {
  act(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
  vi.unstubAllGlobals();
});

async function mount(components: object[], dataModel?: object) {
  const send = vi.fn(async (_text: string) => {});
  const surface = parseSurface(
    JSON.stringify({
      version: "1.0",
      createSurface: { surfaceId: "s", catalogId: basic, components, dataModel },
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    root.unmount();
    host.remove();
  });
  await act(async () => root.render(<AgentForm surface={surface} send={send} />));
  return { host, send };
}
const press = (element: Element) => act(async () => (element as HTMLElement).click());
function button(label: string) {
  return Array.from(document.body.querySelectorAll("button")).find(
    (el) => el.textContent === label,
  )!;
}
/** Sets a value the way typing does, so that React notices it. */
async function enter(element: Element, value: string) {
  const prototype = Object.getPrototypeOf(element) as object;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const sent = (send: ReturnType<typeof vi.fn>) => {
  const text = send.mock.calls[0]![0] as string;
  return JSON.parse(text.slice(text.indexOf("{"))).action.context;
};
const go = [
  { component: "Button", id: "go", child: "goText", action: { event: { name: "save" } } },
  { component: "Text", id: "goText", text: "Send" },
];
const field = (id: string, component: string, extra: object = {}) => ({
  component,
  id,
  label: id,
  value: { "@path": "/" + id },
  ...extra,
});

it("keeps typed values while switching tabs", async () => {
  const { host, send } = await mount([
    { component: "Column", id: "root", children: ["tabs", "go"] },
    {
      component: "Tabs",
      id: "tabs",
      tabs: [
        { title: "One", child: "first" },
        { title: "Two", child: "second" },
      ],
    },
    field("first", "TextField"),
    field("second", "TextField", { variant: "longText" }),
    ...go,
  ]);
  const tabs = () => Array.from(host.querySelectorAll('[role="tab"]'));
  await enter(host.querySelector("input")!, "Ada");
  await press(tabs()[1]!);
  await enter(host.querySelector("textarea")!, "Notes");
  await press(tabs()[0]!);
  expect(host.querySelector("input")!.value).toBe("Ada");
  await press(button("Send"));
  expect(sent(send)).toEqual({ first: "Ada", second: "Notes" });
});

it("opens a modal without sending, then sends from inside it", async () => {
  const { host, send } = await mount([
    { component: "Modal", id: "root", trigger: "open", content: "body" },
    { component: "Text", id: "open", text: "Details" },
    { component: "Column", id: "body", children: ["name", "go"] },
    field("name", "TextField"),
    ...go,
  ]);
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  await press(button("Details"));
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  expect(send).not.toHaveBeenCalled();
  await enter(document.body.querySelector('[role="dialog"] input')!, "Ada");
  await press(button("Send"));
  expect(sent(send)).toEqual({ name: "Ada" });
  expect(host.textContent).toContain("Submitted");
});

it("blocks a button until checks pass and reports errors only after a change", async () => {
  const { host, send } = await mount([
    { component: "Column", id: "root", children: ["mail", "go"] },
    field("mail", "TextField", {
      "@checks": [
        { condition: { "@call": "required", args: { value: { "@path": "/mail" } } } },
        {
          condition: { "@call": "email", args: { value: { "@path": "/mail" } } },
          message: "Bad address",
        },
      ],
    }),
    ...go,
  ]);
  const input = host.querySelector("input")!;
  expect(button("Send").disabled).toBe(true);
  expect(input.getAttribute("aria-invalid")).toBeNull();
  await enter(input, "nope");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(host.textContent).toContain("Bad address");
  await press(button("Send"));
  expect(send).not.toHaveBeenCalled();
  await enter(input, "a@b.fr");
  expect(host.textContent).not.toContain("Bad address");
  await press(button("Send"));
  expect(send).toHaveBeenCalledTimes(1);
});

it("sends slider, checkbox, number, date and choice values with their types", async () => {
  const { host, send } = await mount(
    [
      {
        component: "Column",
        id: "root",
        children: ["level", "agree", "count", "when", "pick", "go"],
      },
      field("level", "Slider", { max: 1, steps: 10 }),
      field("agree", "CheckBox"),
      field("count", "TextField", { variant: "number" }),
      field("when", "DateTimeInput", {
        enableDate: true,
        enableTime: true,
        max: "2027-01-01T00:00",
      }),
      field("pick", "ChoicePicker", {
        displayStyle: "chips",
        filterable: true,
        options: [
          { label: "Red", value: "red" },
          { label: "Blue", value: "blue" },
        ],
      }),
      ...go,
    ],
    { when: "2026-12-01T09:00" },
  );
  const query = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
  await enter(query('input[type="range"]'), "0.3");
  await press(query('input[type="checkbox"]'));
  await enter(query('input[type="number"]'), "42");
  await enter(query('input[type="datetime-local"]'), "2028-01-01T10:00");
  expect(button("Send").disabled).toBe(true);
  await press(host.querySelector('[aria-label="Clear when"]')!);
  expect(query('input[type="datetime-local"]').value).toBe("");
  await enter(query('input[type="datetime-local"]'), "2026-12-24T18:30");
  await enter(query('input[type="search"]'), "blu");
  expect(host.querySelectorAll('input[type="radio"]')).toHaveLength(1);
  await press(query('input[type="radio"]'));
  await press(button("Send"));
  expect(sent(send)).toEqual({
    level: 0.3,
    agree: true,
    count: "42",
    when: "2026-12-24T18:30",
    pick: ["blue"],
  });
});

it("requests no media before a press", async () => {
  const { host, send } = await mount([
    { component: "Column", id: "root", children: ["image", "video", "audio"] },
    { component: "Image", id: "image", url: "https://img.example/a.png", description: "A cat" },
    { component: "Video", id: "video", url: "https://vid.example/a.mp4" },
    { component: "AudioPlayer", id: "audio", url: "https://aud.example/a.mp3" },
  ]);
  expect(host.querySelector("img, video, audio, source, iframe")).toBeNull();
  expect(host.textContent).toContain("img.example");
  expect(host.querySelector('[role="status"]')).toBeNull();
  await press(button("Load image"));
  expect(host.querySelector("img")!.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(host.querySelector("video, audio")).toBeNull();
  await press(button("Play video"));
  await press(button("Play audio"));
  expect(host.querySelector("video")!.controls).toBe(true);
  expect(host.querySelector("audio")!.controls).toBe(true);
  await act(async () => {
    host.querySelector("img")!.dispatchEvent(new Event("error"));
  });
  expect(host.textContent).toContain("Could not load A cat from img.example");
  expect(send).not.toHaveBeenCalled();
});

it("draws charts without ResizeObserver, and every icon", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  const chart = (id: string, type: string) => ({
    component: "Chart",
    id,
    "@catalogId": charts,
    type,
    unit: "EUR",
    labels: ["Jan", "Feb"],
    series: [{ name: "Sales", values: [1, 3] }],
  });
  const names = icons.map((_, i) => "i" + i);
  const { host } = await mount([
    { component: "Column", id: "root", children: ["bar", "line", "area", "donut", "icons"] },
    chart("bar", "bar"),
    chart("line", "line"),
    chart("area", "area"),
    chart("donut", "donut"),
    { component: "Row", id: "icons", children: names },
    ...icons.map((name, i) => ({ component: "Icon", id: names[i]!, name })),
  ]);
  const drawn = host.querySelectorAll('figure svg[role="img"]');
  expect(drawn).toHaveLength(4);
  expect(drawn[0]!.getAttribute("aria-label")).toContain("Sales: Jan 1 EUR, Feb 3 EUR");
  expect(host.querySelectorAll("[data-mark]")).toHaveLength(8);
  expect(host.textContent).toContain("75%");
  await act(async () => (drawn[0]!.querySelector("[data-mark]") as SVGElement).focus());
  expect(host.textContent).toContain("Jan · 1 EUR");
  expect(host.querySelectorAll('[data-component="Row"] svg')).toHaveLength(icons.length);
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
    act(async () => root.render(<AgentForm surface={surface} send={send} />));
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
