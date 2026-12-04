import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { homeComposioUserId, installHome } from "./homes";

const OWNER = "7eaec07f-4e74-4682-81c2-d3bf10549606";
const FIRST = "a".repeat(64);
const SECOND = "b".repeat(64);

function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_installations.sql", import.meta.url), "utf8"));
  const d1 = {
    prepare(sql: string) {
      return {
        bind(...values: Array<string | number>) {
          return { run: async () => sqlite.prepare(sql).run(...values) };
        },
      };
    },
  };
  return { sqlite, d1: d1 as unknown as D1Database };
}

function rows(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT id, token_hash, composio_user_id, created_at, disabled_at FROM installations").all();
}

describe("home installations", () => {
  it("gives a Cloud home one installation named by its account", async () => {
    const { sqlite, d1 } = database();
    await expect(installHome(d1, OWNER, FIRST, 10)).resolves.toEqual({ installationId: `home_${OWNER}` });
    expect(rows(sqlite)).toEqual([
      { id: `home_${OWNER}`, token_hash: FIRST, composio_user_id: "laterdog_home_7eaec07f_4e74_4682_81c2_d3bf10549606", created_at: 10, disabled_at: null },
    ]);
  });

  it("keeps the same Composio user when the home's token changes", async () => {
    const { sqlite, d1 } = database();
    await installHome(d1, OWNER, FIRST, 10);
    await installHome(d1, OWNER, SECOND, 20);
    expect(rows(sqlite)).toEqual([
      { id: `home_${OWNER}`, token_hash: SECOND, composio_user_id: homeComposioUserId(OWNER), created_at: 10, disabled_at: null },
    ]);
  });

  it("leaves a disabled home disabled", async () => {
    const { sqlite, d1 } = database();
    await installHome(d1, OWNER, FIRST, 10);
    sqlite.prepare("UPDATE installations SET disabled_at = 15").run();
    await installHome(d1, OWNER, SECOND, 20);
    expect(rows(sqlite)[0]).toMatchObject({ token_hash: SECOND, disabled_at: 15 });
  });

  it("refuses an account id or token hash that is not well formed", async () => {
    const { d1 } = database();
    await expect(installHome(d1, "../x", FIRST)).rejects.toThrow("invalid account id");
    await expect(installHome(d1, OWNER, "nothex")).rejects.toThrow("invalid token hash");
  });
});
