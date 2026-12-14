import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { flushMemoryJournal, readMemoryJournal } from "../memory-journal.ts";
import type { Message } from "../store.ts";
import { appendMemoryLogInBackground, ensureWorkspaceReady, workspaceDir, writeMemoryFile, writeMemoryTopic, WORKSPACES_DIR } from "../workspace.ts";
import {
  blocksFromDiff,
  blocksFromTexts,
  journaledTaughtFiles,
  takeBack,
  takeBackEntries,
  TaughtNotes,
  turnAsk,
  type TaughtEntry,
  type TaughtFiles,
} from "./taught-notes.ts";

const entry = (over: Partial<TaughtEntry>): TaughtEntry => ({ id: "e", threadId: "t", asks: ["ask1"], via: "capture", at: 0, blocks: [], created: [], ...over });

describe("what a change wrote", () => {
  it("reads added, replaced and removed lines with the line before them", () => {
    const before = "# Memory\n- one\n- two\n- three\n";
    const after = "# Memory\n- one\n- TWO\n- three\n- four\n";
    expect(blocksFromTexts("MEMORY.md", before, after)).toEqual([
      { path: "MEMORY.md", added: ["- TWO"], removed: ["- two"], after: "- one" },
      { path: "MEMORY.md", added: ["- four"], removed: [], after: "- three" },
    ]);
    expect(blocksFromTexts("memory/food.md", null, "---\ntitle: food\n---\n\n- pasta\n")).toEqual([
      { path: "memory/food.md", added: ["---", "title: food", "---", "", "- pasta"], removed: [], after: null },
    ]);
    expect(blocksFromTexts("MEMORY.md", "- a\n- b\n", "- a\n")).toEqual([{ path: "MEMORY.md", added: [], removed: ["- b"], after: "- a" }]);
  });

  it("leaves out a hunk the journal cut short", () => {
    const diff = "--- a/MEMORY.md\n+++ b/MEMORY.md\n@@ -1,1 +1,2 @@\n a\n+b\n@@ -40,1 +41,3 @@\n x\n+y\n… (diff cut here)";
    expect(blocksFromDiff("MEMORY.md", diff)).toEqual([{ path: "MEMORY.md", added: ["b"], removed: [], after: "a" }]);
  });
});

describe("taking a change back", () => {
  it("removes what a turn added and puts back what it replaced, in place", () => {
    const text = "# Memory\n- one\n- TWO\n- three\n- four\n";
    const replaced = takeBack(text, { path: "MEMORY.md", added: ["- TWO"], removed: ["- two"], after: "- one" });
    expect(replaced).toEqual({ text: "# Memory\n- one\n- two\n- three\n- four\n", unfound: [], changed: 2 });
    expect(takeBack(replaced.text, { path: "MEMORY.md", added: ["- four"], removed: [], after: "- three" }).text).toBe("# Memory\n- one\n- two\n- three\n");
  });

  it("finds lines that moved, keeps lines a kept turn also wrote, and reports what it could not find", () => {
    const text = "- kept\n- later note\n- moved down\n";
    const result = takeBack(text, { path: "MEMORY.md", added: ["- moved down", "- kept", "- gone"], removed: [], after: null }, (line) => line === "- kept");
    expect(result.text).toBe("- kept\n- later note\n");
    expect(result.unfound).toEqual(["- gone"]);
  });

  it("puts back a line a dropped turn deleted, once", () => {
    const block = { path: "MEMORY.md", added: [], removed: ["- likes jazz"], after: "- a" };
    const once = takeBack("- a\n- b\n", block).text;
    expect(once).toBe("- a\n- likes jazz\n- b\n");
    expect(takeBack(once, block).changed).toBe(0);
  });

  it("follows a noticed fact that moved into a topic file or the archive with a mark", () => {
    const fact = '- 2026-12-13 · from chat "Thoughts" (noticed) · Jacob asked for an auto-player';
    const files = new Map([
      ["MEMORY.md", "# Memory\n"],
      ["memory/wow.md", `---\ntitle: wow\n---\n\n${fact}\n- 2026-12-01 · Jacob plays a warrior\n`],
      ["memory/archive.md", `${fact.replace("auto-player", "bot")} · moved 2026-12-14\n`],
    ]);
    const gone = [entry({ blocks: [
      { path: "MEMORY.md", added: [fact], removed: [], after: "# Memory" },
      { path: "MEMORY.md", added: [`${fact.replace("auto-player", "bot")}`], removed: [], after: "# Memory" },
    ] })];
    expect(takeBackEntries(files, gone, [])).toBe(2);
    expect(files.get("memory/wow.md")).toBe("---\ntitle: wow\n---\n\n- 2026-12-01 · Jacob plays a warrior\n");
    expect(files.get("memory/archive.md")).toBe("");
  });

  it("never touches a fact a kept turn holds, even under another date mark", () => {
    const fact = "- 2026-12-13 · The person plays a warrior";
    const files = new Map([["memory/wow.md", `${fact} · updated 2026-12-14\n`]]);
    const gone = [entry({ blocks: [{ path: "MEMORY.md", added: [fact], removed: [], after: null }] })];
    const kept = [entry({ id: "k", asks: ["ask2"], blocks: [{ path: "memory/wow.md", added: [fact], removed: [], after: null }] })];
    expect(takeBackEntries(files, gone, kept)).toBe(0);
    expect(files.get("memory/wow.md")).toBe(`${fact} · updated 2026-12-14\n`);
  });
});

describe("the ask behind a turn", () => {
  const message = (over: Partial<Message>): Message => ({ id: "m", at: 0, role: "user", kind: "text", text: "", parentId: null, ...over }) as Message;

  it("prefers the proven request, then walks back from the reply to the person's message", () => {
    const messages = [
      message({ id: "ask1" }),
      message({ id: "tool", role: "bot", kind: "activity", parentId: "ask1", turnId: "turn1" }),
      message({ id: "reply", role: "bot", kind: "text", parentId: "tool", turnId: "turn1" }),
      message({ id: "ask2", parentId: null }),
      message({ id: "reply2", role: "bot", kind: "text", parentId: "ask2", turnId: "turn2", requestMessageId: "ask2" }),
    ];
    expect(turnAsk(messages, "turn1")).toBe("ask1");
    expect(turnAsk(messages, "turn1", "proven")).toBe("proven");
    expect(turnAsk(messages, "turn2", "proven")).toBe("ask2");
    expect(turnAsk(messages, "missing")).toBeUndefined();
  });
});

function memoryFiles(start: Record<string, string>): TaughtFiles & { files: Map<string, string>; writes: string[]; conflicts: number } {
  const state = { files: new Map(Object.entries(start)), writes: [] as string[], conflicts: 0 };
  return Object.assign(state, {
    read: async () => new Map(state.files),
    write: async (_botId: string, path: string, text: string, opts: { basedOn: string }) => {
      if (state.conflicts > 0) {
        state.conflicts -= 1;
        state.files.set(path, `${state.files.get(path) ?? ""}- written meanwhile\n`);
        return false;
      }
      if ((state.files.get(path) ?? "") !== opts.basedOn) return false;
      state.files.set(path, text);
      state.writes.push(path);
      return true;
    },
    remove: async (_botId: string, path: string) => {
      state.files.delete(path);
      state.writes.push(`-${path}`);
    },
    refresh: async () => {},
  });
}

describe("TaughtNotes", () => {
  const dir = join(DATA_DIR, "taught-notes-test");
  beforeEach(() => rmSync(dir, { recursive: true, force: true }));

  it("takes back what dropped turns wrote, keeps what kept turns wrote, and sends kept capture turns back", async () => {
    const files = memoryFiles({
      "MEMORY.md": "# Memory\n- 2026-12-13 · from chat \"A\" (noticed) · dropped fact\n- 2026-12-13 · from chat \"A\" (noticed) · kept fact\n",
      "memory/log/2026-12-13.md": "- 11:58 · from chat \"A\" · Turned down the auto-player\n- 12:06 · from chat \"A\" · Answered the edited question\n",
      "memory/wow.md": "---\ntitle: wow\n---\n\n- 2026-12-13 · from chat \"A\" (noticed) · auto-player was declined\n",
    });
    const dropped = new Set<string>();
    const recaptured: string[][] = [];
    const notes = new TaughtNotes({ dir, dropped: (_threadId, id) => dropped.has(id), files, recapture: (_botId, _threadId, asks) => recaptured.push([...asks]) });
    notes.taught("dog", { threadId: "t", asks: ["ask1", "ask0"], via: "capture", blocks: [
      { path: "MEMORY.md", added: ["- 2026-12-13 · from chat \"A\" (noticed) · dropped fact"], removed: [], after: "# Memory" },
    ] });
    notes.taughtChanges("dog", { threadId: "t", asks: ["ask1"], via: "capture", changes: [
      { path: "memory/wow.md", before: null, after: "---\ntitle: wow\n---\n\n- 2026-12-13 · from chat \"A\" (noticed) · auto-player was declined\n" },
    ] });
    notes.taught("dog", { threadId: "t", asks: ["ask1"], via: "log", blocks: [{ path: "memory/log/2026-12-13.md", added: ["- 11:58 · from chat \"A\" · Turned down the auto-player"], removed: [], after: null }] });
    notes.taught("dog", { threadId: "t", asks: ["ask2"], via: "log", blocks: [{ path: "memory/log/2026-12-13.md", added: ["- 12:06 · from chat \"A\" · Answered the edited question"], removed: [], after: null }] });
    notes.taught("dog", { threadId: "t", asks: ["ask2"], via: "capture", blocks: [{ path: "MEMORY.md", added: ["- 2026-12-13 · from chat \"A\" (noticed) · kept fact"], removed: [], after: null }] });

    dropped.add("ask1");
    expect(await notes.forgetDropped("t", ["dog"])).toBe(7);
    expect(files.files.get("MEMORY.md")).toBe("# Memory\n- 2026-12-13 · from chat \"A\" (noticed) · kept fact\n");
    expect(files.files.get("memory/log/2026-12-13.md")).toBe("- 12:06 · from chat \"A\" · Answered the edited question\n");
    expect(files.files.has("memory/wow.md")).toBe(false);
    expect(recaptured).toEqual([["ask0"]]);
    expect(notes.entries("dog").map((kept) => kept.asks)).toEqual([["ask2"], ["ask2"]]);
    expect(await notes.forgetDropped("t", ["dog"])).toBe(0);

    notes.flush();
    const reloaded = new TaughtNotes({ dir, dropped: () => false, files });
    expect(reloaded.entries("dog")).toHaveLength(2);
  });

  it("forgets at once a line written after its turn was already dropped", async () => {
    const files = memoryFiles({ "memory/log/2026-12-13.md": "- 11:58 · late line\n" });
    const notes = new TaughtNotes({ dir, dropped: () => true, files });
    notes.taught("dog", { threadId: "t", asks: ["ask1"], via: "log", blocks: [{ path: "memory/log/2026-12-13.md", added: ["- 11:58 · late line"], removed: [], after: null }] });
    await notes.settled("dog", 5_000);
    expect(files.files.has("memory/log/2026-12-13.md")).toBe(false);
  });

  it("reads again when a note changes during the write", async () => {
    const files = memoryFiles({ "MEMORY.md": "- dropped\n" });
    files.conflicts = 1;
    const notes = new TaughtNotes({ dir, dropped: (_threadId, id) => id === "ask1", files });
    notes.taught("dog", { threadId: "t", asks: ["ask2"], via: "log", blocks: [{ path: "memory/log/x.md", added: ["x"], removed: [], after: null }] });
    notes.taught("dog", { threadId: "t", asks: ["ask1"], via: "turn", blocks: [{ path: "MEMORY.md", added: ["- dropped"], removed: [], after: null }] });
    await notes.settled("dog", 5_000);
    expect(files.files.get("MEMORY.md")).toBe("- written meanwhile\n");
  });

  it("keeps the record and tries again later when the folder does not answer", async () => {
    let down = true;
    const files = memoryFiles({ "MEMORY.md": "- dropped\n" });
    const read = files.read;
    files.read = async (botId) => {
      if (down) throw new Error("folder not answering");
      return read(botId);
    };
    const lines: string[] = [];
    const notes = new TaughtNotes({ dir, dropped: () => true, files, retryMs: [10], log: (line) => lines.push(line) });
    notes.taught("dog", { threadId: "t", asks: ["ask1"], via: "turn", blocks: [{ path: "MEMORY.md", added: ["- dropped"], removed: [], after: null }] });
    await notes.settled("dog", 5_000);
    expect(notes.entries("dog")).toHaveLength(1);
    down = false;
    await new Promise((resolve) => setTimeout(resolve, 50));
    await notes.settled("dog", 5_000);
    expect(files.files.get("MEMORY.md")).toBe("");
    expect(notes.entries("dog")).toHaveLength(0);
    expect(lines.some((line) => line.includes("trying again in"))).toBe(true);
  });
});

describe("taking back notes in a dog's real folder", () => {
  const BOT = "bot-taught-notes-test";
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    rmSync(WORKSPACES_DIR, { recursive: true, force: true });
  });

  it("edits MEMORY.md, topic files and the day's log through the journal, and deletes a topic the dropped turn made", async () => {
    await ensureWorkspaceReady(BOT);
    await writeMemoryFile(BOT, "# Memory\n- 2026-12-13 · kept\n- 2026-12-13 · dropped\n");
    await writeMemoryTopic(BOT, "wow.md", "---\ntitle: wow\n---\n\n- 2026-12-13 · dropped topic line\n");
    const logged = await appendMemoryLogInBackground(BOT, "Turned it down", { source: "chat \"A\"" });
    if (!logged.ok) throw new Error(logged.error);
    const notes = new TaughtNotes({ dir: join(DATA_DIR, "taught-notes"), dropped: (_threadId, id) => id === "ask1", files: journaledTaughtFiles });
    notes.taught(BOT, { threadId: "t", asks: ["ask1"], via: "capture", created: ["memory/wow.md"], blocks: [
      { path: "MEMORY.md", added: ["- 2026-12-13 · dropped"], removed: [], after: "- 2026-12-13 · kept" },
      { path: "memory/wow.md", added: ["---", "title: wow", "---", "", "- 2026-12-13 · dropped topic line"], removed: [], after: null },
    ] });
    notes.taught(BOT, { threadId: "t", asks: ["ask1"], via: "log", blocks: [{ path: logged.file, added: [logged.line], removed: [], after: null }] });
    await notes.settled(BOT, 10_000);

    expect(readFileSync(join(workspaceDir(BOT), "MEMORY.md"), "utf8")).toBe("# Memory\n- 2026-12-13 · kept\n");
    expect(existsSync(join(workspaceDir(BOT), "memory", "wow.md"))).toBe(false);
    expect(existsSync(join(workspaceDir(BOT), logged.file))).toBe(false);
    await flushMemoryJournal(BOT);
    const rows = readMemoryJournal(BOT, 10).filter((row) => row.via === "rewind");
    expect(rows.map((row) => [row.path, row.actor, row.threadId]).sort()).toEqual([
      ["MEMORY.md", "upkeep", "t"],
      [logged.file, "upkeep", "t"],
      ["memory/wow.md", "upkeep", "t"],
    ].sort());
  });
});
