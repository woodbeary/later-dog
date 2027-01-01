import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { uploadChanged, visitFolder } from "./engine-folder-files.ts";
import { FolderStore } from "./engine-folder-store.ts";
import { folderStillChanging } from "./folder-still-changing.ts";

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ld-concurrent-")));
  scratch.push(dir);
  return dir;
}

describe("concurrent file removal and modification during folder sync", () => {
  it("skips temp files and subdirectories that vanish mid-scan instead of throwing raw ENOENT", async () => {
    const dir = workDir();
    mkdirSync(join(dir, "kept"));
    mkdirSync(join(dir, "ephemeral"));
    writeFileSync(join(dir, "kept", "a.txt"), "hello");
    writeFileSync(join(dir, "ephemeral", "tmp.txt"), "gone soon");
    writeFileSync(join(dir, "zzz-temp.tmp"), "removed mid-walk");
    let removed = false;
    const visit = await visitFolder(dir, undefined, () => {
      if (!removed) {
        removed = true;
        rmSync(join(dir, "zzz-temp.tmp"), { force: true });
        rmSync(join(dir, "ephemeral"), { recursive: true, force: true });
      }
    });
    expect([...visit.tree.entries.keys()].sort()).toEqual(["kept", "kept/a.txt"]);
  });

  it("reports a file removed between visit and upload as a folder-still-changing error", async () => {
    const dir = workDir();
    writeFileSync(join(dir, "ephemeral.tmp"), "will vanish");
    const visit = await visitFolder(dir);
    rmSync(join(dir, "ephemeral.tmp"));
    const store = new FolderStore(
      {
        baseUrl: "http://127.0.0.1:1/api/work-folders/v1/dog/task",
        guestId: "cmp_test",
        accessToken: "a",
        refreshToken: "r",
        expiresAt: Date.now() + 3600_000,
      },
      () => {},
    );
    let caught: unknown;
    try {
      await uploadChanged(store, dir, visit, visit.tree, { mode: visit.tree.mode, entries: new Map() });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("Working file changed before its checkpoint: ephemeral.tmp");
    expect(folderStillChanging(caught)).toBe(true);
  });
});
