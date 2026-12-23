import type { Of } from "./a2ui.ts";

type Chart = Of<"Chart">;
/** Readable on light and dark backgrounds. A series, or a slice of a pie, takes the color at its index. */
export const chartColors = [
  "#3b82f6",
  "#f59e0b",
  "#10b981",
  "#a855f7",
  "#ef4444",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
];
export const isRound = (chart: Chart) => chart.type === "pie" || chart.type === "donut";

/** Round steps of 1, 2 or 5 that cover the values and always include zero. */
export function scale(values: readonly number[], count = 4) {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const rough = (high - low || 1) / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].find((m) => m * power >= rough * 0.999)! * power;
  const first = Math.floor(low / step + 1e-9);
  const last = Math.max(first + 1, Math.ceil(high / step - 1e-9));
  const ticks = Array.from({ length: last - first + 1 }, (_, i) =>
    Number(((first + i) * step).toPrecision(12)),
  );
  return { ticks, min: ticks[0]!, max: ticks[ticks.length - 1]! };
}
const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Where a bar, line or area chart draws everything, in pixels, for a given size.
 * `format` writes the numbers on the axis; `left` leaves room for them.
 */
export function plot(
  chart: Chart,
  width: number,
  height: number,
  format: (value: number) => string,
) {
  const { ticks, min, max } = scale(chart.series.flatMap((s) => s.values));
  const texts = ticks.map(format);
  const left = Math.min(width / 3, Math.max(...texts.map((t) => t.length)) * 6.5 + 10);
  const top = 8;
  const bottom = height - 22;
  const right = width - 8;
  const y = (v: number) => round(bottom - ((v - min) / (max - min)) * (bottom - top));
  const count = chart.labels.length;
  const band = (right - left) / count;
  const x = (i: number) => round(left + band * (i + 0.5));
  // Labels that would overlap are skipped evenly.
  const widest = Math.min(12, Math.max(...chart.labels.map((l) => l.length)));
  const every = Math.max(1, Math.ceil((widest * 6.5 + 8) / band));
  const zero = y(0);
  const group = Math.min(band * 0.72, 56 * chart.series.length);
  const bar = group / chart.series.length;
  return {
    left,
    right,
    top,
    bottom,
    zero,
    yTicks: ticks.map((value, i) => ({ y: y(value), text: texts[i]! })),
    xTicks: chart.labels.flatMap((label, i) =>
      i % every ? [] : [{ x: x(i), text: label.length > 12 ? label.slice(0, 11) + "…" : label }],
    ),
    bars:
      chart.type !== "bar"
        ? []
        : chart.series.flatMap((s, series) =>
            s.values.map((value, index) => ({
              series,
              index,
              x: round(x(index) - group / 2 + bar * series + bar * 0.05),
              y: Math.min(y(value), zero),
              width: round(bar * 0.9),
              height: Math.abs(round(y(value) - zero)),
            })),
          ),
    lines:
      chart.type !== "line" && chart.type !== "area"
        ? []
        : chart.series.map((s, series) => {
            const points = s.values.map((value, index) => ({ x: x(index), y: y(value) }));
            const path = "M" + points.map((p) => p.x + " " + p.y).join("L");
            const end = points[points.length - 1]!;
            const area =
              chart.type === "area"
                ? path + "L" + end.x + " " + zero + "L" + points[0]!.x + " " + zero + "Z"
                : undefined;
            return { series, points, path, area };
          }),
  };
}

/** The slices of a pie or donut, as SVG paths in a square of the given size. */
export function slices(chart: Chart, size: number) {
  const values = chart.series[0]!.values;
  const total = values.reduce((sum, v) => sum + v, 0);
  const c = size / 2;
  const outer = c - 1;
  const inner = chart.type === "donut" ? outer * 0.6 : 0;
  const at = (r: number, turn: number) =>
    round(c + r * Math.sin(turn * 2 * Math.PI)) + " " + round(c - r * Math.cos(turn * 2 * Math.PI));
  const arc = (r: number, from: number, to: number) =>
    "A" + [round(r), round(r), 0, Math.abs(to - from) > 0.5 ? 1 : 0, to > from ? 1 : 0].join(" ") + " " + at(r, to);
  let start = 0;
  return values.map((value, index) => {
    const share = value / total;
    // A full circle would start and end on the same point, which SVG draws as nothing.
    const end = start + Math.min(share, 0.9999);
    const path =
      share === 0
        ? ""
        : inner
          ? "M" + at(outer, start) + arc(outer, start, end) + "L" + at(inner, end) + arc(inner, end, start) + "Z"
          : "M" + c + " " + c + "L" + at(outer, start) + arc(outer, start, end) + "Z";
    start += share;
    return { index, label: chart.labels[index]!, value, share, path };
  });
}

/** The chart in words, for screen readers. */
export function describe(chart: Chart, format: (value: number) => string) {
  return chart.series
    .map((s) => s.name + ": " + s.values.map((v, i) => chart.labels[i] + " " + format(v)).join(", "))
    .join(". ");
}
