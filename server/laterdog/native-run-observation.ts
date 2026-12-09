import type { DatabaseSync } from "node:sqlite";

export const LIVE_RUN = "observation = 'live'";
export const KEPT_RECEIPT = "observation != 'live'";
export const BY_THREAD_OBSERVATION = "INDEXED BY native_runs_thread_observation";

export function ensureObservationColumn(database: DatabaseSync): void {
  const columns = database.prepare("PRAGMA table_xinfo(native_runs)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "observation")) {
    database.exec("ALTER TABLE native_runs ADD COLUMN observation TEXT GENERATED ALWAYS AS (json_extract(json, '$.observation')) VIRTUAL");
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS native_runs_thread_observation ON native_runs(thread_id, observation, started_at, id);
    CREATE INDEX IF NOT EXISTS native_runs_observation ON native_runs(observation, started_at, id);
  `);
}
