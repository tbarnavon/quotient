export const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  // The recap and status lines sit in the footer, and can arrive or grow after the feed has opened.
  on: { dataChange: true, footerLayout: true, itemLayout: true, layout: true },
} as const;

// Re-arm end following only at the end itself: a release short of it, such as pulling to
// load earlier activity, must not snap back to the end.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;
