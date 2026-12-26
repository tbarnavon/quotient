import type {
  OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";

export interface QuotientChatTarget {
  readonly instanceId: ProviderInstanceId;
  /** The core's chat behind the thread's current provider session. */
  readonly chatId: string;
  /** Grows when a turn ends, which is when the figures change. */
  readonly endedTurns: number;
}

/** Null for a thread whose current session is not a Quotient chat. */
export function quotientChatTarget(
  projection:
    | {
        readonly thread: Pick<
          OrchestrationV2ThreadProjection["thread"],
          "activeProviderThreadId"
        >;
        readonly providerThreads: OrchestrationV2ThreadProjection["providerThreads"];
        readonly providerTurns: OrchestrationV2ThreadProjection["providerTurns"];
      }
    | null
    | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
): QuotientChatTarget | null {
  const active = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const chatId = active?.nativeThreadRef?.nativeId;
  if (!projection || !active || !chatId) return null;
  const provider = providers.find((entry) => entry.instanceId === active.providerInstanceId);
  if (!provider?.driver.startsWith("quotient")) return null;
  return {
    instanceId: active.providerInstanceId,
    chatId,
    endedTurns: projection.providerTurns.filter(
      (turn) => turn.providerThreadId === active.id && turn.completedAt !== null,
    ).length,
  };
}

export function formatChatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

export function formatQuotaPercent(percent: number): string {
  if (percent < 1) return "<1%";
  return `${Math.round(percent)}%`;
}
