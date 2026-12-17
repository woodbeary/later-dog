import { describe, expect, it } from "vitest";
import { formerToReach, machineDrift, takeOverHeld, type HandoverReport } from "../src/home-move.ts";

const NOW = 1_800_000_000_000;
const AWAY = { busy: false, nextAt: null, present: false };

function report(overrides: Partial<HandoverReport> = {}): HandoverReport {
  return { holding: true, running: true, quiet: true, frontDoor: false, activity: AWAY, ...overrides };
}

const NOT_HOLDING = report({ holding: false, running: false, activity: null });

describe("when a home may be taken from its old computer", () => {
  it("takes a home nobody holds, and one whose old computer sleeps", () => {
    expect(takeOverHeld([NOT_HOLDING, NOT_HOLDING], NOW)).toBeNull();
    expect(takeOverHeld([report({ running: false, activity: null }), NOT_HOLDING], NOW)).toBeNull();
  });

  it("never takes it while an old computer cannot answer, as while a deploy resets it", () => {
    expect(takeOverHeld([null, NOT_HOLDING], NOW)).toBe("no-answer");
    expect(takeOverHeld([NOT_HOLDING, null], NOW)).toBe("no-answer");
    expect(takeOverHeld([report(), null], NOW)).toBeNull();
  });

  it("never takes it from an old computer that is still its front door, asleep or not", () => {
    expect(takeOverHeld([report({ frontDoor: true }), NOT_HOLDING], NOW)).toBe("front-door");
    expect(takeOverHeld([NOT_HOLDING, report({ frontDoor: true, running: false, activity: null })], NOW)).toBe("front-door");
  });

  it("waits for work the old computer holds, a dog working, and its person", () => {
    expect(takeOverHeld([report({ quiet: false })], NOW)).toBe("work-waiting");
    expect(takeOverHeld([report({ activity: { ...AWAY, busy: true } })], NOW)).toBe("busy");
    expect(takeOverHeld([report({ activity: { ...AWAY, busy: true, restartCuts: true } })], NOW)).toBe("busy");
    expect(takeOverHeld([report({ activity: { ...AWAY, busy: true, restartCuts: false } })], NOW)).toBeNull();
    expect(takeOverHeld([report({ activity: { busy: false, nextAt: null, present: true } })], NOW)).toBe("person-here");
    expect(takeOverHeld([report({ activity: { busy: false, nextAt: null } })], NOW)).toBe("person-here");
    expect(takeOverHeld([report()], NOW)).toBeNull();
  });
});

describe("which old computer a request goes to", () => {
  it("goes to the one holding the home, and for a request only while its computer runs", () => {
    expect(formerToReach([NOT_HOLDING, report()], true)).toBe(1);
    expect(formerToReach([report({ running: false }), NOT_HOLDING], true)).toBe(-1);
    expect(formerToReach([report({ running: false }), NOT_HOLDING], false)).toBe(0);
  });

  it("serves the home itself only when every old computer answered that it does not hold it", () => {
    expect(formerToReach([NOT_HOLDING, NOT_HOLDING], true)).toBe(-1);
    expect(formerToReach([null, NOT_HOLDING], true)).toBe(0);
    expect(formerToReach([NOT_HOLDING, null], false)).toBe(1);
    expect(formerToReach([null, report()], true)).toBe(1);
  });
});

describe("whether a running computer is on what the home would start now", () => {
  const wanted = { image: "registry.example/home@sha256:" + "b".repeat(64), instance: "standard-1" as const, labels: { size: "standard" } };

  it("cannot tell while the computer reports no image, so the home stays as it is", () => {
    expect(machineDrift(null, wanted)).toBeNull();
    expect(machineDrift({ image: "", labels: {} }, wanted)).toBeNull();
  });

  it("names the image first, then the size", () => {
    expect(machineDrift({ image: "registry.example/home@sha256:" + "a".repeat(64), labels: { size: "large" } }, wanted)).toBe("image");
    expect(machineDrift({ image: wanted.image, labels: { size: "large" } }, wanted)).toBe("size");
    expect(machineDrift({ image: wanted.image, labels: { size: "standard" } }, wanted)).toBeNull();
  });
});
