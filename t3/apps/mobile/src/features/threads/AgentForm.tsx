import { useState, type ReactNode, createContext, useContext } from "react";
import { useGT } from "gt-react-native";
import {
  choose,
  display,
  key,
  reply,
  submission,
  type Surface,
  type Component,
} from "@t3tools/shared/a2ui";
import { Pressable, View, ScrollView } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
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
                ? "rounded-xl border border-border p-3"
                : n.component === "Row"
                  ? "flex flex-row flex-wrap gap-3"
                  : "flex flex-col gap-3"
            }
          >
            {n.component === "Card" ? draw(n.child) : n.children.map(draw)}
          </View>
        );
      case "Text":
        return <Text key={id}>{display(n, values)}</Text>;
      case "Button": {
        const label = display(surface.nodes.get(n.child)!, values);
        return <Button key={id} label={label} disabled={disabled} onPress={() => submit(n)} />;
      }
      case "TextField": {
        const k = key(n.value);
        return (
          <View key={id}>
            <Text>{n.label}</Text>
            <AppTextInput
              className="rounded-lg border border-border p-2"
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
          <View key={id}>
            <Text>{n.label}</Text>
            {n.options.map((o) => {
              const checked = selected.includes(o.value);
              const toggle = () => set({ ...values, [k]: choose(selected, o.value, multi) });
              return (
                <Pressable
                  key={o.value}
                  className="py-3"
                  accessibilityRole={multi ? "checkbox" : "radio"}
                  accessibilityState={{ checked, disabled }}
                  disabled={disabled}
                  onPress={toggle}
                >
                  <Text>
                    {checked ? "✓ " : "○ "}
                    {o.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        );
      }
      case "Table":
        return (
          <ScrollView horizontal key={id}>
            <View>
              {[n.columns, ...n.rows].map((row, i) => (
                <View key={i} className="flex-row">
                  {row.map((cell, j) => (
                    <Text
                      key={j}
                      className="w-32 p-2"
                      accessibilityRole={i === 0 ? "header" : "text"}
                      accessibilityLabel={i === 0 ? cell : n.columns[j] + ", " + cell}
                    >
                      {cell}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        );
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
    <View className="my-3 flex flex-col gap-2 rounded-xl border border-border p-3">
      <Text accessibilityLiveRegion="polite">{note}</Text>
      {draw("root")}
    </View>
  );
}
