import { useId, useState, type ReactNode } from "react";
import { useGT } from "gt-react";
import {
  answerForm,
  blocked,
  buttonVariant,
  display,
  interactive,
  key,
  moveForm,
  openForm,
  reply,
  titleId,
  triggerLabel,
  type Align,
  type Component,
  type FormState,
  type Justify,
  type Of,
  type Surface,
} from "@t3tools/shared/a2ui";
import { Button, type ButtonVariant } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { cn } from "~/lib/utils";
import { AgentFormChart } from "./AgentFormChart";
import { AgentFormInput, outOfRange } from "./AgentFormInputs";
import { AgentFormMedia } from "./AgentFormMedia";
import { AgentFormIcon, AgentFormModal, AgentFormTabs } from "./AgentFormParts";

const justifyClass: Record<Justify, string> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  stretch: "justify-stretch",
  spaceBetween: "justify-between",
  spaceAround: "justify-around",
  spaceEvenly: "justify-evenly",
};
const alignClass: Record<Align, string> = {
  start: "items-start",
  center: "items-center",
  end: "items-end",
  stretch: "items-stretch",
};
const variants: Record<NonNullable<Of<"Button">["variant"]>, ButtonVariant> = {
  primary: "default",
  default: "outline",
  borderless: "ghost",
};
/** Components that take the free room in a Row rather than only the width of their content. */
const wide = new Set<Component["component"]>([
  "Card",
  "Column",
  "List",
  "Tabs",
  "TextField",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
  "Table",
  "Chart",
  "Video",
  "AudioPlayer",
]);

export function AgentForm({
  surface,
  send,
}: {
  surface: Surface;
  send: ((text: string) => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const formId = useId();
  const [held, setForm] = useState(() => openForm(surface));
  let form = held;
  if (held.surface.source !== surface.source) {
    form = moveForm(held, surface);
    setForm(form);
  }
  const { values, touched, status, once } = form;
  const disabled = !send || status === "sending" || status === "sent";
  const title = titleId(surface);

  /** Ignored once an update has started a new round. */
  function mark(next: FormState["status"]) {
    setForm((current) => (current.once === once ? { ...current, status: next } : current));
  }
  function submit(node: Of<"Button">) {
    if (!send || disabled) return;
    const dispatch = send;
    void once(() => {
      mark("sending");
      return dispatch(reply(surface, node, values));
    })
      .then((ok) => {
        if (ok) mark("sent");
      })
      .catch(() => mark("error"));
  }
  /** Why a button cannot send: the surface's checks, then dates outside their limits. */
  function reason(node: Of<"Button">) {
    const broken = blocked(surface, node, values);
    if (broken) return broken.message ?? gt`Complete the form to continue`;
    return [...surface.nodes.values()].some((n) => outOfRange(n, values))
      ? gt`A date or time is outside its limits`
      : undefined;
  }
  const failure = gt`Could not send. Try again.`;

  /** `align` is that of the surrounding Column, which buttons and text follow. */
  function draw(id: string, align?: Align): ReactNode {
    const n = surface.nodes.get(id)!;
    switch (n.component) {
      case "Card":
        return (
          <div key={id} className="flex min-w-0 flex-col rounded-xl border border-border p-3">
            {draw(n.child)}
          </div>
        );
      case "Column":
        return (
          <div
            key={id}
            data-component="Column"
            className={cn(
              "flex min-w-0 flex-col gap-3",
              n.justify && justifyClass[n.justify],
              n.align && alignClass[n.align],
            )}
          >
            {n.children.map((child) => draw(child, n.align))}
          </div>
        );
      case "Row":
        return (
          <div
            key={id}
            data-component="Row"
            className={cn(
              "flex min-w-0 flex-row flex-wrap gap-3",
              n.justify && justifyClass[n.justify],
              n.align && alignClass[n.align],
            )}
          >
            {n.children.map((child) => {
              const node = surface.nodes.get(child)!;
              const grows =
                !node.weight && (!n.justify || n.justify === "stretch") && wide.has(node.component);
              return (
                <div
                  key={child}
                  className={cn("flex min-w-0 flex-col", grows && "flex-1 basis-40")}
                  style={node.weight ? { flex: `${node.weight} 1 0%` } : undefined}
                >
                  {draw(child, n.align === "stretch" ? undefined : n.align)}
                </div>
              );
            })}
          </div>
        );
      case "List": {
        const horizontal = n.direction === "horizontal";
        return (
          <div
            key={id}
            role="list"
            className={cn(
              "flex min-w-0 gap-3",
              horizontal ? "snap-x overflow-x-auto pb-2" : "flex-col",
              n.align && alignClass[n.align],
            )}
          >
            {n.children.map((child) => (
              <div
                key={child}
                role="listitem"
                className={cn(
                  "flex min-w-0 flex-col",
                  horizontal &&
                    (wide.has(surface.nodes.get(child)!.component)
                      ? "w-60 shrink-0 snap-start"
                      : "max-w-60 shrink-0 snap-start"),
                )}
              >
                {draw(child, n.align === "stretch" ? undefined : n.align)}
              </div>
            ))}
          </div>
        );
      }
      case "Tabs":
        return <AgentFormTabs key={id} node={n} draw={draw} />;
      case "Modal": {
        const trigger = surface.nodes.get(n.trigger)!;
        return (
          <div key={id} className={cn("flex", !align && "self-start")}>
            <AgentFormModal
              label={triggerLabel(surface, n, values)}
              variant={
                trigger.component === "Button" && trigger.variant
                  ? variants[trigger.variant]
                  : "outline"
              }
              sent={status === "sent"}
            >
              {draw(n.content)}
              {status === "error" ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  {failure}
                </p>
              ) : null}
            </AgentFormModal>
          </div>
        );
      }
      case "Divider":
        return (
          <div
            key={id}
            role="separator"
            aria-orientation={n.axis ?? "horizontal"}
            className={cn(
              "shrink-0 self-stretch bg-border",
              n.axis === "vertical" ? "min-h-6 w-px" : "h-px w-full",
            )}
          />
        );
      case "Text":
        return (
          <p
            key={id}
            className={cn(
              "min-w-0 wrap-anywhere",
              id === title
                ? "text-base font-semibold"
                : n.variant === "caption"
                  ? "text-xs text-muted-foreground"
                  : "text-sm",
              align === "center" && "text-center",
              align === "end" && "text-end",
            )}
          >
            {display(n, values)}
          </p>
        );
      case "Icon":
        return <AgentFormIcon key={id} name={n.name} />;
      case "Image":
      case "Video":
      case "AudioPlayer":
        return <AgentFormMedia key={id} node={n} />;
      case "Chart":
        return <AgentFormChart key={id} chart={n} />;
      case "Button": {
        const why = send && status !== "sent" ? reason(n) : undefined;
        const noteId = why ? `${formId}${id}-why` : undefined;
        return (
          <div
            key={id}
            className={cn(
              "flex min-w-0 flex-col gap-1",
              !align && "items-start",
              align && alignClass[align],
            )}
          >
            <Button
              type="button"
              variant={variants[buttonVariant(surface, n)]}
              disabled={disabled || why !== undefined}
              aria-describedby={noteId}
              onClick={() => submit(n)}
            >
              {display(surface.nodes.get(n.child)!, values)}
            </Button>
            {why ? (
              <p id={noteId} className="text-xs text-muted-foreground">
                {why}
              </p>
            ) : null}
          </div>
        );
      }
      case "TextField":
      case "CheckBox":
      case "ChoicePicker":
      case "Slider":
      case "DateTimeInput": {
        const path = key(n.value);
        return (
          <AgentFormInput
            key={id}
            node={n}
            values={values}
            touched={touched.has(path)}
            disabled={disabled}
            onChange={(value) => setForm((current) => answerForm(current, path, value))}
          />
        );
      }
      case "Table":
        return (
          <div key={id} className="min-w-0 overflow-hidden rounded-lg border border-border">
            <Table className="text-sm">
              <TableHeader className="bg-muted/50">
                <TableRow>
                  {n.columns.map((c, i) => (
                    <TableHead className="px-3" key={i}>
                      {c}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {n.rows.map((r, i) => (
                  <TableRow key={i}>
                    {r.map((c, j) => (
                      <TableCell className="px-3 whitespace-normal" key={j}>
                        {c}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        );
    }
  }

  const note = !send
    ? gt`Read only`
    : status === "sent"
      ? gt`Submitted`
      : status === "error"
        ? failure
        : gt`Agent form · Buttons send answers to this chat`;
  return (
    <div className="my-3 flex max-w-xl flex-col gap-3 rounded-xl border border-border bg-card p-4">
      {draw("root")}
      {interactive(surface) ? (
        <span
          role="status"
          className={cn(
            "text-xs",
            status === "error" ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {note}
        </span>
      ) : null}
    </div>
  );
}
