import type { QuotientProjectUsage, QuotientWorkspaceUsage } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

/**
 * Assigns the core's workspace folders to projects, from what is stored: a project's own folder,
 * or a worktree that one of its threads, archived and deleted ones included, ran in. A folder
 * that matches neither, or worktrees of two projects, keeps its own row.
 */
export const resolveQuotientProjects = Effect.fn("usage.resolveQuotientProjects")(function* (
  usage: QuotientWorkspaceUsage,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  // The core records real paths. A folder that is gone keeps its stored spelling.
  const canonical = (path: string) =>
    fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));

  const roots = new Map<string, ProjectStore.ProjectRow>();
  const byId = new Map<string, string>();
  for (const project of yield* projectStore.list({ includeDeleted: true })) {
    const root = yield* canonical(project.workspaceRoot);
    byId.set(project.projectId, root);
    // A project added again at the same folder wins over its deleted namesake.
    if (!roots.has(root) || project.deletedAt === null) roots.set(root, project);
  }

  const threads = yield* sql<{ readonly projectId: string; readonly worktreePath: string }>`
    SELECT DISTINCT project_id AS "projectId",
      json_extract(payload_json, '$.worktreePath') AS "worktreePath"
    FROM orchestration_v2_projection_threads
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
  `;
  const worktrees = new Map<string, Set<string>>();
  for (const thread of threads) {
    const root = byId.get(thread.projectId);
    if (root === undefined) continue;
    const path = yield* canonical(thread.worktreePath);
    worktrees.set(path, (worktrees.get(path) ?? new Set()).add(root));
  }

  const assign = (workspace: string, repository: string | null) => {
    const owners = worktrees.get(workspace);
    const path = roots.has(workspace)
      ? workspace
      : owners?.size === 1
        ? [...owners][0]!
        : (repository ?? workspace);
    return { path, title: roots.get(path)?.title ?? null };
  };
  return {
    source: usage.source,
    rows: usage.rows.map(({ workspace, repository, ...tokens }) => ({
      ...tokens,
      ...(workspace === null ? { path: null, title: null } : assign(workspace, repository)),
    })),
  } satisfies QuotientProjectUsage;
});
