import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import type { Of } from "@t3tools/shared/a2ui";
import { requireOptionalNativeModule } from "expo";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";

type Part = "date" | "time";
const two = (n: number) => String(n).padStart(2, "0");
const dayOf = (date: Date) =>
  `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
const clockOf = (date: Date) => `${two(date.getHours())}:${two(date.getMinutes())}`;

/**
 * The picker speaks in local Dates, so build and read them with local parts only: the string's
 * day can then never shift with the time zone.
 */
function localDate(day: string, clock: string) {
  const [year, month, date] = day.split("-").map(Number);
  const [hour, minute] = clock.split(":").map(Number);
  return new Date(year!, month! - 1, date!, hour!, minute!);
}

export function DateTimeField(props: {
  readonly node: Of<"DateTimeInput">;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const { node, value, disabled } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const { colors, colorScheme } = useControlTheme();
  const date = node.enableDate === true;
  const time = node.enableTime === true;
  const [open, setOpen] = useState<Part | null>(null);
  // The iOS picker is inline, so its choice waits here until Done.
  const [draft, setDraft] = useState<Date | null>(null);

  /** Both halves of a value or a bound, "" where it has none. */
  const split = (v: string | undefined) => {
    const [first = "", second = ""] = (v ?? "").split("T");
    return date ? { day: first, clock: second } : { day: "", clock: first };
  };
  const current = split(value);
  const min = split(node.min);
  const max = split(node.max);
  const clamp = (v: string) =>
    node.min && v < node.min ? node.min : node.max && v > node.max ? node.max : v;

  const pickerValue = (part: Part) => {
    const today = dayOf(new Date());
    const start = clamp(
      [date ? current.day || today : "", time ? current.clock || "12:00" : ""]
        .filter(Boolean)
        .join("T"),
    );
    const halves = split(start);
    return localDate(halves.day || today, part === "time" ? halves.clock : "12:00");
  };
  function commit(part: Part, picked: Date) {
    const day = part === "date" ? dayOf(picked) : current.day || dayOf(new Date());
    const clock = part === "time" ? clockOf(picked) : current.clock || "12:00";
    props.onChange(clamp([date ? day : "", time ? clock : ""].filter(Boolean).join("T")));
  }
  const close = () => {
    setOpen(null);
    setDraft(null);
  };

  const shown = (part: Part) => {
    if (part === "date" ? !current.day : !current.clock) {
      return part === "date" ? gt`Choose a date` : gt`Choose a time`;
    }
    const at = new Date(
      `${part === "date" ? current.day : "2000-01-01"}T${part === "time" ? current.clock : "00:00"}:00Z`,
    );
    return new Intl.DateTimeFormat(locale, {
      ...(part === "date" ? { dateStyle: "medium" } : { hour: "2-digit", minute: "2-digit" }),
      timeZone: "UTC",
    }).format(at);
  };

  const picker = (part: Part) => {
    const shared = {
      mode: part,
      value: draft ?? pickerValue(part),
      minimumDate: part === "date" && min.day ? localDate(min.day, "00:00") : undefined,
      maximumDate: part === "date" && max.day ? localDate(max.day, "23:59") : undefined,
      themeVariant: colorScheme,
      accentColor: String(colors["--color-primary"]),
    };
    if (Platform.OS === "android") {
      return (
        // Recycled thread rows can detach a zero-sized native dialog host.
        <OverlayPortal>
          <DateTimePicker
            {...shared}
            presentation="dialog"
            is24Hour={
              requireOptionalNativeModule<{ is24HourFormat(): boolean }>(
                "T3NativeControls",
              )?.is24HourFormat() ?? true
            }
            onValueChange={(_event, picked) => {
              commit(part, picked);
              close();
            }}
            onDismiss={close}
          />
        </OverlayPortal>
      );
    }
    return (
      <View className="gap-2 rounded-2xl border border-border-subtle p-3">
        <DateTimePicker
          {...shared}
          locale={locale}
          display={part === "date" ? "inline" : "spinner"}
          onValueChange={(_event, picked) => setDraft(picked)}
        />
        <View className="flex-row justify-end gap-2">
          <Button label={gt`Cancel`} tone="text" onPress={close} />
          <Button
            label={gt`Done`}
            tone="primary"
            onPress={() => {
              commit(part, shared.value);
              close();
            }}
          />
        </View>
      </View>
    );
  };

  return (
    <>
      <Text className="font-t3-medium">{node.label}</Text>
      <View className="flex-row flex-wrap items-center gap-2">
        {(["date", "time"] as const)
          .filter((part) => (part === "date" ? date : time))
          .map((part) => (
            <Pressable
              key={part}
              className={cn(
                "min-h-12 min-w-32 grow flex-row items-center gap-2 rounded-2xl border border-input-border bg-input px-3.5 py-2 active:opacity-70",
                disabled && "opacity-45",
              )}
              accessibilityRole="button"
              accessibilityLabel={`${node.label}, ${shown(part)}`}
              accessibilityState={{ disabled, expanded: open === part }}
              disabled={disabled}
              onPress={() => {
                setDraft(null);
                setOpen(part);
              }}
            >
              <SymbolView
                name={part === "date" ? "calendar.badge.clock" : "clock"}
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
              <Text
                className={cn(
                  "min-w-0 shrink",
                  (part === "date" ? !current.day : !current.clock) && "text-foreground-muted",
                )}
              >
                {shown(part)}
              </Text>
            </Pressable>
          ))}
        {value ? (
          <Pressable
            className="size-12 items-center justify-center rounded-full active:bg-subtle"
            accessibilityRole="button"
            accessibilityLabel={gt`Clear ${{ label: node.label }}`}
            accessibilityState={{ disabled }}
            disabled={disabled}
            onPress={() => {
              close();
              props.onChange("");
            }}
          >
            <SymbolView name="xmark" size={18} tintColorClassName="accent-foreground-muted" />
          </Pressable>
        ) : null}
      </View>
      {open && !disabled ? picker(open) : null}
    </>
  );
}
