import type { EnvironmentId } from "@t3tools/contracts";
import {
  formatChatTokens,
  formatQuotaPercent,
  type QuotientChatTarget,
} from "@t3tools/client-runtime/state/quotient-chat-usage";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

export interface ThreadDetailsChatUsageProps {
  readonly environmentId: EnvironmentId;
  readonly target: QuotientChatTarget | null;
  /** Present when the thread can start a fresh session now. */
  readonly onFreshSession?: (() => void) | undefined;
}

/** What this Quotient chat has used. Nothing for other chats and older servers. */
export function ThreadDetailsChatUsage({
  environmentId,
  target,
  onFreshSession,
}: ThreadDetailsChatUsageProps) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.quotientChatUsage({
          environmentId,
          input: { instanceId: target.instanceId, chatId: target.chatId },
        }),
  );
  const endedTurns = target?.endedTurns;
  const seenTurns = useRef(endedTurns);
  const { refresh } = query;
  useEffect(() => {
    if (seenTurns.current === endedTurns) return;
    seenTurns.current = endedTurns;
    refresh();
  }, [endedTurns, refresh]);
  const usage = target === null ? null : query.data;
  if (!usage || usage.totals.total === 0) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-chat-usage-heading"
      title={gt`Chat usage`}
      showHeading={false}
    >
      <div className="flex flex-col gap-1 px-2.5 py-1 text-xs">
        <div className="flex justify-between gap-2">
          <span className="text-muted-foreground">{gt`This chat`}</span>
          <span className="font-medium tabular-nums">
            {gt`${{ tokens: formatChatTokens(usage.totals.total) }} tokens`}
          </span>
        </div>
        {usage.byModel.map((row) => (
          <div
            key={JSON.stringify([row.provider, row.account, row.model])}
            className="flex justify-between gap-2 text-muted-foreground"
          >
            <span className="min-w-0 truncate">
              {row.model} ·{" "}
              {row.account === "default" ? row.provider : `${row.provider}/${row.account}`}
            </span>
            <span className="shrink-0 tabular-nums">{formatChatTokens(row.total)}</span>
          </div>
        ))}
        {usage.quota.map((share) => (
          <div
            key={JSON.stringify([share.subscription, share.window])}
            className="flex justify-between gap-2 text-muted-foreground"
          >
            <span className="min-w-0 truncate">
              {share.subscription} · {share.window}
            </span>
            <span className="shrink-0 tabular-nums">
              {gt`about ${{ percent: formatQuotaPercent(share.percent) }} (estimate)`}
            </span>
          </div>
        ))}
        {usage.expensive ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-warning-foreground">
              {gt`This chat is getting expensive. A fresh one costs less.`}
            </span>
            {onFreshSession ? (
              <Button size="micro" variant="outline" onClick={onFreshSession}>
                {gt`Start fresh`}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
