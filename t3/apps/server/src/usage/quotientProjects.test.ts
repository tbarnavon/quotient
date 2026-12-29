import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { resolveQuotientProjects } from "./quotientProjects.ts";

const layer = ProjectStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("assigns folders and stored worktrees to projects, and leaves the rest alone", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = (id: string, title: string, root: string, deletedAt: string | null = null) =>
      sql`INSERT INTO projection_projects
        (project_id, title, has_custom_title, workspace_root, scripts_json, tracked_folders_json, auto_pull, created_at, updated_at, deleted_at)
        VALUES (${id}, ${title}, 1, ${root}, '[]', '[]', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${deletedAt})`;
    const thread = (id: string, projectId: string, worktreePath: string | null) =>
      sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES (${id}, ${projectId}, 'Thread', 'quotient', 'full-access', 'default', '2026-01-01', '2026-01-01', '2026-02-01',
          ${JSON.stringify({ worktreePath })})`;
    yield* project(ProjectId.make("app"), "The app", "/repos/app");
    yield* project(ProjectId.make("old"), "Removed name", "/repos/app", "2026-02-01T00:00:00.000Z");
    yield* project(ProjectId.make("lib"), "Library", "/repos/lib");
    yield* thread("one", "app", "/worktrees/app-one");
    yield* thread("two", "app", "/worktrees/shared");
    yield* thread("three", "lib", "/worktrees/shared");
    yield* thread("local", "app", null);

    const tokens = { provider: "claude", input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
    const resolved = yield* resolveQuotientProjects({
      source: "db",
      rows: [
        { workspace: "/repos/app", repository: null, ...tokens },
        { workspace: "/worktrees/app-one", repository: null, ...tokens },
        { workspace: "/worktrees/shared", repository: null, ...tokens },
        { workspace: "/worktrees/unknown-to-t3", repository: "/repos/lib", ...tokens },
        { workspace: "/elsewhere/app", repository: null, ...tokens },
        { workspace: null, repository: null, ...tokens },
      ],
    });
    expect(resolved.source).toBe("db");
    expect(resolved.rows.map(({ path, title }) => [path, title])).toEqual([
      ["/repos/app", "The app"],
      ["/repos/app", "The app"],
      ["/worktrees/shared", null],
      ["/repos/lib", "Library"],
      ["/elsewhere/app", null],
      [null, null],
    ]);
    expect(resolved.rows[0]).toEqual({ ...tokens, path: "/repos/app", title: "The app" });
  }).pipe(Effect.provide(layer)),
);
