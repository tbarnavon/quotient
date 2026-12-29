import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(peer_environment_links)
  `;

  // The paired computer a link also reaches its peer through, by its lasting device address.
  if (!columns.some((column) => column.name === "device_address")) {
    yield* sql`ALTER TABLE peer_environment_links ADD COLUMN device_address TEXT`;
  }
  // Made because the two computers are paired, not by the user.
  if (!columns.some((column) => column.name === "automatic")) {
    yield* sql`
      ALTER TABLE peer_environment_links ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0
    `;
  }
  // When the user last removed a link, so that none comes back by itself.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_environment_link_removals (
      environment_id TEXT PRIMARY KEY NOT NULL,
      removed_at INTEGER NOT NULL
    )
  `;
});
