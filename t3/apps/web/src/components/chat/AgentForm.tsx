import { useState, type ReactNode } from "react";
import { useGT } from "gt-react";
import {
  choose,
  display,
  key,
  reply,
  submission,
  type Surface,
  type Component,
} from "@t3tools/shared/a2ui";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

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
                  : "flex flex-col gap-3"
            }
          >
            {n.component === "Card" ? draw(n.child) : n.children.map(draw)}
          </div>
        );
      case "Text":
        return <span key={id}>{display(n, values)}</span>;
      case "Button": {
        const label = display(surface.nodes.get(n.child)!, values);
        return (
          <Button key={id} type="button" disabled={disabled} onClick={() => submit(n)}>
            {label}
          </Button>
        );
      }
      case "TextField": {
        const k = key(n.value);
        return (
          <label key={id}>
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
            <legend>{n.label}</legend>
            {n.options.map((o) => {
              const checked = selected.includes(o.value);
              const toggle = () => set({ ...values, [k]: choose(selected, o.value, multi) });
              return (
                <label className="block" key={o.value}>
                  <input
                    type={multi ? "checkbox" : "radio"}
                    disabled={disabled}
                    checked={checked}
                    onChange={toggle}
                  />{" "}
                  {o.label}
                </label>
              );
            })}
          </fieldset>
        );
      }
      case "Table":
        return (
          <div key={id} className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  {n.columns.map((c, i) => (
                    <th className="p-2" key={i}>
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {n.rows.map((r, i) => (
                  <tr key={i}>
                    {r.map((c, j) => (
                      <td className="p-2" key={j}>
                        {c}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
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
    <div className="my-3 flex flex-col gap-2 rounded-xl border border-border p-3">
      <span role="status">{note}</span>
      {draw("root")}
    </div>
  );
}
