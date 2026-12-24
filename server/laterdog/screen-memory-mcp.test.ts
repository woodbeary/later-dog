import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { excludedWorkspaceAuthPath } from "../workspace-backup-policy.ts";
import { screenMemoryServers, type ScreenMemoryTurn } from "./screen-memory-mcp.ts";

describe("screen memory's search tool for dogs", () => {
  let userData = "";
  let connection = "";

  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), "screen-memory-mcp-"));
    mkdirSync(join(userData, "screen-memory"), { mode: 0o700 });
    connection = join(userData, "screen-memory", "connection.json");
  });
  afterEach(() => rmSync(userData, { recursive: true, force: true }));

  const publish = (value: unknown = { executable: "/Applications/later.dog.app/Contents/MacOS/later.dog", script: "/opt/electron/screen-memory-tools.mjs" }) => {
    writeFileSync(connection, JSON.stringify(value), { mode: 0o600 });
    chmodSync(connection, 0o600);
  };
  const turn = (extra: Partial<ScreenMemoryTurn> = {}) => screenMemoryServers({ dogServers: undefined, onThisMac: true, userData, platform: "darwin", ...extra });

  it("is absent until the desktop app publishes it", () => {
    expect(turn()).toEqual({});
  });

  it.skipIf(process.platform === "win32")("is mounted for a dog whose engine runs on this Mac", () => {
    publish();
    expect(turn()).toEqual({
      "screen-memory": {
        command: "/bin/sh",
        args: [
          "-c",
          'ELECTRON_RUN_AS_NODE=1 exec "$0" "$@"',
          "/Applications/later.dog.app/Contents/MacOS/later.dog",
          "/opt/electron/screen-memory-tools.mjs",
          join(userData, "screen-memory"),
        ],
        env: {},
      },
    });
    expect(turn({ dogServers: ["screen-memory"] })).toHaveProperty("screen-memory");
  });

  it.skipIf(process.platform === "win32")("is withheld from engines elsewhere, other platforms, a server without the desktop app and dogs with their own server list", () => {
    publish();
    expect(turn({ onThisMac: false })).toEqual({});
    expect(turn({ platform: "linux" })).toEqual({});
    expect(turn({ userData: "" })).toEqual({});
    expect(turn({ dogServers: ["notes"] })).toEqual({});
    expect(turn({ dogServers: [] })).toEqual({});
  });

  it.skipIf(process.platform === "win32")("refuses a descriptor others can write, or one that names another program", () => {
    publish();
    chmodSync(connection, 0o622);
    expect(turn()).toEqual({});
    publish({ executable: "/bin/echo", script: "/tmp/other.mjs" });
    expect(turn()).toEqual({});
    publish({ executable: "later.dog", script: "/opt/electron/screen-memory-tools.mjs" });
    expect(turn()).toEqual({});
    publish();
    expect(turn({ uid: (process.getuid?.() ?? 0) + 1 })).toEqual({});
  });

  it("is never part of a workspace backup or a move to the cloud", () => {
    for (const path of ["screen-memory", "screen-memory/memory.db", "desktop/screen-memory/settings.json"]) expect(excludedWorkspaceAuthPath(path), path).toBe(true);
    expect(excludedWorkspaceAuthPath("task-workspaces/screen-memory.md")).toBe(false);
  });
});
