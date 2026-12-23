import { expect, it } from "vite-plus/test";
import type { Of } from "./a2ui.ts";
import { plot, scale, slices } from "./a2uiChart.ts";

const chart = (type: Of<"Chart">["type"], values: number[]): Of<"Chart"> => ({
  id: "root",
  component: "Chart",
  "@catalogId": "urn:quotient:charts:1",
  type,
  labels: values.map((_, i) => "Label " + i),
  series: [{ name: "Visits", values }],
});

it("uses round steps that cover the values and zero", () => {
  expect(scale([3, 87]).ticks).toEqual([0, 50, 100]);
  expect(scale([-4, 6]).ticks).toEqual([-5, 0, 5, 10]);
  expect(scale([0.1, 0.3]).ticks).toEqual([0, 0.1, 0.2, 0.3]);
  expect(scale([0, 0]).max).toBeGreaterThan(0);
});

it("draws every value inside the plot, with negative bars below zero", () => {
  const p = plot(chart("bar", [-4, 6, 2]), 320, 180, String);
  expect(p.bars).toHaveLength(3);
  expect(p.bars[0]!.y).toBe(p.zero);
  for (const b of p.bars) {
    expect(b.x).toBeGreaterThanOrEqual(p.left);
    expect(b.x + b.width).toBeLessThanOrEqual(p.right);
    expect(b.y).toBeGreaterThanOrEqual(p.top);
    expect(b.y + b.height).toBeLessThanOrEqual(p.bottom + 0.02);
  }
  const many = plot(chart("line", Array(60).fill(1)), 320, 180, String);
  expect(many.lines[0]!.points).toHaveLength(60);
  expect(many.xTicks.length).toBeLessThan(8);
});

it("splits a pie by share, including a single full slice", () => {
  expect(slices(chart("pie", [1, 3, 0]), 100).map((s) => s.share)).toEqual([0.25, 0.75, 0]);
  expect(slices(chart("donut", [5]), 100)[0]!.path).toContain("A49 49 0 1 1");
});
