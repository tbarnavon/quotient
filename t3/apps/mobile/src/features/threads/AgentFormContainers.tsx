import type { Of } from "@t3tools/shared/a2ui";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button, type ButtonProps } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";

export function AgentTabs(props: {
  readonly tabs: Of<"Tabs">["tabs"];
  readonly draw: (id: string) => ReactNode;
}) {
  const [selected, setSelected] = useState(0);
  const { tabs } = props;
  const short =
    tabs.length <= 4 &&
    tabs.every((tab) => tab.title.length <= 12) &&
    tabs.reduce((sum, tab) => sum + tab.title.length, 0) <= 28;
  return (
    <View className="gap-3 self-stretch">
      {short ? (
        <SegmentedControl
          variant="card"
          role="tab"
          options={tabs.map((tab, value) => ({ value, label: tab.title }))}
          selected={selected}
          onSelect={setSelected}
        />
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View className="flex-row gap-2" accessibilityRole="tablist">
            {tabs.map((tab, index) => (
              <Pressable
                key={index}
                className={cn(
                  "min-h-11 justify-center rounded-full px-4 py-2 active:opacity-70",
                  index === selected ? "bg-primary" : "bg-subtle",
                )}
                accessibilityRole="tab"
                accessibilityState={{ selected: index === selected }}
                onPress={() => setSelected(index)}
              >
                <Text
                  className={cn("font-t3-medium", index === selected && "text-primary-foreground")}
                >
                  {tab.title}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
      )}
      {/* Keyed so that state, such as a loaded image, never carries over to another tab. */}
      <View key={tabs[selected]!.child}>{props.draw(tabs[selected]!.child)}</View>
    </View>
  );
}

export function AgentModal(props: {
  readonly label: string;
  readonly tone: ButtonProps["tone"];
  readonly fullWidth?: boolean;
  /** Called only while open. */
  readonly content: () => ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <>
      <Button
        label={props.label}
        tone={props.tone}
        fullWidth={props.fullWidth}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <Modal visible transparent animationType="fade" onRequestClose={close}>
          <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
            <View className="flex-1 justify-center px-4 py-12">
              <Pressable
                className="absolute inset-0 bg-black/50"
                accessibilityRole="button"
                accessibilityLabel={gt`Close dialog`}
                onPress={close}
              />
              <View
                accessibilityViewIsModal
                className="max-h-full overflow-hidden rounded-[20px] border border-border bg-card-alt"
              >
                <View className="flex-row items-center gap-2 border-b border-border-subtle py-2 pl-4 pr-2">
                  <Text
                    textRole="headline"
                    className="min-w-0 flex-1 font-t3-medium"
                    accessibilityRole="header"
                  >
                    {props.label}
                  </Text>
                  <Pressable
                    className="size-11 items-center justify-center rounded-full active:bg-subtle"
                    accessibilityRole="button"
                    accessibilityLabel={gt`Close`}
                    onPress={close}
                  >
                    <SymbolView name="xmark" size={20} tintColorClassName="accent-foreground" />
                  </Pressable>
                </View>
                <ScrollView
                  keyboardShouldPersistTaps="handled"
                  contentContainerClassName="gap-4 p-4"
                  style={{ flexGrow: 0 }}
                >
                  {props.content()}
                </ScrollView>
              </View>
            </View>
          </KeyboardAvoidingView>
        </Modal>
      ) : null}
    </>
  );
}

export function AgentTable({ node }: { node: Of<"Table"> }) {
  // Up to three columns share the width; more would be too narrow, so they scroll.
  const wide = node.columns.length > 3;
  const table = (
    <View className="overflow-hidden rounded-2xl border border-border-subtle">
      {[node.columns, ...node.rows].map((row, i) => (
        <View
          key={i}
          className={cn("flex-row", i === 0 ? "bg-subtle" : "border-t border-border-subtle")}
        >
          {row.map((cell, j) => (
            <Text
              key={j}
              textRole="footnote"
              className={cn(
                "px-3 py-2.5",
                wide ? "w-36" : "min-w-0 flex-1",
                i === 0 && "font-t3-medium text-foreground-secondary",
              )}
              accessibilityRole={i === 0 ? "header" : "text"}
              accessibilityLabel={i === 0 ? cell : node.columns[j] + ", " + cell}
            >
              {cell}
            </Text>
          ))}
        </View>
      ))}
    </View>
  );
  return wide ? <ScrollView horizontal>{table}</ScrollView> : table;
}
