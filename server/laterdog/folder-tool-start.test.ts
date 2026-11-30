import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FOLDER_TOOL_ENV, FOLDER_TOOL_SWITCH, homeFolderTool, nativeFolderToolOn, readFolderToolAhead } from "./folder-tool.ts";

describe("the folder tool at a home's start", () => {
  it("says whether the tool is there without reading it, and reads it ahead in the background for its first use", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-folder-tool-"));
    const tool = join(dir, "laterdog-folder");
    const env = { [FOLDER_TOOL_ENV]: tool };
    expect(nativeFolderToolOn(env, dir)).toBe(false);
    writeFileSync(tool, "tool bytes");
    chmodSync(tool, 0o000);
    expect(nativeFolderToolOn(env, dir)).toBe(true);
    chmodSync(tool, 0o644);
    await readFolderToolAhead(env, dir);
    expect(homeFolderTool(env, dir)?.toString()).toBe("tool bytes");
    writeFileSync(join(dir, FOLDER_TOOL_SWITCH), "node");
    expect(nativeFolderToolOn(env, dir)).toBe(false);
  });
});
