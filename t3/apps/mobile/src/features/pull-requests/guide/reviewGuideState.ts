import { reviewGuideState } from "@t3tools/client-runtime/review-guide-tour";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";

export function guideNoticeState(
  state: {
    readonly data: PullRequestReviewGuideResult | null;
    readonly error: string | null;
  },
  resolve: MessageResolver = mSource,
) {
  const { guide, stale } = reviewGuideState(state.data);
  if (state.error) {
    return {
      kind: "unavailable" as const,
      title: resolve(msg("Could not refresh guide")),
      description: state.error,
    };
  }
  if (!state.data) {
    return {
      kind: "loading" as const,
      title: resolve(msg("Review guide")),
      description: resolve(msg("Checking for a saved guide…")),
    };
  }
  if (stale) {
    return {
      kind: "stale" as const,
      title: resolve(msg("New changes since this guide")),
      description: resolve(
        msg("This guide is for an earlier version. Quotient does not write review guides."),
      ),
    };
  }
  return {
    kind: guide ? ("ready" as const) : ("empty" as const),
    title: resolve(msg("Review guide")),
    description: resolve(msg("Quotient does not write review guides.")),
  };
}
