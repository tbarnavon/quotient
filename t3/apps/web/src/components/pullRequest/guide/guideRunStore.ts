import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { PullRequestDetailTab } from "~/rightPanelStore";

import { pullRequestReviewKey } from "../pullRequestReviewStore";

export interface GuideProgress {
  readonly position: number;
  readonly seen: ReadonlySet<number>;
}

const NO_PROGRESS: GuideProgress = { position: 0, seen: new Set() };

interface GuideRunStoreState {
  /** The tab the pull requests page shows, keyed by pull request (run key). */
  readonly pageDetailTabs: Readonly<Record<string, PullRequestDetailTab>>;
  readonly progress: Readonly<Record<string, GuideProgress>>;
  readonly setProgress: (key: string, change: (current: GuideProgress) => GuideProgress) => void;
  readonly showPageDetailTab: (key: string, tab: PullRequestDetailTab) => void;
}

export function guideRunKey(environmentId: EnvironmentId, reference: PullRequestRef): string {
  return `${environmentId}:${pullRequestReviewKey(reference)}`;
}

export const useGuideRunStore = create<GuideRunStoreState>()((set) => ({
  pageDetailTabs: {},
  progress: {},
  setProgress: (key, change) =>
    set((state) => ({
      progress: { ...state.progress, [key]: change(state.progress[key] ?? NO_PROGRESS) },
    })),
  showPageDetailTab: (key, tab) =>
    set((state) =>
      state.pageDetailTabs[key] === tab
        ? state
        : { pageDetailTabs: { ...state.pageDetailTabs, [key]: tab } },
    ),
}));

export function guideProgressKey(runKey: string, headSha: string): string {
  return `${runKey}:${headSha}`;
}

export function useGuideProgress(key: string): GuideProgress {
  return useGuideRunStore((state) => state.progress[key] ?? NO_PROGRESS);
}
