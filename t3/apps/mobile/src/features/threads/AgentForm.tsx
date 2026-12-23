import { useState, type ReactNode, createContext, useContext } from "react";
import { useGT } from "gt-react-native";
import {
  choose,
  display,
  key,
  reply,
  submission,
  titleId,
  type Surface,
  type Component,
} from "@t3tools/shared/a2ui";
import { Pressable, View, ScrollView } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";

export const FormSender = createContext<((text: string) => Promise<unknown>) | undefined>(
  undefined,
);

export function AgentForm({ surface }: { surface: Surface }) {
  const send = useContext(FormSender);
  const gt = useGT();
  const [values, set] = useState(surface.initial);
  const [once] = useState(submission);
  const [status, mark] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const disabled = !send || status === "sending" || status === "sent";
  function submit(n: Component & { component: "Button" }) {
    if (!send || disabled) return;
    const dispatch = send;
    void once(() => {
      mark("sending");
      return dispatch(reply(surface, n, values));
    })
      .then((ok) => {
        if (ok) mark("sent");
      })
      .catch(() => mark("error"));
  }
  const title = titleId(surface);
  function draw(id: string): ReactNode {
    const n = surface.nodes.get(id)!;
    switch (n.component) {
      case "Card":
      case "Column":
      case "Row":
        return (
          <View
            key={id}
            className={
              n.component === "Card"
                ? "rounded-2xl border border-border-subtle p-3"
                : n.component === "Row"
                  ? "flex flex-row flex-wrap gap-3"
                  : "flex flex-col gap-5"
            }
          >
            {n.component === "Card" ? draw(n.child) : n.children.map(draw)}
          </View>
        );
      case "Text":
        return (
          <Text
            key={id}
            textRole={id === title ? "headline" : "body"}
            className={id === title ? "font-t3-medium" : undefined}
            accessibilityRole={id === title ? "header" : "text"}
          >
            {display(n, values)}
          </Text>
        );
      case "Button": {
        const label = display(surface.nodes.get(n.child)!, values);
        return (
          <Button
            key={id}
            tone="primary"
            label={label}
            loading={status === "sending"}
            disabled={disabled}
            onPress={() => submit(n)}
          />
        );
      }
      case "TextField": {
        const k = key(n.value);
        return (
          <View key={id} className="gap-2">
            <Text className="font-t3-medium">{n.label}</Text>
            <AppTextInput
              accessibilityLabel={n.label}
              maxLength={512}
              value={String(values[k])}
              editable={!disabled}
              onChangeText={(text) => set({ ...values, [k]: text })}
            />
          </View>
        );
      }
      case "ChoicePicker": {
        const k = key(n.value),
          selected = values[k] as string[],
          multi = n.variant === "multipleSelection";
        return (
          <View key={id} className="gap-2">
            <Text className="font-t3-medium">{n.label}</Text>
            {multi ? (
              <Text textRole="footnote" className="text-foreground-secondary">
                {gt`Select all that apply`}
              </Text>
            ) : null}
            <ListSection>
              {n.options.map((o, index) => {
                const checked = selected.includes(o.value);
                const toggle = () => set({ ...values, [k]: choose(selected, o.value, multi) });
                return (
                  <Pressable
                    key={o.value}
                    className={cn(
                      "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
                      index > 0 && "border-t border-border-subtle",
                      disabled && "opacity-45",
                    )}
                    accessibilityRole={multi ? "checkbox" : "radio"}
                    accessibilityState={{ checked, disabled }}
                    disabled={disabled}
                    onPress={toggle}
                  >
                    <View
                      className={cn(
                        "size-6 items-center justify-center border-2",
                        multi ? "rounded-md" : "rounded-full",
                        checked ? "border-primary bg-primary" : "border-foreground-muted",
                      )}
                    >
                      {checked ? (
                        <SymbolView
                          name="checkmark"
                          size={14}
                          tintColorClassName="accent-primary-foreground"
                          type="monochrome"
                          weight="semibold"
                        />
                      ) : null}
                    </View>
                    <Text textRole="body" className="min-w-0 flex-1">
                      {o.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ListSection>
          </View>
        );
      }
      case "Table": {
        // Up to three columns share the width; more would be too narrow, so they scroll.
        const wide = n.columns.length > 3;
        const table = (
          <View className="overflow-hidden rounded-2xl border border-border-subtle">
            {[n.columns, ...n.rows].map((row, i) => (
              <View
                key={i}
                className={cn(
                  "flex-row",
                  i === 0 ? "bg-subtle" : "border-t border-border-subtle",
                )}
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
                    accessibilityLabel={i === 0 ? cell : n.columns[j] + ", " + cell}
                  >
                    {cell}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        );
        return wide ? (
          <ScrollView horizontal key={id}>
            {table}
          </ScrollView>
        ) : (
          <View key={id}>{table}</View>
        );
      }
    }
  }
  const note = !send
    ? gt`Read only`
    : status === "sent"
      ? gt`Submitted`
      : status === "error"
        ? gt`Could not send. Try again.`
        : gt`Agent form · Buttons send answers to this chat`;
  return (
    <View className="my-3 flex flex-col gap-4 rounded-[20px] border border-border bg-card-alt p-4">
      {draw("root")}
      <Text
        textRole="footnote"
        className={status === "error" ? "text-danger-foreground" : "text-foreground-muted"}
        accessibilityLiveRegion="polite"
      >
        {note}
      </Text>
    </View>
  );
}
