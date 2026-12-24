import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadLastSeenAt, type ThreadRecap } from "@t3tools/client-runtime/state/thread-recap";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { readThreadShell } from "../../state/entities";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";

export interface ThreadOpening {
  readonly threadKey: string;
  readonly openedAt: number;
  readonly lastSeenAt: number | null;
}

/**
 * When the user last saw this thread, held from before this opening is recorded as a visit.
 * `loaded` is whether its shell is known; until then there is nothing to hold.
 */
export function useThreadOpening(ref: ScopedThreadRef, loaded: boolean): ThreadOpening | null {
  const threadKey = scopedThreadKey(ref);
  const [opening, setOpening] = useState<ThreadOpening | null>(null);
  const current = opening?.threadKey === threadKey ? opening : null;
  if (current === null && loaded) {
    setOpening({
      threadKey,
      openedAt: Date.now(),
      lastSeenAt: threadLastSeenAt(readThreadShell(ref)),
    });
  }
  return current;
}

/** What the user asked, how far it got and how it ended, for a chat reopened after hours. */
export function ThreadRecapCard({
  recap,
  onDismiss,
}: {
  readonly recap: ThreadRecap;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { tasks, outcome, endedAt } = recap;
  const ending = {
    needsYou: gt`Waiting for your answer`,
    working: gt`Still working`,
    completed: gt`Finished`,
    failed: gt`Stopped on an error`,
    stopped: gt`Stopped before the end`,
  }[outcome];
  return (
    <section
      aria-label={gt`Where you left off`}
      className="my-3 flex items-start gap-2 rounded-xl border border-border/60 bg-card/40 p-3 text-sm shadow-xs/5"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h2 className="text-xs font-medium text-muted-foreground">
          <T>Where you left off</T>
        </h2>
        <p className="line-clamp-2 wrap-anywhere">{gt`You asked: ${{ request: recap.request }}`}</p>
        {tasks === null ? null : (
          <p className="line-clamp-2 wrap-anywhere">
            {tasks.next === null
              ? gt`Tasks: all ${{ total: tasks.total }} done`
              : gt`Tasks: ${{ done: tasks.done }} of ${{ total: tasks.total }} done. Next: ${{ step: tasks.next }}`}
          </p>
        )}
        <p>
          {ending}
          {endedAt === null ? null : (
            <span className="text-muted-foreground">
              {" · "}
              <RelativeTime timestamp={endedAt} />
            </span>
          )}
        </p>
      </div>
      <Button variant="ghost-muted" size="micro" aria-label={gt`Dismiss`} onClick={onDismiss}>
        <XIcon aria-hidden className="size-3" />
      </Button>
    </section>
  );
}
