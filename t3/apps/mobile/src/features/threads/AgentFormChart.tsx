import type { Of } from "@t3tools/shared/a2ui";
import { chartColors, describe, isRound, plot, slices } from "@t3tools/shared/a2ui-chart";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Svg, { Circle, Line, Path, Rect, Text as SvgText } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";

type Chart = Of<"Chart">;
const HEIGHT = 200;
const colorAt = (index: number) => chartColors[index % chartColors.length]!;

export function AgentChart({ node }: { node: Chart }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 12 });
  const exact = (v: number) => number.format(v) + (node.unit ? " " + node.unit : "");
  const summary = [node.title, describe(node, exact)].filter(Boolean).join(". ");
  return (
    <View
      className="gap-2 self-stretch"
      onLayout={(event) => setWidth(Math.floor(event.nativeEvent.layout.width))}
    >
      {node.title ? (
        <Text className="font-t3-medium" accessibilityRole="header">
          {node.title}
        </Text>
      ) : null}
      {node.unit ? (
        <Text textRole="footnote" className="text-foreground-secondary">
          {gt`Unit: ${{ unit: node.unit }}`}
        </Text>
      ) : null}
      {width <= 0 ? null : isRound(node) ? (
        <Pie
          node={node}
          width={width}
          label={summary}
          exact={exact}
          selected={selected}
          onSelect={setSelected}
        />
      ) : (
        <Axes
          node={node}
          width={width}
          label={summary}
          selected={selected}
          onSelect={setSelected}
          exact={exact}
        />
      )}
      {!isRound(node) && node.series.length > 1 ? (
        <View className="flex-row flex-wrap gap-x-4 gap-y-1">
          {node.series.map((series, index) => (
            <View key={index} className="flex-row items-center gap-1.5">
              <View className="size-3 rounded-sm" style={{ backgroundColor: colorAt(index) }} />
              <Text textRole="footnote">{series.name}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

type DrawingProps = {
  readonly node: Chart;
  readonly width: number;
  readonly label: string;
  readonly exact: (value: number) => string;
  readonly selected: number | null;
  readonly onSelect: (index: number) => void;
};

function Axes({ node, width, label, exact, selected, onSelect }: DrawingProps) {
  const locale = useFormattingLocale();
  const { colors } = useControlTheme();
  const compact = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 2,
  });
  const drawing = plot(node, width, HEIGHT, (v) => compact.format(v));
  const band = (drawing.right - drawing.left) / node.labels.length;
  const muted = String(colors["--color-foreground-muted"]);
  const grid = String(colors["--color-border"]);
  return (
    <>
      <View>
        <View accessible accessibilityRole="image" accessibilityLabel={label}>
          <Svg width={width} height={HEIGHT}>
            {selected === null ? null : (
              <Rect
                x={drawing.left + band * selected}
                y={drawing.top}
                width={band}
                height={drawing.bottom - drawing.top}
                fill={muted}
                opacity={0.14}
              />
            )}
            {drawing.yTicks.map((tick) => (
              <Line
                key={"grid" + tick.y}
                x1={drawing.left}
                x2={drawing.right}
                y1={tick.y}
                y2={tick.y}
                stroke={grid}
                strokeWidth={1}
              />
            ))}
            {drawing.yTicks.map((tick) => (
              <SvgText
                key={"y" + tick.y}
                x={drawing.left - 6}
                y={tick.y + 4}
                fontSize={11}
                textAnchor="end"
                fill={muted}
              >
                {tick.text}
              </SvgText>
            ))}
            {drawing.xTicks.map((tick) => (
              <SvgText
                key={"x" + tick.x}
                x={tick.x}
                y={HEIGHT - 6}
                fontSize={11}
                textAnchor="middle"
                fill={muted}
              >
                {tick.text}
              </SvgText>
            ))}
            {drawing.bars.map((bar) => (
              <Rect
                key={bar.series + ":" + bar.index}
                x={bar.x}
                y={bar.y}
                width={bar.width}
                height={bar.height}
                rx={Math.min(3, bar.width / 2)}
                fill={colorAt(bar.series)}
              />
            ))}
            {drawing.lines.map((line) =>
              line.area ? (
                <Path
                  key={"area" + line.series}
                  d={line.area}
                  fill={colorAt(line.series)}
                  opacity={0.18}
                />
              ) : null,
            )}
            {drawing.lines.map((line) => (
              <Path
                key={"line" + line.series}
                d={line.path}
                stroke={colorAt(line.series)}
                strokeWidth={2.5}
                strokeLinejoin="round"
                fill="none"
              />
            ))}
            {drawing.lines.map((line) =>
              line.points.map((point, index) => (
                <Circle
                  key={line.series + ":" + index}
                  cx={point.x}
                  cy={point.y}
                  r={index === selected ? 5 : node.labels.length > 24 ? 1.5 : 3.5}
                  fill={colorAt(line.series)}
                />
              )),
            )}
          </Svg>
        </View>
        {/* Whole columns are pressable: bars and points alone are too small to hit. */}
        {node.labels.map((name, index) => (
          <Pressable
            key={index}
            accessibilityRole="button"
            accessibilityLabel={[
              name,
              ...node.series.map((s) => s.name + " " + exact(s.values[index]!)),
            ].join(", ")}
            accessibilityState={{ selected: index === selected }}
            onPress={() => onSelect(index)}
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: drawing.left + band * index,
              width: band,
            }}
          />
        ))}
      </View>
      {selected === null ? null : (
        <View className="rounded-xl bg-subtle px-3 py-2" accessibilityLiveRegion="polite">
          <Text textRole="footnote" className="font-t3-medium">
            {node.labels[selected]}
          </Text>
          {node.series.map((series, index) => (
            <Text key={index} textRole="footnote">
              {series.name + ": " + exact(series.values[selected]!)}
            </Text>
          ))}
        </View>
      )}
    </>
  );
}

function Pie({ node, width, label, exact, selected, onSelect }: DrawingProps) {
  const locale = useFormattingLocale();
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const size = Math.min(width, 220);
  const parts = slices(node, size);
  return (
    <>
      <View className="self-center" accessible accessibilityRole="image" accessibilityLabel={label}>
        <Svg width={size} height={size}>
          {parts.map((part) =>
            part.path ? (
              <Path
                key={part.index}
                d={part.path}
                fill={colorAt(part.index)}
                opacity={selected === null || selected === part.index ? 1 : 0.4}
                onPress={() => onSelect(part.index)}
              />
            ) : null,
          )}
        </Svg>
      </View>
      <View>
        {parts.map((part) => (
          <Pressable
            key={part.index}
            className={cn(
              "min-h-11 flex-row items-center gap-2 rounded-xl px-2 py-1.5",
              selected === part.index && "bg-subtle-strong",
            )}
            accessibilityRole="button"
            accessibilityState={{ selected: selected === part.index }}
            onPress={() => onSelect(part.index)}
          >
            <View className="size-3 rounded-sm" style={{ backgroundColor: colorAt(part.index) }} />
            <Text textRole="footnote" className="min-w-0 flex-1">
              {part.label}
            </Text>
            <Text textRole="footnote" className="shrink text-right">
              {exact(part.value) + " · " + percent.format(part.share)}
            </Text>
          </Pressable>
        ))}
      </View>
    </>
  );
}
