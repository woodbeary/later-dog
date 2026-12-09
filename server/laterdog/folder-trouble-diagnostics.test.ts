import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { noteFolderTrouble } from "./folder-trouble-diagnostics.ts";

const FOLDER = "/data/.laterdog/workspaces/77440634-d651-4c72-baec-1b01f9136d32";
const owner = (folder: string) => folder.split("/").at(-1) ?? null;
let dir = "";
afterEach(() => { bindDiagnostics(null); if (dir) rmSync(dir, { recursive: true, force: true }); });

it("journals each change of a folder in trouble with the dog it belongs to and how long it was out", async () => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-folder-trouble-"));
  bindDiagnostics(dir);
  noteFolderTrouble({ change: "trouble", folder: FOLDER, trouble: "down", detail: "lstat ETIMEDOUT after 10 s" }, owner);
  noteFolderTrouble({ change: "answers", folder: FOLDER, trouble: "down", downMs: 4_934_200, tries: 8 }, owner);
  noteFolderTrouble({ change: "unwatched", folder: FOLDER, trouble: "down", downMs: 900_000, computer: "asleep" }, owner);
  await flushDiagnostics(dir);
  const entries = await readDiagnostics(dir, { since: 0, limit: 500, kind: "folder." });
  expect(entries.map((entry) => [entry.kind, entry.botId, entry.fields]).sort()).toEqual([
    ["folder.answers", "77440634-d651-4c72-baec-1b01f9136d32", { folder: FOLDER, trouble: "down", downSeconds: 4934, tries: 8 }],
    ["folder.trouble", "77440634-d651-4c72-baec-1b01f9136d32", { folder: FOLDER, trouble: "down", detail: "lstat ETIMEDOUT after 10 s" }],
    ["folder.unwatched", "77440634-d651-4c72-baec-1b01f9136d32", { folder: FOLDER, trouble: "down", downSeconds: 900, computer: "asleep" }],
  ]);
});
