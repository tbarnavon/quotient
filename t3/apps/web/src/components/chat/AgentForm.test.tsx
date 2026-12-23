// @vitest-environment jsdom
import { expect, it, vi } from "vite-plus/test";
import { basic, parseSurface, tables } from "@t3tools/shared/a2ui";
import { AgentForm } from "./AgentForm";
import { act } from "react";
import { createRoot } from "react-dom/client";
vi.mock("gt-react", async (original) => ({
  ...(await original<typeof import("gt-react")>()),
  useGT: () => (parts: TemplateStringsArray) => parts[0],
}));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/input", () => ({ Input: "input" }));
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
