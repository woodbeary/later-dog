import { describe, expect, it } from "vitest";
import { restartMayGo } from "../src/box-keeping";
import { explore } from "../src/explore";
import { DROPPED, LOST, RULES_TODAY, SAVE_BOUNDS, saveModel, savedCopy, type SaveBounds, type SaveRules } from "../src/save-model";

const ONE_DOG_THREE_WRITES: SaveBounds = { dogs: 1, writes: 3, resets: 1, images: 1, fills: 0 };

const EVERY_EVENT = [
  "a changes save starts for", "a deploy cuts the save of", "a file is written by", "a new image is wanted", "a program starts for", "a whole save starts for", "room is made by resting",
  "the computer restarts", "the copy is stored for", "the disk fills up", "the home comes back for", "the program ends for", "the restart holds every program", "the restart is put off", "the save is noted for",
].sort();

const PLANTED: Array<{ fault: keyof SaveRules; was: string; breaks: string; ends: RegExp; bounds?: SaveBounds }> = [
  { fault: "restartAnyway", was: "the computer restarted though some dogs were not saved", breaks: LOST, ends: /^the computer restarts$/ },
  { fault: "changedPackFails", was: "a pack that saw a file change counted as failed", breaks: DROPPED, ends: /^the copy is stored for dog\d$/ },
  { fault: "packNeedsRoom", was: "the pack was written to the computer's own disk", breaks: DROPPED, ends: /^the copy is stored for dog\d$/ },
  { fault: "cutSaveStops", was: "a save cut by a deploy stopped the whole computer", breaks: LOST, ends: /^a deploy cuts the save of dog\d$/ },
  { fault: "marksTheEnd", was: "a save marked its end, not its start, as the saved time", breaks: LOST, ends: /^(room is made by resting dog\d|the computer restarts)$/ },
  { fault: "noHold", was: "programs kept writing while the restart saved", breaks: LOST, ends: /^the computer restarts$/ },
  { fault: "restsUnsaved", was: "a home left the disk without a check for newer files", breaks: LOST, ends: /^room is made by resting dog\d$/ },
  { fault: "changesAnyWhole", was: "changes were applied to a whole copy they were not made over", breaks: LOST, ends: /^(room is made by resting dog\d|the computer restarts)$/, bounds: ONE_DOG_THREE_WRITES },
  { fault: "trustsTheList", was: "a changes save trusted the computer's list without the stored whole copy's checksum", breaks: LOST, ends: /^(room is made by resting dog\d|the computer restarts)$/, bounds: ONE_DOG_THREE_WRITES },
];

describe("saving, resting and restarting a shared computer, every order of events", () => {
  it("never loses a dog's work and never throws a finished save away under today's rules", () => {
    const began = performance.now();
    const explored = explore(saveModel());
    const ms = Math.round(performance.now() - began);
    expect(explored.broken, explored.broken && `${explored.broken.why}\n  ${explored.broken.trace.join("\n  ")}`).toBeUndefined();
    expect(explored.kinds).toEqual(EVERY_EVENT);
    expect(explored.states).toBeGreaterThan(200_000);
    expect(explored.deepest).toBeGreaterThan(15);
    console.log(`save model: ${explored.states} states, longest path ${explored.deepest} steps, ${ms} ms, bounds ${JSON.stringify(SAVE_BOUNDS)}`);
  }, 30_000);

  it.each(PLANTED)("catches the planted fault: $was", ({ fault, breaks, ends, bounds }) => {
    const explored = explore(saveModel({ ...RULES_TODAY, [fault]: true }, bounds));
    expect(explored.broken?.why).toContain(breaks);
    expect(explored.broken!.trace.at(-1)).toMatch(ends);
    expect(explored.broken!.trace.length).toBeLessThanOrEqual(16);
  });

  it("reads a home as its whole copy plus the changes made over that same copy, and never over another", () => {
    expect(savedCopy({ whole: null, changes: null })).toBeNull();
    expect(savedCopy({ whole: 2, changes: null })).toBe(2);
    expect(savedCopy({ whole: 2, changes: { over: 2, of: 5 } })).toBe(5);
    expect(savedCopy({ whole: 6, changes: { over: 2, of: 5 } })).toBe(6);
    expect(savedCopy({ whole: null, changes: { over: 2, of: 5 } })).toBeNull();
  });

  it("holds with one dog writing three times, so a changes save, a second whole copy and a cut between them all happen", () => {
    const explored = explore(saveModel(RULES_TODAY, ONE_DOG_THREE_WRITES));
    expect(explored.broken, explored.broken && `${explored.broken.why}\n  ${explored.broken.trace.join("\n  ")}`).toBeUndefined();
    expect(explored.kinds).toContain("a changes save starts for");
    console.log(`save model, one dog and three writes: ${explored.states} states, longest path ${explored.deepest} steps`);
  });

  it("holds with three dogs and one write each", () => {
    const explored = explore(saveModel(RULES_TODAY, { dogs: 3, writes: 1, resets: 1, images: 1, fills: 0 }));
    expect(explored.broken).toBeUndefined();
  });

  it("lets a restart go only when every dog that needed a save got one, the rule the service itself runs", () => {
    expect(restartMayGo({ present: ["a", "b"], saved: ["a"], failed: [] })).toBe(true);
    expect(restartMayGo({ present: ["a", "b"], saved: ["a"], failed: ["b"] })).toBe(false);
    expect(restartMayGo({ present: [], saved: [], failed: [], unlisted: true })).toBe(false);
  });
});
