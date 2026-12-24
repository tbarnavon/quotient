import { basic, surfaceFence } from "@t3tools/shared/a2ui";
import { expect, it } from "vite-plus/test";

import { makeSurfacesSelector } from "./threadDetail.ts";

const fence = (text: string, update: boolean) =>
  surfaceFence(
    JSON.stringify({
      version: "1.0",
      createSurface: {
        surfaceId: "job",
        catalogId: basic,
        components: [{ id: "root", component: "Text", text }],
      },
    }),
    update,
  );
type Rows = Parameters<ReturnType<typeof makeSurfacesSelector>>[0];
const rows = (...texts: string[]) =>
  texts.map((text, index) => ({
    item: { type: "assistant_message", messageId: `m${index}`, text },
  })) as unknown as Rows;

it("follows the newest version and holds while no surface changes", () => {
  const select = makeSurfacesSelector();
  const first = select(rows(fence("One", false)));
  expect(select(rows(fence("One", false), "Working"))).toBe(first);
  const second = select(rows(fence("One", false), fence("Two", true)));
  expect([...second.keys()]).toEqual([...first.keys()]);
  expect([...second.values()][0]!.source).toContain("Two");
});
