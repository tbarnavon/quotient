import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export type Tag = { readonly label: string; readonly tone?: "info" | "warning" | "muted" };

function TagPill({ tag }: { readonly tag: Tag }) {
  const tone =
    tag.tone === "warning"
      ? "border-warning text-warning-foreground"
      : tag.tone === "info"
        ? "border-primary text-primary-text"
        : "border-border-subtle text-foreground-muted";
  return (
    <Text textRole="footnote" className={`rounded-full border px-2 ${tone}`}>
      {tag.label}
    </Text>
  );
}

/** One line of a cheat sheet list that opens in place to show its details. */
export function ExpandRow({
  title,
  subtitle,
  meta,
  tags = [],
  muted = false,
  divider = false,
  trailing,
  children,
}: {
  readonly title: string;
  readonly subtitle?: string;
  readonly meta?: string;
  readonly tags?: ReadonlyArray<Tag>;
  readonly muted?: boolean;
  readonly divider?: boolean;
  /** A control beside the row that does not open it. */
  readonly trailing?: ReactNode;
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View className="flex-row items-center pe-4">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          className="min-w-0 flex-1 flex-row items-start gap-3 py-3 ps-4 pe-2"
          onPress={() => setOpen(!open)}
        >
          <View className="pt-1">
            <SymbolView
              name={open ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-chevron"
            />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className={muted ? "text-foreground-muted" : "font-t3-medium text-foreground"}>
              {title}
            </Text>
            {subtitle ? (
              <Text textRole="footnote" className="font-mono text-foreground-muted">
                {subtitle}
              </Text>
            ) : null}
            {meta ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {meta}
              </Text>
            ) : null}
            {tags.length > 0 ? (
              <View className="mt-1 flex-row flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <TagPill key={tag.label} tag={tag} />
                ))}
              </View>
            ) : null}
          </View>
        </Pressable>
        {trailing}
      </View>
      {open ? <View className="gap-5 px-4 pb-5">{children}</View> : null}
    </View>
  );
}

/** A titled block inside an opened row. */
export function DetailBlock({
  title,
  hint,
  action,
  children,
}: {
  readonly title: string;
  readonly hint?: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 font-t3-medium text-foreground">{title}</Text>
        {action}
      </View>
      {hint ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {hint}
        </Text>
      ) : null}
      {children}
    </View>
  );
}
