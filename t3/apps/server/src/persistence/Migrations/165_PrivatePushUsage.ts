import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE quotient_push_jobs ADD COLUMN usage_provider TEXT`;
  yield* sql`ALTER TABLE quotient_push_jobs ADD COLUMN usage_limit TEXT`;
  yield* sql`ALTER TABLE quotient_push_jobs ADD COLUMN usage_percent INTEGER`;
  yield* sql`
    CREATE TABLE quotient_push_usage (
      window_id TEXT PRIMARY KEY,
      level INTEGER NOT NULL
    )
  `;
});
