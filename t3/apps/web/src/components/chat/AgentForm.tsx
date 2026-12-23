import { useState, type ReactNode } from "react";
import { useGT } from "gt-react";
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
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { cn } from "~/lib/utils";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";

export function AgentForm({
  surface,
  send,
}: {
  surface: Surface;
  send: ((text: string) => Promise<void>) | undefined;
}) {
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
          <div
            key={id}
            className={
              n.component === "Card"
                ? "rounded-xl border border-border p-3"
                : n.component === "Row"
                  ? "flex flex-row flex-wrap gap-3"
                  : "flex flex-col gap-4"
            }
          >
            {n.component === "Card" ? draw(n.child) : n.children.map(draw)}
          </div>
        );
      case "Text":
        return (
          <p key={id} className={id === title ? "text-base font-semibold" : "text-sm"}>
            {display(n, values)}
          </p>
        );
      case "Button": {
        const label = display(surface.nodes.get(n.child)!, values);
        return (
          <Button key={id} type="button" className="self-start" disabled={disabled} onClick={() => submit(n)}>
            {label}
          </Button>
        );
      }
      case "TextField": {
        const k = key(n.value);
        return (
          <label key={id} className="flex flex-col gap-1.5 text-sm font-medium">
            {n.label}
            <Input
              maxLength={512}
              value={String(values[k])}
              disabled={disabled}
              onChange={(e) => set({ ...values, [k]: e.target.value })}
            />
          </label>
        );
      }
      case "ChoicePicker": {
        const k = key(n.value),
          selected = values[k] as string[],
          multi = n.variant === "multipleSelection";
        return (
          <fieldset key={id}>
            <legend className="text-sm font-medium">{n.label}</legend>
            {multi ? (
              <p className="text-xs text-muted-foreground">{gt`Select all that apply`}</p>
            ) : null}
            <div className="mt-1.5 overflow-hidden rounded-lg border border-border">
              {n.options.map((o, index) => {
                const checked = selected.includes(o.value);
                const toggle = () => set({ ...values, [k]: choose(selected, o.value, multi) });
                return (
                  <label
                    className={cn(
                      "flex items-center gap-2.5 px-3 py-2 text-sm",
                      index > 0 && "border-t border-border",
                      disabled ? "opacity-60" : "cursor-pointer hover:bg-muted/50",
                      checked && "bg-muted/50",
                    )}
                    key={o.value}
                  >
                    <input
                      type={multi ? "checkbox" : "radio"}
                      className="size-4 shrink-0 accent-primary"
                      disabled={disabled}
                      checked={checked}
                      onChange={toggle}
                    />
                    {o.label}
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      }
      case "Table":
        return (
          <div key={id} className="overflow-hidden rounded-lg border border-border">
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
        ? gt`Could not send. Try again.`
        : gt`Agent form · Buttons send answers to this chat`;
  return (
    <div className="my-3 flex max-w-xl flex-col gap-3 rounded-xl border border-border bg-card p-4">
      {draw("root")}
      <span
        role="status"
        className={cn("text-xs", status === "error" ? "text-destructive" : "text-muted-foreground")}
      >
        {note}
      </span>
    </div>
  );
}
