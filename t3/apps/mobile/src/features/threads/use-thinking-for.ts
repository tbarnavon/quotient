import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { deriveQuietThinkingMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";

import { useVisibleSecondClock } from "./use-visible-second-clock";

/** "Thinking for 2m" once nothing has arrived for a while. Ticks on this device only. */
export function useThinkingFor(
  since: string | null,
  environmentId: EnvironmentId | null,
): string | null {
  const gt = useGT();
  const messages = useMessages();
  const now = useVisibleSecondClock(since !== null);
  const quietMs = deriveQuietThinkingMs(
    since,
    environmentId === null ? now : toServerClock(environmentId, now),
  );
  return quietMs === null
    ? null
    : gt`Thinking for ${{ duration: formatDuration(Math.floor(quietMs / 1000) * 1000, messages) }}`;
}
