import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGE_BYTES, spaceFrom } from "./disk-budget.ts";
import { createSpaceEvents, noteSpaceRefusal, noteSpaceStop, SPACE_EVENT_WINDOW_MS, spaceEventsInLog, spaceEventsLastDay, useSpaceEvents } from "./space-events.ts";

const GIB = 1024 ** 3;
const START = Date.parse("2026-12-10T12:00:00.000Z");
const made: string[] = [];

function healthFile(text?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-space-events-"));
  made.push(dir);
  const file = join(dir, "home-health.log");
  if (text !== undefined) writeFileSync(file, text);
  return file;
}

afterEach(() => {
  useSpaceEvents(null);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("refusals and stops for lack of space", () => {
  it("go to the home's health log as plain lines and count toward the last 24 hours", () => {
    let now = START;
    const file = healthFile();
    const events = createSpaceEvents({ file, now: () => now });
    events.refused("chat 1a2b3c4d: Write of 40 MB, the home's work space is full");
    now += 1_000;
    events.stopped("chat 1a2b3c4d: dd (pid 4242), wrote 300 MB in 30 s");
    expect(readFileSync(file, "utf8")).toBe(
      "2026-12-10T12:00:00.000Z cloud home: space refused: chat 1a2b3c4d: Write of 40 MB, the home's work space is full\n"
      + "2026-12-10T12:00:01.000Z cloud home: space stopped: chat 1a2b3c4d: dd (pid 4242), wrote 300 MB in 30 s\n",
    );
    expect(events.lastDay()).toEqual({ refusals: 1, stops: 1 });
  });

  it("drop out of the count once they are a day old", () => {
    let now = START;
    const events = createSpaceEvents({ file: null, now: () => now });
    events.refused("one");
    now += 60_000;
    events.refused("two");
    now = START + SPACE_EVENT_WINDOW_MS + 1;
    expect(events.lastDay()).toEqual({ refusals: 1, stops: 0 });
  });

  it("are counted again from the health log after a restart, leaving older lines and other lines out", () => {
    const file = healthFile([
      "2026-12-09T11:00:00.000Z cloud home: space refused: too old",
      "2026-12-09T13:00:00.000Z cloud home: space refused: kept",
      "2026-12-10T08:00:00.000Z cloud home: memory rss 300 MB",
      "2026-12-10T09:00:00.000Z cloud home: space tight (was room), 3.0 GB of 15.6 GB left for dogs' work",
      "2026-12-10T10:00:00.000Z cloud home: space stopped: kept",
      "not a line at all",
      "",
    ].join("\n"));
    const events = createSpaceEvents({ file, now: () => START });
    expect(events.lastDay()).toEqual({ refusals: 1, stops: 1 });
    expect(spaceEventsInLog(readFileSync(file, "utf8"), 0)).toHaveLength(3);
  });

  it("write each change of level to the health log without counting it", () => {
    const file = healthFile();
    const events = createSpaceEvents({ file, now: () => START });
    const space = spaceFrom({ at: START, disk: { totalBytes: 19_228_708_864, freeBytes: 4 * GIB }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });
    events.level(space, "room");
    expect(readFileSync(file, "utf8")).toBe("2026-12-10T12:00:00.000Z cloud home: space tight (was room), 3.0 GB of 15.7 GB left for dogs' work, 4.0 GB free of 17.9 GB, 1.0 GB kept for later.dog\n");
    expect(events.lastDay()).toEqual({ refusals: 0, stops: 0 });
  });

  it("reach the installed recorder from anywhere in the server, and do nothing where none is installed", () => {
    noteSpaceRefusal("nobody listening");
    expect(spaceEventsLastDay()).toEqual({ refusals: 0, stops: 0 });
    useSpaceEvents(createSpaceEvents({ file: null, now: () => START }));
    noteSpaceRefusal("a Write past the chat's quota");
    noteSpaceStop("a runaway download");
    noteSpaceStop("another one");
    expect(spaceEventsLastDay()).toEqual({ refusals: 1, stops: 2 });
  });
});
