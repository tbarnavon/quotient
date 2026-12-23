import { useId, useState, type ReactNode } from "react";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import {
  choose,
  isMoment,
  key,
  problem,
  sliderStep,
  tidy,
  type Component,
  type Of,
  type Value,
  type Values,
} from "@t3tools/shared/a2ui";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { cn } from "~/lib/utils";

type InputNode = Of<"TextField" | "CheckBox" | "ChoicePicker" | "Slider" | "DateTimeInput">;

/** The native date pickers only hint at min and max; typed values can still fall outside. */
export function outOfRange(node: Component, values: Values) {
  if (node.component !== "DateTimeInput") return undefined;
  const value = String(values[key(node.value)]);
  if (!value) return undefined;
  if (node.min !== undefined && value < node.min) return { min: node.min };
  if (node.max !== undefined && value > node.max) return { max: node.max };
  return undefined;
}

export function AgentFormInput({
  node,
  values,
  touched,
  disabled,
  onChange,
}: {
  node: InputNode;
  values: Values;
  touched: boolean;
  disabled: boolean;
  onChange: (value: Value) => void;
}) {
  const gt = useGT();
  const inputId = useId();
  const errorId = inputId + "-error";
  const value = values[key(node.value)]!;
  const range = outOfRange(node, values);
  const broken = touched ? problem(node, values) : undefined;
  const error = range
    ? range.min !== undefined
      ? gt`Choose ${{ min: range.min.replace("T", " ") }} or later`
      : gt`Choose ${{ max: range.max.replace("T", " ") }} or earlier`
    : broken && (broken.message ?? gt`Check this answer`);
  const described = {
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error ? errorId : undefined,
  };
  const note = error ? (
    <p id={errorId} className="text-xs text-destructive-foreground">
      {error}
    </p>
  ) : null;
  const field = (control: ReactNode, aside?: ReactNode) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm font-medium">
        <label htmlFor={inputId}>{node.label}</label>
        {aside}
      </div>
      {control}
      {note}
    </div>
  );

  switch (node.component) {
    case "TextField": {
      const common = {
        id: inputId,
        value: String(value),
        placeholder: node.placeholder,
        disabled,
        ...described,
      };
      return field(
        node.variant === "longText" ? (
          <Textarea {...common} maxLength={512} onChange={(e) => onChange(e.target.value)} />
        ) : (
          <Input
            {...common}
            type={node.variant === "number" ? "number" : "text"}
            inputMode={node.variant === "number" ? "decimal" : undefined}
            maxLength={512}
            onChange={(e) => onChange(e.target.value)}
          />
        ),
      );
    }
    case "Slider":
      return field(
        <input
          id={inputId}
          type="range"
          className="h-5 w-full cursor-pointer accent-primary disabled:cursor-default disabled:opacity-60"
          min={node.min ?? 0}
          max={node.max}
          step={sliderStep(node)}
          value={Number(value)}
          disabled={disabled}
          {...described}
          onChange={(e) => onChange(tidy(Number(e.target.value)))}
        />,
        <output htmlFor={inputId} className="tabular-nums text-muted-foreground">
          {String(value)}
        </output>,
      );
    case "DateTimeInput": {
      const date = node.enableDate === true;
      const time = node.enableTime === true;
      const length = (date ? 10 : 0) + (time ? 5 : 0) + (date && time ? 1 : 0);
      return field(
        <div className="flex items-center gap-1">
          <Input
            id={inputId}
            nativeInput
            type={date && time ? "datetime-local" : date ? "date" : "time"}
            className="dark:scheme-dark"
            min={node.min}
            max={node.max}
            value={String(value)}
            disabled={disabled}
            {...described}
            onChange={(e) => {
              const next = e.target.value.slice(0, length);
              onChange(isMoment(next, date, time) ? next : "");
            }}
          />
          {value !== "" && !disabled ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Clear ${{ label: node.label }}`}
              onClick={() => onChange("")}
            >
              <XIcon />
            </Button>
          ) : null}
        </div>,
      );
    }
    case "CheckBox":
      return (
        <div className="flex flex-col gap-1">
          <label
            htmlFor={inputId}
            className={cn("flex items-start gap-2.5 text-sm", !disabled && "cursor-pointer")}
          >
            <input
              id={inputId}
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={value === true}
              disabled={disabled}
              {...described}
              onChange={(e) => onChange(e.target.checked)}
            />
            {node.label}
          </label>
          {note}
        </div>
      );
    case "ChoicePicker":
      return (
        <Choices node={node} selected={value as string[]} disabled={disabled} onChange={onChange}>
          {note}
        </Choices>
      );
  }
}

function Choices({
  node,
  selected,
  disabled,
  onChange,
  children,
}: {
  node: Of<"ChoicePicker">;
  selected: string[];
  disabled: boolean;
  onChange: (value: string[]) => void;
  children: ReactNode;
}) {
  const gt = useGT();
  const name = useId();
  const [query, setQuery] = useState("");
  const multiple = node.variant === "multipleSelection";
  const chips = node.displayStyle === "chips";
  const needle = query.trim().toLocaleLowerCase();
  const options = node.options.filter((o) => o.label.toLocaleLowerCase().includes(needle));
  return (
    <fieldset className="min-w-0">
      <legend className="text-sm font-medium">{node.label}</legend>
      {multiple ? (
        <p className="text-xs text-muted-foreground">{gt`Select all that apply`}</p>
      ) : null}
      {node.filterable ? (
        <Input
          type="search"
          className="mt-1.5"
          aria-label={gt`Search options for ${{ label: node.label }}`}
          placeholder={gt`Search options`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      ) : null}
      {options.length === 0 ? (
        <p className="mt-1.5 text-sm text-muted-foreground">{gt`No matching options`}</p>
      ) : (
        <div
          className={
            chips ? "mt-1.5 flex flex-wrap gap-2" : "mt-1.5 rounded-lg border border-border"
          }
        >
          {options.map((o, index) => {
            const checked = selected.includes(o.value);
            return (
              <label
                key={o.value}
                className={cn(
                  "flex items-center text-sm",
                  chips
                    ? "relative rounded-full border px-3 py-1 has-focus-visible:ring-2 has-focus-visible:ring-ring"
                    : "gap-2.5 px-3 py-2",
                  chips && checked && "border-primary bg-primary text-primary-foreground",
                  chips && !checked && "border-border",
                  !chips && index > 0 && "border-t border-border",
                  !chips && checked && "bg-muted/50",
                  disabled ? "opacity-60" : "cursor-pointer",
                  !disabled && !(chips && checked) && "hover:bg-muted/50",
                )}
              >
                <input
                  type={multiple ? "checkbox" : "radio"}
                  name={name}
                  className={chips ? "sr-only" : "size-4 shrink-0 accent-primary"}
                  disabled={disabled}
                  checked={checked}
                  onChange={() => onChange(choose(selected, o.value, multiple))}
                />
                {o.label}
              </label>
            );
          })}
        </div>
      )}
      <div className="mt-1">{children}</div>
    </fieldset>
  );
}
