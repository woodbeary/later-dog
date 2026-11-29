import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { engineInventory, workspaceRecovery, type EngineFile } from "./engine-files.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
function workspace(id = "workspace") {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-machine-only-")));
  scratch.push(path);
  return { id, path, writable: true, streamedTree: true };
}
const put = (root: string, name: string, text = name) => { mkdirSync(join(root, name, ".."), { recursive: true }); writeFileSync(join(root, name), text); };

it("keeps installed dependencies on the machine instead of carrying them back to the home with the working folder", () => {
  const root = workspace();
  put(root.path, "proj/package.json", "{}");
  put(root.path, "proj/src/index.ts", "export {}");
  put(root.path, "proj/node_modules/typescript/lib/tsc.js", "x".repeat(4096));
  put(root.path, "proj/node_modules/.pnpm/left-pad@1.3.0/node_modules/left-pad/index.js");
  put(root.path, ".pnpm-store/v3/files/00/abc");
  put(root.path, ".npm/_cacache/index");
  mkdirSync(join(root.path, "app"));
  symlinkSync("../proj/node_modules", join(root.path, "app", "node_modules"));
  const paths = engineInventory([root]).map((file) => file.path).sort();
  expect(paths).toEqual(["app", "proj", "proj/package.json", "proj/src", "proj/src/index.ts"]);
});

it("leaves dependencies a machine already brought home alone rather than counting them as changed on both sides", () => {
  const root = workspace();
  put(root.path, "proj/src/index.ts", "export {}");
  put(root.path, "proj/node_modules/left-pad/index.js", "pad");
  const hash = createHash("sha256").update("pad").digest("hex");
  const earlier: EngineFile = { root: "workspace", path: "proj/node_modules/left-pad/index.js", hash, size: 3, mode: 0o600 };
  const home = engineInventory([root]);
  expect(workspaceRecovery("workspace", home, home, [earlier])).toEqual([]);
});

it("keeps an engine's saved copies of long command output on the machine, while its conversation still comes home", () => {
  const sessions = workspace("providerSessions");
  put(sessions.path, "projects/-data-chat/0b1c.jsonl", "{}\n");
  put(sessions.path, "projects/-data-chat/0b1c/tool-results/toolu_01.txt", "x".repeat(1_400_000));
  put(sessions.path, "projects/-data-chat/0b1c/subagents/agent-1.jsonl", "{}\n");
  const paths = engineInventory([sessions]).filter((file) => !file.directory).map((file) => file.path).sort();
  expect(paths).toEqual(["projects/-data-chat/0b1c.jsonl", "projects/-data-chat/0b1c/subagents/agent-1.jsonl"]);
  const work = workspace();
  put(work.path, "reports/tool-results/keep.txt");
  expect(engineInventory([work]).filter((file) => !file.directory).map((file) => file.path)).toEqual(["reports/tool-results/keep.txt"]);
});

it("keeps a Claude engine's saved long outputs on the machine while the rest of its session folder comes home", () => {
  const extra = workspace("session-extra");
  put(extra.path, "tool-results/toolu_02.txt", "y".repeat(1_400_000));
  put(extra.path, "subagents/agent-2.jsonl", "{}\n");
  expect(engineInventory([{ id: extra.id, path: extra.path, writable: true }]).map((file) => file.path)).toEqual(["subagents/agent-2.jsonl"]);
});
