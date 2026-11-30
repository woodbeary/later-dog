import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorkFolderArchive } from "./work-folder-archive.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("lets a turn start on a home whose path passes through a system link, as temp folders on macOS do", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "work-folder-home-")));
  dirs.push(root);
  const real = join(root, "real");
  mkdirSync(join(real, "data", "task-workspaces"), { recursive: true });
  const linked = join(root, "linked");
  symlinkSync(real, linked);
  const archive = new WorkFolderArchive({
    home: linked, dataDir: join(linked, "data"), workspacesDir: join(linked, "data", "task-workspaces"),
    bridge: { archive: async () => ({ archived: 0, bytes: 0 }), restoreContaining: async () => ({ restored: 0, failed: 0 }) },
    chats: () => [], live: () => [], limits: () => ({ idleMs: 1, byteLimit: 1024, minFiles: 0, minBytes: 0 }), room: () => true,
  });
  await expect(archive.beforeTurn("dog", "chat")).resolves.toBe(true);
});
