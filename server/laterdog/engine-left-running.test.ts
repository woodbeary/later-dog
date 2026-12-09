import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { Store } from "../store.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { LEFT_RUNNING_STEP, noticeRow, stillInGroup } from "./engine-left-running.ts";
import type { ProcReader } from "./process-group-state.ts";
import { leftoverProgramsNotice } from "./unconfirmed-stop.ts";

const made: string[] = [];
const bound = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-left-running-"));
  made.push(dir);
  bindDiagnostics(dir);
  return dir;
};
const journal = async (dir: string) => {
  await flushDiagnostics(dir);
  return readDiagnostics(dir, { since: 0, limit: 50, kind: "engine." });
};
afterEach(() => {
  bindDiagnostics(null);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const base = { threadId: "t1", turnId: "turn-1", createdAt: "2026-12-09T08:00:00.000Z", eventId: "e1", provider: "claudeAgent" } as const;
const proc = (stats: Record<string, string>): ProcReader => ({ pids: () => Object.keys(stats), stat: (pid) => stats[pid] ?? null });

describe("programs an engine left running", () => {
  it("becomes a step of the turn instead of a chat notice, and is journaled", async () => {
    const dir = bound();
    const message = leftoverProgramsNotice("Claude Code");
    const row = noticeRow({ ...base, type: "runtime.notice", message, leftRunning: { engine: "Claude Code", group: 4242 } } as never, "bot-1");
    expect(row).toEqual({ role: "bot", kind: "activity", turnId: "turn-1", tool: { name: LEFT_RUNNING_STEP, ok: true, detail: message, leftRunning: { engine: "Claude Code" } } });
    expect(row.tool!.name.startsWith("notice:")).toBe(false);
    const [entry] = await journal(dir);
    expect(entry).toMatchObject({ source: "home", kind: "engine.left-running", threadId: "t1", botId: "bot-1", fields: { engine: "Claude Code", turnId: "turn-1", group: 4242 } });
  });

  it("cuts a plain notice at 240 characters and keeps it as a row the person sees", () => {
    const message = `${"a".repeat(239)}bc`;
    expect(noticeRow({ ...base, type: "runtime.notice", message } as never)).toEqual({
      role: "bot", kind: "activity", tool: { name: `notice: ${"a".repeat(239)}b`, ok: true },
    });
  });

  it("keeps every other engine notice in the chat, unjournaled", async () => {
    const dir = bound();
    const row = noticeRow({ ...base, type: "runtime.notice", message: "The earlier engine session for this chat was not found." } as never);
    expect(row).toEqual({ role: "bot", kind: "activity", tool: { name: "notice: The earlier engine session for this chat was not found.", ok: true } });
    expect(await journal(dir)).toEqual([]);
  });

  it("counts the live programs still in the engine's process group on Linux", () => {
    const reader = proc({
      "4242": "4242 (claude) S 1 4242 4242",
      "4250": "4250 (node server.js) S 4242 4242 4242",
      "4251": "4251 (sleep) Z 4242 4242 4242",
      "5000": "5000 (bash) S 1 5000 5000",
    });
    expect(stillInGroup(4242, reader, "linux")).toEqual({ count: 2, names: "claude, node server.js" });
    expect(stillInGroup(4242, reader, "darwin")).toBeNull();
    expect(stillInGroup(undefined, reader, "linux")).toBeNull();
  });
});

describe("chats saved before the change", () => {
  it("still load with the old notice row beside the new step", () => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot({ name: "Left running" });
    const old = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", tool: { name: `notice: ${leftoverProgramsNotice("Codex")}`, ok: true } });
    const step = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", turnId: "turn-2", tool: { name: LEFT_RUNNING_STEP, ok: true, detail: leftoverProgramsNotice("Codex"), leftRunning: { engine: "Codex" } } });
    const restored = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    expect(restored.messagesFor(bot.threadId)).toEqual(expect.arrayContaining([old, step]));
  });
});
