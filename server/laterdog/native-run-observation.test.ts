import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ensureNativeRuns } from "./native-run-store.ts";
import { BY_THREAD_OBSERVATION, KEPT_RECEIPT } from "./native-run-observation.ts";

const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function runs(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  ensureNativeRuns(database);
  return database;
}

const plan = (database: DatabaseSync, sql: string): string =>
  (database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail).join(" | ");

describe("which runs are live is kept beside each run, not read out of its whole record", () => {
  it("finds a chat's live runs and its older receipts through an index, without opening any run's record", () => {
    const database = runs();
    expect(plan(database, "SELECT json FROM native_runs WHERE thread_id = 'chat' AND observation = 'live' ORDER BY started_at DESC, id DESC"))
      .toContain("USING INDEX native_runs_thread_observation (thread_id=? AND observation=?)");
    expect(plan(database, `SELECT id FROM native_runs ${BY_THREAD_OBSERVATION} WHERE thread_id = 'chat' AND ${KEPT_RECEIPT} ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET 1000`))
      .toContain("USING INDEX native_runs_thread_observation (thread_id=?)");
    expect(plan(database, "SELECT thread_id, json FROM native_runs WHERE observation = 'live' ORDER BY started_at DESC, id DESC"))
      .toContain("USING INDEX native_runs_observation (observation=?)");
  });

  it("follows a run's record as it is written and moved on, on a table made before the column existed", () => {
    const database = new DatabaseSync(":memory:");
    databases.push(database);
    database.exec("CREATE TABLE native_runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, started_at INTEGER NOT NULL, json TEXT NOT NULL)");
    database.prepare("INSERT INTO native_runs (id, thread_id, started_at, json) VALUES (?, ?, ?, ?)").run("old", "chat", 1, JSON.stringify({ observation: "live" }));
    ensureNativeRuns(database);
    ensureNativeRuns(database);
    database.prepare("INSERT INTO native_runs (id, thread_id, started_at, json) VALUES (?, ?, ?, ?)").run("new", "chat", 2, JSON.stringify({ observation: "complete" }));
    const live = () => (database.prepare("SELECT id FROM native_runs WHERE observation = 'live' ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
    expect(live()).toEqual(["old"]);
    database.prepare("UPDATE native_runs SET json = ? WHERE id = 'old'").run(JSON.stringify({ observation: "interrupted" }));
    database.prepare("UPDATE native_runs SET json = ? WHERE id = 'new'").run(JSON.stringify({ observation: "live" }));
    expect(live()).toEqual(["new"]);
    expect((database.prepare("PRAGMA table_info(native_runs)").all() as Array<{ name: string }>).map((column) => column.name)).not.toContain("observation");
  });
});
