import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import { TimelineRowCtx, type TimelineWorkEntry } from "./timelineRowContext";

const assets = vi.hoisted(() => ({ refused: false, requests: [] as unknown[] }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: ((_environmentId: unknown, resource: unknown) => {
    if (resource === null) return { _tag: "Loading" };
    assets.requests.push(resource);
    return assets.refused
      ? { _tag: "Failure" }
      : { _tag: "Success", url: "https://host/api/assets/shot.png" };
  }) as never,
  useShownImageAssetUrlState: ((_environmentId: unknown, _resource: unknown, live: unknown) =>
    live) as never,
  useAssetUrlRefresh: (() => () => {}) as never,
  useAssetUrls: (() => []) as never,
}));
vi.mock(import("~/i18n/I18nProvider"), async (original) => ({
  ...(await original()),
  useFormattingLocale: () => "en-US",
}));
// The real hook has no server snapshot.
vi.mock(import("~/lib/diffRendering"), async (original) => ({
  ...(await original()),
  useDiffThemeName: () => "pierre-dark",
}));
const detail = vi.hoisted(() => ({ item: undefined as unknown }));
vi.mock(import("~/state/queries"), async (original) => ({
  ...(await original()),
  useTurnItemDetail: (() => ({
    data: detail.item === undefined ? null : { item: detail.item },
    error: null,
    isPending: false,
  })) as never,
}));

beforeEach(() => {
  assets.refused = false;
  assets.requests.length = 0;
  detail.item = undefined;
});

const PATH = "/repo/work/back.png";
const NOW = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");

function storedItem(fields: Record<string, unknown>) {
  return {
    id: "read",
    threadId: "thread-1",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: NOW,
    type: "dynamic_tool",
    ...fields,
  };
}

/** A worker's Read, or one stored by an older chat: the tool is named by its title. */
const workerRead = (path = PATH, fields: Record<string, unknown> = {}) =>
  storedItem({
    title: `Read ${path}`,
    toolName: `Read ${path}`,
    input: { file_path: path },
    output: null,
    ...fields,
  });
/** The orchestrator's own Read, as the ACP adapter stores it. */
const orchestratorRead = storedItem({
  title: `Read ${PATH}`,
  toolName: "Read",
  viewedImagePath: PATH,
  input: { file_path: PATH },
});

function render(item: ReturnType<typeof storedItem>, { open }: { open: boolean }) {
  const [entry] = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: "thread-1",
        sourceItemId: "read",
        item,
      } as never,
    ],
    optimisticMessages: [],
  });
  if (entry?.kind !== "work") throw new Error("Not a work entry");
  const workEntry: TimelineWorkEntry = entry.entry;
  const environmentId = EnvironmentId.make("environment-local");
  return renderToStaticMarkup(
    <TimelineRowCtx
      value={
        {
          threadRef: { environmentId, threadId: ThreadId.make("thread-1") },
          activeThreadEnvironmentId: environmentId,
          workspaceRoot: "/repo",
          timestampFormat: "locale",
          pendingApprovals: new Map(),
          retryableWorkspacePreparationRunIds: new Set(),
          findActive: false,
          onImageExpand: () => {},
          workGroupViewState: { expandedEntries: new Set(open ? [workEntry.id] : []) },
        } as never
      }
    >
      <SimpleWorkEntryRow workEntry={workEntry} workspaceRoot="/repo" />
    </TimelineRowCtx>,
  );
}

const picture = 'src="https://host/api/assets/shot.png"';

describe("the icon of a Read", () => {
  it.each([
    ["a worker's image", workerRead(), "image"],
    ["a running image", workerRead(PATH, { status: "running" }), "image"],
    ["a failed image", workerRead(PATH, { status: "failed" }), "image"],
    [
      "an image of a worker without its own card",
      workerRead(PATH, { toolName: `Worker: Read ${PATH}` }),
      "image",
    ],
    ["the orchestrator's image", orchestratorRead, "image"],
    ["a worker's other file", workerRead("/repo/notes.md"), "eye"],
    ["the orchestrator's other file", workerRead("/repo/notes.md", { toolName: "Read" }), "eye"],
    ["another tool", workerRead(PATH, { toolName: "Delete /repo/work/back.png" }), "wrench"],
    [
      "a tool that reads no file",
      workerRead(PATH, { toolName: "Read stored output", input: {} }),
      "wrench",
    ],
  ])("fits %s", (_, item, icon) => {
    expect(render(item, { open: false })).toContain(`lucide-${icon}`);
  });
});

describe("an opened image Read", () => {
  it.each([
    ["a worker", workerRead()],
    ["a worker without its own card", workerRead(PATH, { toolName: `Worker: Read ${PATH}` })],
    ["the orchestrator", orchestratorRead],
  ])("shows the picture read by %s, only while open", (_, item) => {
    const collapsed = render(item, { open: false });
    expect(assets.requests).toEqual([]);
    expect(collapsed).not.toContain("<img");

    const opened = render(item, { open: true });
    expect(assets.requests).toEqual([expect.objectContaining({ _tag: "media-file", path: PATH })]);
    expect(opened).toContain(picture);
    expect(opened).toContain('alt="back.png"');
  });

  it.each([
    ["another file", workerRead("/repo/notes.md")],
    ["a failed Read", workerRead(PATH, { status: "failed" })],
    ["a running Read", workerRead(PATH, { status: "running" })],
    ["another tool", workerRead(PATH, { toolName: "Delete /repo/work/back.png" })],
  ])("asks for no asset for %s", (_, item) => {
    expect(render(item, { open: true })).not.toContain("<img");
    expect(assets.requests).toEqual([]);
  });

  it.each([
    ["a worker", workerRead()],
    ["the orchestrator", orchestratorRead],
  ])("keeps the path of %s when the asset is refused", (_, item) => {
    assets.refused = true;
    const opened = render(item, { open: true });
    expect(opened).toContain("Image unavailable");
    expect(opened).toContain(PATH);
    expect(opened).not.toContain("<img");
  });

  it("leaves the picture to a stored result that holds it", () => {
    const output = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }];
    detail.item = workerRead(PATH, { output });
    render(workerRead(PATH, { outputOmitted: true }), { open: true });
    expect(assets.requests).toEqual([expect.objectContaining({ _tag: "tool-output-image" })]);
  });
});

describe("a worker's diff", () => {
  const patch =
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
  const diffRow = (decision: string, fields: Record<string, unknown> = {}) =>
    storedItem({
      title: "Changes",
      toolName: "changes",
      input: {},
      workChanges: {
        id: "changes-1",
        decision,
        files: [{ path: "src/a.ts", kind: "modified", additions: 1, deletions: 1 }],
        filesTotal: 1,
        patch,
        ...fields,
      },
    });

  it.each([
    ["proposed", "Proposed changes · 1 file"],
    ["accepted", "Accepted changes · 1 file"],
    ["denied", "Denied changes"],
    ["conflict", "Changes conflict · 1 file"],
  ])("names a %s diff and shows its files once opened", (decision, label) => {
    const item = diffRow(decision, {
      unfinished: true,
      truncated: true,
      reason: "Tests fail",
      ...(decision === "conflict" ? { conflicts: ["src/clash.ts"] } : {}),
    });
    const closed = render(item, { open: false });
    expect(closed).toContain(label);
    expect(closed).not.toContain("data-work-changes");
    const opened = render(item, { open: true });
    expect(opened).toContain(`data-work-changes="${decision}"`);
    for (const text of [
      "src/a.ts",
      "Tests fail",
      "The worker did not finish.",
      "The diff is cut off.",
    ]) {
      expect(opened).toContain(text);
    }
    expect(opened.includes("src/clash.ts")).toBe(decision === "conflict");
    expect(opened).not.toContain("<a ");
    expect(opened).not.toContain("<img");
  });

  it("keeps hostile paths and text as text, and asks for no asset", () => {
    const path = "../../etc/<img src=x>.png";
    const opened = render(
      diffRow("proposed", {
        files: [{ path, kind: "added", additions: 1, deletions: 0 }],
        patch: undefined,
        reason: "[link](https://example.com)",
      }),
      { open: true },
    );
    expect(opened).toContain("&lt;img");
    expect(opened).not.toContain("<img");
    expect(opened).not.toContain("<a ");
    expect(assets.requests).toEqual([]);
  });
});
