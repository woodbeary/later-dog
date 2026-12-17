import { describe, expect, it } from "vitest";
import { engineLossTold, helpersStoppedEvent, helpersStoppedLine } from "./helpers-stopped.ts";

describe("what stopped with the turn", () => {
  it.each([
    [{ helpers: 0, commands: 0 }, null],
    [{ helpers: 1, commands: 0 }, "A helper stopped when this turn ended."],
    [{ helpers: 2, commands: 0 }, "2 helpers stopped when this turn ended."],
    [{ helpers: 0, commands: 1 }, "A command running in the background stopped when this turn ended."],
    [{ helpers: 0, commands: 3 }, "3 commands running in the background stopped when this turn ended."],
    [{ helpers: 1, commands: 1 }, "A helper and a command running in the background stopped when this turn ended."],
    [{ helpers: 2, commands: 2 }, "2 helpers and 2 commands running in the background stopped when this turn ended."],
  ] as const)("%j", (stopped, line) => {
    expect(helpersStoppedLine(stopped)).toBe(line);
  });

  it("says what ended them when it was not the turn", () => {
    expect(helpersStoppedLine({ helpers: 1, commands: 1 }, "when its engine stopped")).toBe("A helper and a command running in the background stopped when its engine stopped.");
  });

  it("tells of helpers a requested stop ended as a notice, not a failure", () => {
    expect(helpersStoppedEvent({ helpers: 2, commands: 0 }, true)).toEqual({ type: "runtime.notice", message: "2 helpers stopped when this turn ended." });
  });

  it("keeps helpers ended without a requested stop as an error", () => {
    expect(helpersStoppedEvent({ helpers: 2, commands: 0 }, false)).toEqual({ type: "runtime.error", message: "2 helpers stopped when this turn ended." });
  });

  it.each([true, false])("says nothing when nothing was running (stop requested: %s)", (asked) => {
    expect(helpersStoppedEvent({ helpers: 0, commands: 0 }, asked)).toBeNull();
  });

  it("passes on what ended them", () => {
    expect(helpersStoppedEvent({ helpers: 1, commands: 1 }, false, "when its engine stopped")).toEqual({
      type: "runtime.error",
      message: "A helper and a command running in the background stopped when its engine stopped.",
    });
  });
});

describe("an engine lost while helpers worked", () => {
  const lost = helpersStoppedEvent({ helpers: 1, commands: 0 }, false, "when the engine running this chat stopped");

  it("is told once, by the line that names what ended the helpers", () => {
    expect(lost).toEqual({ type: "runtime.error", message: "A helper stopped when the engine running this chat stopped." });
    expect(engineLossTold(lost, "pool relay exited 1")).toBe(true);
  });

  it("still needs the engine's own line when no helper was running, the stop was asked for, or the engine was not lost", () => {
    expect(engineLossTold(null, "pool relay exited 1")).toBe(false);
    expect(engineLossTold(helpersStoppedEvent({ helpers: 1, commands: 0 }, true), "pool relay exited 1")).toBe(false);
    expect(engineLossTold(lost, null)).toBe(false);
  });
});
