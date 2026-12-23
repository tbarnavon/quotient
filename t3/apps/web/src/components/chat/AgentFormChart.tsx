import { useLayoutEffect, useRef, useState } from "react";
import type { Of } from "@t3tools/shared/a2ui";
import { chartColors, describe, isRound, plot, slices } from "@t3tools/shared/a2ui-chart";
import { useFormattingLocale } from "~/i18n/I18nProvider";

const HEIGHT = 200;
const PIE = 168;
const color = (index: number) => chartColors[index % chartColors.length]!;

/** The width available to the chart, with a usable default where nothing can be measured. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

export function AgentFormChart({ chart }: { chart: Of<"Chart"> }) {
  const locale = useFormattingLocale();
  const [ref, width] = useWidth();
  const [active, setActive] = useState<string>();
  const exact = new Intl.NumberFormat(locale, { maximumSignificantDigits: 15 });
  const compact = new Intl.NumberFormat(locale, { notation: "compact" });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const withUnit = (value: number) =>
    exact.format(value) + (chart.unit ? " " + chart.unit : "");
  const summary =
    (chart.title ? chart.title + ". " : "") + describe(chart, (value) => withUnit(value));
  /** What makes a mark show its value when pointed at or focused. */
  const mark = (text: string) => ({
    tabIndex: 0,
    "aria-label": text,
    className: "cursor-pointer outline-none focus-visible:stroke-ring focus-visible:stroke-2",
    onPointerEnter: () => setActive(text),
    onPointerLeave: () => setActive(undefined),
    onFocus: () => setActive(text),
    onBlur: () => setActive(undefined),
  });
  const pointText = (series: number, index: number) => {
    const one = chart.series[series]!;
    return [
      chart.labels[index],
      chart.series.length > 1 ? one.name : "",
      withUnit(one.values[index]!),
    ]
      .filter(Boolean)
      .join(" · ");
  };

  function cartesian() {
    const g = plot(chart, width, HEIGHT, (value) => compact.format(value));
    return (
      <svg
        role="img"
        aria-label={summary}
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        className="block max-w-full"
      >
        {g.yTicks.map((tick) => (
          <g key={tick.y}>
            <line x1={g.left} x2={g.right} y1={tick.y} y2={tick.y} className="stroke-border" />
            <text
              x={g.left - 6}
              y={tick.y}
              textAnchor="end"
              dominantBaseline="middle"
              className="fill-muted-foreground text-[11px] tabular-nums"
            >
              {tick.text}
            </text>
          </g>
        ))}
        <line x1={g.left} x2={g.right} y1={g.zero} y2={g.zero} className="stroke-foreground/30" />
        {g.xTicks.map((tick) => (
          <text
            key={tick.x}
            x={tick.x}
            y={HEIGHT - 6}
            textAnchor="middle"
            className="fill-muted-foreground text-[11px]"
          >
            {tick.text}
          </text>
        ))}
        {g.bars.map((bar) => (
          <g key={bar.series + ":" + bar.index}>
            <rect
              x={bar.x}
              y={bar.y}
              width={bar.width}
              height={bar.height}
              rx={2}
              fill={color(bar.series)}
            />
            {/* Full height, so that short and zero bars can still be pointed at. */}
            <rect
              x={bar.x}
              y={g.top}
              width={bar.width}
              height={g.bottom - g.top}
              fill="transparent"
              data-mark
              {...mark(pointText(bar.series, bar.index))}
            />
          </g>
        ))}
        {g.lines.map((line) => (
          <g key={line.series}>
            {line.area ? (
              <path d={line.area} fill={color(line.series)} fillOpacity={0.18} />
            ) : null}
            <path
              d={line.path}
              fill="none"
              stroke={color(line.series)}
              strokeWidth={2}
              strokeLinejoin="round"
            />
          </g>
        ))}
        {g.lines.flatMap((line) =>
          line.points.map((point, index) => (
            <g key={line.series + ":" + index}>
              <circle cx={point.x} cy={point.y} r={3} fill={color(line.series)} />
              <circle
                cx={point.x}
                cy={point.y}
                r={9}
                fill="transparent"
                data-mark
                {...mark(pointText(line.series, index))}
              />
            </g>
          )),
        )}
      </svg>
    );
  }

  function round() {
    const parts = slices(chart, PIE);
    return (
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <svg
          role="img"
          aria-label={summary}
          width={PIE}
          height={PIE}
          viewBox={`0 0 ${PIE} ${PIE}`}
          className="shrink-0"
        >
          {parts.map((slice) =>
            slice.path ? (
              <path
                key={slice.index}
                d={slice.path}
                fill={color(slice.index)}
                data-mark
                {...mark(
                  `${slice.label} · ${withUnit(slice.value)} · ${percent.format(slice.share)}`,
                )}
              />
            ) : null,
          )}
        </svg>
        <ul className="grid min-w-44 flex-1 grid-cols-[auto_1fr_auto_auto] items-center gap-x-2 gap-y-1 text-xs">
          {parts.map((slice) => (
            <li key={slice.index} className="contents">
              <span className="size-2.5 rounded-sm" style={{ background: color(slice.index) }} />
              <span className="min-w-0 wrap-anywhere">{slice.label}</span>
              <span className="text-end tabular-nums">{withUnit(slice.value)}</span>
              <span className="text-end tabular-nums text-muted-foreground">
                {percent.format(slice.share)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <figure className="flex w-full min-w-0 flex-col gap-2">
      {chart.title || chart.unit ? (
        <figcaption className="text-sm font-medium">
          {chart.title}
          {chart.unit ? (
            <span className="font-normal text-muted-foreground">
              {chart.title ? ` (${chart.unit})` : chart.unit}
            </span>
          ) : null}
        </figcaption>
      ) : null}
      {!isRound(chart) && chart.series.length > 1 ? (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {chart.series.map((series, index) => (
            <li key={index} className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm" style={{ background: color(index) }} />
              {series.name}
            </li>
          ))}
        </ul>
      ) : null}
      <div ref={ref} className="w-full min-w-0 overflow-hidden">
        {isRound(chart) ? round() : cartesian()}
      </div>
      {/* Always present, so showing a value does not move what follows. */}
      <p aria-live="polite" className="min-h-4 text-xs tabular-nums text-muted-foreground">
        {active}
      </p>
    </figure>
  );
}
