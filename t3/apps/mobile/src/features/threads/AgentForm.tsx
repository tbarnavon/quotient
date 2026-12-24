import { useState, type ReactNode, createContext, useContext } from "react";
import { useGT } from "gt-react-native";
import {
  answerForm,
  blocked,
  buttonVariant,
  childIds,
  display,
  interactive,
  key,
  moveForm,
  openForm,
  problem,
  reply,
  titleId,
  triggerLabel,
  type Align,
  type Component,
  type FormState,
  type Justify,
  type Of,
  type Surface,
  type Value,
} from "@t3tools/shared/a2ui";
import { View, ScrollView } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { AgentChart } from "./AgentFormChart";
import { AgentModal, AgentTable, AgentTabs } from "./AgentFormContainers";
import { DateTimeField } from "./AgentFormDateTime";
import { AgentFormIcon } from "./AgentFormIcon";
import { ChoiceInput, Field, Option, SliderInput, TextFieldInput } from "./AgentFormInputs";
import { AgentImage, AgentMedia } from "./AgentFormMedia";

export const FormSender = createContext<((text: string) => Promise<unknown>) | undefined>(
  undefined,
);

const TONES = { primary: "primary", default: "secondary", borderless: "text" } as const;
const JUSTIFY: Record<Justify, string> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  stretch: "justify-start",
  spaceBetween: "justify-between",
  spaceAround: "justify-around",
  spaceEvenly: "justify-evenly",
};
const ALIGN: Record<Align, string> = {
  start: "items-start",
  center: "items-center",
  end: "items-end",
  stretch: "items-stretch",
};

/** Text, icons and buttons keep their own size; everything else wants the room it can get. */
function compact(node: Component) {
  return (
    node.component === "Text" ||
    node.component === "Icon" ||
    node.component === "Button" ||
    node.component === "Modal" ||
    (node.component === "Image" && (node.variant === "icon" || node.variant === "avatar"))
  );
}

export function AgentForm({ surface }: { surface: Surface }) {
  const send = useContext(FormSender);
  const gt = useGT();
  const [held, setForm] = useState(() => openForm(surface));
  let form = held;
  if (held.surface.source !== surface.source) {
    form = moveForm(held, surface);
    setForm(form);
  }
  const { values, touched, status, once } = form;
  const disabled = !send || status === "sending" || status === "sent";
  /** Ignored once an update has started a new round. */
  function mark(next: FormState["status"]) {
    setForm((current) => (current.once === once ? { ...current, status: next } : current));
  }
  function submit(n: Of<"Button">) {
    if (!send || disabled || blocked(surface, n, values)) return;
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
  function change(k: string, value: Value) {
    setForm((current) => answerForm(current, k, value));
  }
  const title = titleId(surface);
  function input(n: Component & { value: { "@path": string } }, control: ReactNode) {
    const found = touched.has(key(n.value)) ? problem(n, values) : undefined;
    return <Field error={found && (found.message ?? gt`Check this answer.`)}>{control}</Field>;
  }
  /** One child, sized and aligned for the container it sits in. */
  function place(id: string, parent: Component): ReactNode {
    const n = surface.nodes.get(id)!;
    const vertical = n.component === "Divider" && n.axis === "vertical";
    if (parent.component === "Row") {
      return (
        <View
          key={id}
          className={cn(
            vertical ? "self-stretch" : "min-w-0",
            !n.weight && !vertical && (compact(n) ? "shrink" : "grow basis-36"),
          )}
          style={n.weight ? { flex: n.weight } : undefined}
        >
          {draw(id, parent.align === "stretch")}
        </View>
      );
    }
    const horizontal = parent.component === "List" && parent.direction === "horizontal";
    return (
      <View
        key={id}
        className={cn(
          horizontal
            ? vertical
              ? "self-stretch"
              : compact(n)
                ? "max-w-64"
                : "w-64"
            : !compact(n) && "self-stretch",
        )}
      >
        {draw(id, "align" in parent && parent.align === "stretch")}
      </View>
    );
  }
  function draw(id: string, stretch = false): ReactNode {
    const n = surface.nodes.get(id)!;
    switch (n.component) {
      case "Column":
        return (
          <View
            className={cn(
              "flex-col gap-4",
              JUSTIFY[n.justify ?? "start"],
              ALIGN[n.align ?? "stretch"],
            )}
          >
            {n.children.map((child) => place(child, n))}
          </View>
        );
      case "Row": {
        const small = childIds(n).every((child) => compact(surface.nodes.get(child)!));
        return (
          <View
            className={cn(
              "flex-row flex-wrap gap-3",
              JUSTIFY[n.justify ?? "start"],
              ALIGN[n.align ?? (small ? "center" : "stretch")],
            )}
          >
            {n.children.map((child) => place(child, n))}
          </View>
        );
      }
      case "List":
        return n.direction === "horizontal" ? (
          <ScrollView horizontal>
            <View className={cn("flex-row gap-3", ALIGN[n.align ?? "stretch"])}>
              {n.children.map((child) => place(child, n))}
            </View>
          </ScrollView>
        ) : (
          <View className={cn("flex-col gap-3", ALIGN[n.align ?? "stretch"])}>
            {n.children.map((child) => place(child, n))}
          </View>
        );
      case "Card":
        return (
          <View className="rounded-2xl border border-border-subtle bg-card p-3">
            {draw(n.child)}
          </View>
        );
      case "Tabs":
        return <AgentTabs key={id} tabs={n.tabs} draw={draw} />;
      case "Modal": {
        const trigger = surface.nodes.get(n.trigger)!;
        return (
          <AgentModal
            key={id}
            label={triggerLabel(surface, n, values)}
            tone={TONES[(trigger.component === "Button" && trigger.variant) || "default"]}
            fullWidth={stretch}
            content={() => (
              <>
                {draw(n.content)}
                {footer}
              </>
            )}
          />
        );
      }
      case "Divider":
        return (
          <View
            className={
              n.axis === "vertical"
                ? "min-h-6 w-px flex-1 self-center bg-border"
                : "h-px self-stretch bg-border"
            }
          />
        );
      case "Text":
        return (
          <Text
            textRole={id === title ? "headline" : n.variant === "caption" ? "footnote" : "body"}
            className={cn(
              id === title && "font-t3-medium",
              id !== title && n.variant === "caption" && "text-foreground-secondary",
            )}
            accessibilityRole={id === title ? "header" : "text"}
          >
            {display(n, values)}
          </Text>
        );
      case "Icon":
        return <AgentFormIcon name={n.name} />;
      case "Image":
        return <AgentImage key={id} node={n} />;
      case "Video":
      case "AudioPlayer":
        return <AgentMedia key={id} node={n} />;
      case "Chart":
        return <AgentChart key={id} node={n} />;
      case "Table":
        return <AgentTable node={n} />;
      case "Button": {
        const why = send && status !== "sent" ? blocked(surface, n, values) : undefined;
        return (
          <View className="gap-1">
            <Button
              tone={TONES[buttonVariant(surface, n)]}
              fullWidth={stretch}
              label={display(surface.nodes.get(n.child)!, values)}
              loading={status === "sending"}
              disabled={disabled || Boolean(why)}
              onPress={() => submit(n)}
            />
            {why ? (
              <Text textRole="footnote" className="text-foreground-secondary">
                {why.message ?? gt`Check your answers to continue.`}
              </Text>
            ) : null}
          </View>
        );
      }
      case "TextField":
        return input(
          n,
          <TextFieldInput
            node={n}
            value={values[key(n.value)]!}
            disabled={disabled}
            onChange={(value) => change(key(n.value), value)}
          />,
        );
      case "CheckBox":
        return input(
          n,
          <ListSection>
            <Option
              first
              multiple
              label={n.label}
              checked={values[key(n.value)] === true}
              disabled={disabled}
              onPress={() => change(key(n.value), values[key(n.value)] !== true)}
            />
          </ListSection>,
        );
      case "ChoicePicker":
        return input(
          n,
          <ChoiceInput
            key={id}
            node={n}
            value={values[key(n.value)]!}
            disabled={disabled}
            onChange={(value) => change(key(n.value), value)}
          />,
        );
      case "Slider":
        return input(
          n,
          <SliderInput
            node={n}
            value={values[key(n.value)]!}
            disabled={disabled}
            onChange={(value) => change(key(n.value), value)}
          />,
        );
      case "DateTimeInput":
        return input(
          n,
          <DateTimeField
            key={id}
            node={n}
            value={String(values[key(n.value)])}
            disabled={disabled}
            onChange={(value) => change(key(n.value), value)}
          />,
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
  const footer = interactive(surface) ? (
    <Text
      textRole="footnote"
      className={status === "error" ? "text-danger-foreground" : "text-foreground-muted"}
      accessibilityLiveRegion="polite"
    >
      {note}
    </Text>
  ) : null;
  return (
    <View className="my-3 flex flex-col gap-4 rounded-[20px] border border-border bg-card-alt p-4">
      {draw("root")}
      {footer}
    </View>
  );
}
