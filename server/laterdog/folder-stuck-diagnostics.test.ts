import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { folderStuckFields, forgetFolderStuckNotes, noteFolderStuck, STUCK_NOTED_AGAIN_MS } from "./folder-stuck-diagnostics.ts";
import { mergeFolder } from "./engine-folder-files.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-folder-stuck-"));
  bindDiagnostics(dir);
  forgetFolderStuckNotes();
});
afterEach(() => {
  bindDiagnostics(null);
  rmSync(dir, { recursive: true, force: true });
});

async function entries() {
  await flushDiagnostics(dir);
  return (await readDiagnostics(dir, { since: 0, limit: 100, kind: "folder.stuck" })).reverse();
}

const tree = (folders: Record<string, number>): Parameters<typeof mergeFolder>[1] => ({
  mode: 0o755,
  mtimeMs: 0,
  entries: new Map(Object.entries(folders).map(([path, mtimeMs]) => [path, { path, kind: "dir" as const, mode: 0o755, mtimeMs }])),
});

function refusal(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("the merge did not refuse");
}

const now = Date.parse("2026-12-22T13:00:00.000Z");

describe("a working folder that stops being saved", () => {
  it("is recognised from the words the merge itself throws when one side deleted what the other changed", () => {
    const base = tree({ app: 1_000, "app/docs": 1_000 });
    const failure = refusal(() => mergeFolder(base, tree({}), tree({ app: 1_000, "app/docs": 9_000 })));
    expect(folderStuckFields(`${failure.message}\nWorking folder checkout did not complete`)).toEqual({ reason: "changed on both sides", at: "app/docs" });
  });

  it("is journaled with the dog, the folder and where the two sides differ", async () => {
    const failure = new Error("Working folder changed on both the computer and durable storage: app/docs\nWorking folder checkout did not complete");
    expect(noteFolderStuck(failure, { botId: "pm", folder: "/data/reflow" }, now)).toBe(true);
    expect(await entries()).toEqual([
      expect.objectContaining({ kind: "folder.stuck", botId: "pm", fields: { reason: "changed on both sides", at: "app/docs", folder: "/data/reflow" } }),
    ]);
  });

  it("is noted once an hour for one place, and again for another place", async () => {
    const say = (at: string, when: number) => noteFolderStuck(`Working folder has conflicting changes under ${at}`, { botId: "pm" }, when);
    say("a/b", now);
    say("a/b", now + STUCK_NOTED_AGAIN_MS - 1);
    say("a/c", now);
    say("a/b", now + STUCK_NOTED_AGAIN_MS);
    expect((await entries()).map((entry) => entry.fields?.at)).toEqual(["a/b", "a/c", "a/b"]);
  });

  it("covers a permissions clash and leaves passing trouble alone", async () => {
    expect(folderStuckFields("Working folder permissions changed on both sides")).toEqual({ reason: "permissions changed on both sides", at: "" });
    for (const passing of ["Working folder checkout did not complete", "Working folder changed while the durable checkout was arriving.", "fetch failed"]) {
      expect(noteFolderStuck(new Error(passing), {}, now)).toBe(false);
    }
    expect(noteFolderStuck(undefined, {}, now)).toBe(false);
    expect(await entries()).toEqual([]);
  });
});
