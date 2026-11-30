import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MountWaking } from "./laterdog/mount-guard.ts";

const folder = vi.hoisted(() => ({ failures: 0, reads: 0, docs: new Map<string, string>() }));

vi.mock("./workspace.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspace.ts")>();
  return {
    ...actual,
    memoryFilesReady: async () => {
      folder.reads += 1;
      if (folder.failures > 0) {
        folder.failures -= 1;
        throw new MountWaking("/data/.laterdog/workspaces/dog");
      }
      return new Map([...folder.docs].map(([path, text]) => [path, { text, mtimeMs: 0, bytes: text.length }]));
    },
  };
});

const {
  JOURNAL_DIR,
  MAX_BASELINE_BOTS,
  TURN_FORGET_MS,
  baselineUse,
  beginMemoryTurnInBackground,
  endMemoryTurnInBackground,
  flushMemoryJournal,
  openTurnCount,
  pendingTurnDiffs,
  readMemoryJournal,
  recordMemoryChange,
  resetMemoryJournalState,
  trimJournal,
} = await import("./memory-journal.ts");

const JOURNAL_FILL_BUDGET_MS = 120_000;

let counter = 0;
const freshBot = () => `bounds-bot-${process.pid}-${counter++}`;

beforeEach(() => {
  resetMemoryJournalState();
  folder.failures = 0;
  folder.reads = 0;
  folder.docs = new Map([["MEMORY.md", "start\n"]]);
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryJournalState();
});

describe("the memory journal stays bounded", () => {
  it("trims a dog's journal file to its newest whole rows once it passes the limit", async () => {
    mkdirSync(JOURNAL_DIR, { recursive: true });
    const file = join(JOURNAL_DIR, `${freshBot()}.ndjson`);
    const rows = Array.from({ length: 200 }, (_, at) => JSON.stringify({ id: `row-${at}`, at, path: "MEMORY.md", kind: "edited", pad: "x".repeat(40) }));
    writeFileSync(file, `${rows.join("\n")}\n`);
    expect(await trimJournal(file, 4_000, 2_000)).toBe(true);
    const kept = readFileSync(file, "utf8");
    expect(statSync(file).size).toBeLessThanOrEqual(2_000);
    expect(kept.endsWith(`${rows.at(-1)}\n`)).toBe(true);
    expect(kept.split("\n").filter(Boolean).every((line) => JSON.parse(line).id.startsWith("row-"))).toBe(true);
    expect(await trimJournal(file, 4_000, 2_000)).toBe(false);
  });

  it("keeps a dog's journal under the limit as rows keep coming", async () => {
    const bot = freshBot();
    const big = "line\n".repeat(1_500);
    for (let at = 0; at < 400; at += 1) recordMemoryChange(bot, { path: "MEMORY.md", actor: "bot", via: "turn", before: `${big}${at}\n`, after: `${big}${at + 1}\n` });
    await flushMemoryJournal(bot);
    expect(statSync(join(JOURNAL_DIR, `${bot}.ndjson`)).size).toBeLessThanOrEqual(2 * 1024 * 1024 + 64 * 1024);
    expect(readMemoryJournal(bot, 1)[0]!.diff).toContain("+400");
  }, JOURNAL_FILL_BUDGET_MS);

  it("remembers the last notes of a bounded number of dogs", () => {
    for (let dog = 0; dog < MAX_BASELINE_BOTS + 50; dog += 1) recordMemoryChange(freshBot(), { path: "MEMORY.md", actor: "bot", via: "turn", before: null, after: "note\n" });
    expect(baselineUse().bots).toBeLessThanOrEqual(MAX_BASELINE_BOTS);
  });

  it("forgets a turn that never ended after half a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    await beginMemoryTurnInBackground(freshBot(), "lost-turn");
    expect(openTurnCount()).toBe(1);
    vi.setSystemTime(TURN_FORGET_MS + 1);
    await beginMemoryTurnInBackground(freshBot(), "next-turn");
    expect(openTurnCount()).toBe(1);
  });
});

describe("the memory journal waits for a folder that is waking", () => {
  it("diffs a turn's notes once the folder answers instead of dropping them", async () => {
    const bot = freshBot();
    await beginMemoryTurnInBackground(bot, "t1");
    folder.docs.set("MEMORY.md", "start\nlearned\n");
    folder.failures = 2;
    const rows = await endMemoryTurnInBackground("t1", 5_000, 5_000);
    expect(rows.map((row) => [row.path, row.actor, row.threadId])).toEqual([["MEMORY.md", "bot", "t1"]]);
    expect(folder.reads).toBe(4);
  });

  it("answers the turn's summary quickly and still records the change when the folder answers later", async () => {
    const bot = freshBot();
    await beginMemoryTurnInBackground(bot, "t1");
    folder.docs.set("MEMORY.md", "start\nlater\n");
    folder.failures = 3;
    const began = Date.now();
    expect(await endMemoryTurnInBackground("t1", 10_000, 50)).toEqual([]);
    expect(Date.now() - began).toBeLessThan(1_000);
    await vi.waitFor(async () => {
      await flushMemoryJournal(bot);
      expect(readMemoryJournal(bot, 5).map((row) => [row.actor, row.threadId])).toEqual([["bot", "t1"]]);
    }, { timeout: 5_000 });
  });

  it("keeps an unfinished diff and gives it to the turn's dog when its next turn starts", async () => {
    const bot = freshBot();
    await beginMemoryTurnInBackground(bot, "t1");
    folder.docs.set("MEMORY.md", "start\nfrom t1\n");
    folder.failures = 1;
    expect(await endMemoryTurnInBackground("t1", 0, 1_000)).toEqual([]);
    expect(pendingTurnDiffs()).toEqual([bot]);
    await beginMemoryTurnInBackground(bot, "t2");
    expect(pendingTurnDiffs()).toEqual([]);
    await flushMemoryJournal(bot);
    expect(readMemoryJournal(bot, 5).map((row) => [row.actor, row.via, row.threadId])).toEqual([["bot", "turn", "t1"]]);
  });
});
