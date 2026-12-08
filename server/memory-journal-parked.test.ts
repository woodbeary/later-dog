import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MountDown } from "./laterdog/mount-guard.ts";

const FOLDER = "/data/.laterdog/workspaces/parked-dog";
const folder = vi.hoisted(() => ({ down: false, reads: 0, docs: new Map<string, string>() }));

vi.mock("./workspace.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspace.ts")>();
  return {
    ...actual,
    memoryFilesReady: async () => {
      folder.reads += 1;
      if (folder.down) throw new MountDown(FOLDER);
      return new Map([...folder.docs].map(([path, text]) => [path, { text, mtimeMs: 0, bytes: text.length }]));
    },
  };
});

const { mountGuard } = await import("./laterdog/dog-mounts.ts");
const { END_RETRY_MS, END_PATIENCE_MS, beginMemoryTurnInBackground, endMemoryTurnInBackground, flushMemoryJournal, pendingTurnDiffs, readMemoryJournal, resetMemoryJournalState } = await import("./memory-journal.ts");
const { PARKED_DIFF_MS } = await import("./laterdog/parked-memory-diff.ts");

let counter = 0;
const freshBot = () => `parked-bot-${process.pid}-${counter++}`;
const allRetriesMs = END_RETRY_MS.reduce((sum, ms) => sum + ms + END_PATIENCE_MS + 1_000, 0);

beforeEach(() => {
  resetMemoryJournalState();
  folder.down = false;
  folder.reads = 0;
  folder.docs = new Map([["MEMORY.md", "start\n"]]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetMemoryJournalState();
});

function answers() {
  const listeners: Array<() => void> = [];
  const onAnswer = vi.spyOn(mountGuard, "onAnswer").mockImplementation((_path, listener) => {
    listeners.push(listener);
    return () => { const at = listeners.indexOf(listener); if (at >= 0) listeners.splice(at, 1); };
  });
  return { onAnswer, listeners };
}

it("keeps a turn's memory diff while its folder is down past the last retry and records it once the folder answers again", async () => {
  const { onAnswer, listeners } = answers();
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const bot = freshBot();
  await beginMemoryTurnInBackground(bot, "t1");
  folder.docs.set("MEMORY.md", "start\nlearned while the folder was opening\n");
  folder.down = true;
  vi.useFakeTimers();
  expect(await endMemoryTurnInBackground("t1", 0, 10)).toEqual([]);
  await vi.advanceTimersByTimeAsync(allRetriesMs);
  expect(pendingTurnDiffs()).toEqual([bot]);
  expect(onAnswer).toHaveBeenCalledWith(FOLDER, expect.any(Function));
  expect(said.mock.calls.flat().join("\n")).not.toContain("could not diff");

  folder.down = false;
  listeners.splice(0).forEach((listener) => listener());
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  await vi.waitFor(() => expect(pendingTurnDiffs()).toEqual([]));
  await flushMemoryJournal(bot);
  expect(readMemoryJournal(bot, 5).map((row) => [row.path, row.actor, row.threadId])).toEqual([["MEMORY.md", "bot", "t1"]]);
  expect(said.mock.calls.flat().join("\n")).toContain(`memory-journal: diffed ${bot} after the folder came back (1 change)`);
});

it("gives up on a parked diff after a day, and a new turn takes it over before then", async () => {
  answers();
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const first = freshBot();
  await beginMemoryTurnInBackground(first, "t1");
  folder.down = true;
  vi.useFakeTimers();
  await endMemoryTurnInBackground("t1", 0, 10);
  await vi.advanceTimersByTimeAsync(allRetriesMs + PARKED_DIFF_MS);
  expect(pendingTurnDiffs()).toEqual([]);
  expect(said.mock.calls.flat().join("\n")).toContain(`memory-journal: could not diff ${first}: its folder did not answer within 24 h`);

  vi.useRealTimers();
  folder.down = false;
  const second = freshBot();
  await beginMemoryTurnInBackground(second, "t2");
  folder.docs.set("MEMORY.md", "start\nfrom t2\n");
  folder.down = true;
  vi.useFakeTimers();
  await endMemoryTurnInBackground("t2", 0, 10);
  await vi.advanceTimersByTimeAsync(allRetriesMs);
  expect(pendingTurnDiffs()).toEqual([second]);
  vi.useRealTimers();
  folder.down = false;
  await beginMemoryTurnInBackground(second, "t3");
  expect(pendingTurnDiffs()).toEqual([]);
  await flushMemoryJournal(second);
  expect(readMemoryJournal(second, 5).map((row) => [row.actor, row.threadId])).toEqual([["bot", "t2"]]);
});
