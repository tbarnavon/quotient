import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { composerPullRequests } from "../../../state/pull-requests";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { pullRequestTarget, type PullRequestParams } from "../usePullRequestDiff";

export function useReviewGuidesEnabled(params: PullRequestParams) {
  const settings = useAtomValue(
    serverEnvironment.settingsValueAtom(pullRequestTarget(params).environmentId),
  );
  return settings?.reviewGuidesEnabled === true;
}

/** Reads the stored guide. Quotient cannot write one. */
export function useReviewGuide(params: PullRequestParams, visible = true) {
  const target = pullRequestTarget(params);
  const enabled = useReviewGuidesEnabled(params);
  const guideAtom = enabled ? composerPullRequests.reviewGuide(target) : null;
  const query = useEnvironmentQuery(guideAtom);
  const refresh = query.refresh;
  useFocusEffect(() => {
    if (guideAtom && visible) refresh();
  });
  return { ...query, enabled };
}
