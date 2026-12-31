import { useGT, useMessages } from "gt-react";

import { accessConfig } from "../auth/ConnectAgentSurface";
import type { LinkAccessFailure } from "./linkAccess.logic";

/** Which links work at another level than the one picked, and why. */
export function LinkAccessFailures({
  failures,
}: {
  readonly failures: ReadonlyArray<LinkAccessFailure>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <span className="block space-y-1 text-xs text-destructive">
      <span className="block">
        {gt`The link works, but the access you picked was not set everywhere.`}
      </span>
      {failures.map(({ from, to, level, reason }) => {
        const error =
          reason ??
          gt`Could not check whether that link was already there, so its access was left as it is.`;
        return (
          <span key={from.environmentId} className="block">
            {level === null
              ? gt`Not set: the access of agents on ${{ source: from.label }} to ${{ target: to.label }}. ${{ error }}`
              : gt`Not set: agents on ${{ source: from.label }} still have this access on ${{ target: to.label }}: ${{ level: m(accessConfig[level].label) }}. ${{ error }}`}
          </span>
        );
      })}
    </span>
  );
}
