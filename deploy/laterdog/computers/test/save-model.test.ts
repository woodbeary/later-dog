import { describe, expect, it } from "vitest";
import { restartMayGo } from "../src/box-keeping";
import { explore } from "../src/explore";
import { DROPPED, LOST, RULES_TODAY, SAVE_BOUNDS, saveModel, type SaveRules } from "../src/save-model";

const EVERY_EVENT = [
  "a deploy cuts the save of", "a file is written by", "a new image is wanted", "a program starts for", "a save starts for", "room is made by resting",
  "the computer restarts", "the disk fills up", "the home comes back for", "the program ends for", "the restart holds every program", "the restart is put off", "the save ends for",
].sort();

const PLANTED: Array<{ fault: keyof SaveRules; was: string; breaks: string; ends: RegExp }> = [
  { fault: "restartAnyway", was: "the computer restarted though some dogs were not saved", breaks: LOST, ends: /^the computer restarts$/ },
  { fault: "changedPackFails", was: "a pack that saw a file change counted as failed", breaks: DROPPED, ends: /^the save ends for dog\d$/ },
  { fault: "packNeedsRoom", was: "the pack was written to the computer's own disk", breaks: DROPPED, ends: /^the save ends for dog\d$/ },
  { fault: "cutSaveStops", was: "a save cut by a deploy stopped the whole computer", breaks: LOST, ends: /^a deploy cuts the save of dog\d$/ },
  { fault: "marksTheEnd", was: "a save marked its end, not its start, as the saved time", breaks: LOST, ends: /^(room is made by resting dog\d|the computer restarts)$/ },
  { fault: "noHold", was: "programs kept writing while the restart saved", breaks: LOST, ends: /^the computer restarts$/ },
  { fault: "restsUnsaved", was: "a home left the disk without a check for newer files", breaks: LOST, ends: /^room is made by resting dog\d$/ },
];

describe("saving, resting and restarting a shared computer, every order of events", () => {
  it("never loses a dog's work and never throws a finished save away under today's rules", () => {
    const began = performance.now();
    const explored = explore(saveModel());
    const ms = Math.round(performance.now() - began);
    expect(explored.broken, explored.broken && `${explored.broken.why}\n  ${explored.broken.trace.join("\n  ")}`).toBeUndefined();
    expect(explored.kinds).toEqual(EVERY_EVENT);
    expect(explored.states).toBeGreaterThan(20_000);
    expect(explored.deepest).toBeGreaterThan(15);
    console.log(`save model: ${explored.states} states, longest path ${explored.deepest} steps, ${ms} ms, bounds ${JSON.stringify(SAVE_BOUNDS)}`);
  });

  it.each(PLANTED)("catches the planted fault: $was", ({ fault, breaks, ends }) => {
    const explored = explore(saveModel({ ...RULES_TODAY, [fault]: true }));
    expect(explored.broken?.why).toContain(breaks);
    expect(explored.broken!.trace.at(-1)).toMatch(ends);
    expect(explored.broken!.trace.length).toBeLessThanOrEqual(12);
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
