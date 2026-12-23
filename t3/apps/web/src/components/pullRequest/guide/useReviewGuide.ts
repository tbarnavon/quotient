import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

/** A stored review guide. Quotient cannot write new ones, so this only reads. */
export function useReviewGuide({
  environmentId,
  reference,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
}) {
  const query = useEnvironmentQuery(
    pullRequestEnvironment.reviewGuide({ environmentId, input: reference }),
  );
  return { query, data: query.data };
}
