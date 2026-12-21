import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";

/** One line of a cheat sheet list that opens in place to show its details. */
export function ExpandRow({
  title,
  subtitle,
  meta,
  badges,
  trailing,
  defaultOpen = false,
  muted = false,
  children,
}: {
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly meta?: ReactNode;
  readonly badges?: ReactNode;
  /** Controls beside the row that must not toggle it. */
  readonly trailing?: ReactNode;
  readonly defaultOpen?: boolean;
  readonly muted?: boolean;
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const expandable = children !== undefined && children !== null && children !== false;
  return (
    <li className={cn("flex flex-col", open && "bg-muted/20")}>
      <div className="flex items-center gap-2 pe-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-3 py-2.5 ps-3 text-left disabled:cursor-default"
          aria-expanded={expandable ? open : undefined}
          disabled={!expandable}
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
              !expandable && "invisible",
            )}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className={cn("font-medium text-sm", muted && "text-muted-foreground")}>
                {title}
              </span>
              {subtitle ? (
                <span className="truncate font-mono text-muted-foreground text-xs">{subtitle}</span>
              ) : null}
            </span>
            {meta ? <span className="text-muted-foreground text-xs">{meta}</span> : null}
          </span>
          {badges ? (
            <span className="flex shrink-0 flex-wrap justify-end gap-1">{badges}</span>
          ) : null}
        </button>
        {trailing}
      </div>
      {open && expandable ? (
        <div className="flex flex-col gap-5 px-4 pt-1 pb-5 sm:ps-10">{children}</div>
      ) : null}
    </li>
  );
}

/** A titled block inside an opened row. */
export function DetailBlock({
  title,
  hint,
  action,
  children,
}: {
  readonly title: ReactNode;
  readonly hint?: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium text-sm">{title}</h3>
        <span className="flex-1" />
        {action}
      </div>
      {hint ? <p className="-mt-1 text-muted-foreground text-xs">{hint}</p> : null}
      {children}
    </section>
  );
}

/** A tab's heading with a one-line explanation of what the list is for. */
export function TabIntro({
  title,
  children,
}: {
  readonly title: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <h2 className="font-medium text-sm">{title}</h2>
      <p className="text-muted-foreground text-xs">{children}</p>
    </div>
  );
}
