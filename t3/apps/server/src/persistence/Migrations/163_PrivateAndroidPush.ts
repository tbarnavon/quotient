import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE quotient_push_devices (
      session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      token TEXT UNIQUE,
      enabled_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE quotient_push_cursor (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sequence INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE quotient_push_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      request_id TEXT,
      due_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX idx_quotient_push_jobs_due ON quotient_push_jobs(due_at)`;
  yield* sql`
    CREATE TABLE quotient_push_deliveries (
      job_id TEXT NOT NULL REFERENCES quotient_push_jobs(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES quotient_push_devices(session_id) ON DELETE CASCADE,
      retry_at INTEGER,
      PRIMARY KEY (job_id, session_id)
    )
  `;
});
