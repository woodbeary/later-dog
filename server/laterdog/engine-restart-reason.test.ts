import { describe, expect, it } from "vitest";
import { promptChanges, toolServerChanges } from "./engine-restart-reason.ts";

const key = (servers: unknown) => JSON.stringify(servers);

describe("tool server changes", () => {
  it("names the servers and the settings that changed between two launches", () => {
    const before = key({ agents: { command: "node", args: ["a"], env: { DEPTH: "0", BOT: "b" } }, dog: { command: "node", args: ["p"] }, old: { command: "x" } });
    const after = key({ agents: { command: "node", args: ["a"], env: { DEPTH: "1", BOT: "b" } }, dog: { command: "node", args: ["q"] }, fresh: { command: "y" } });
    expect(toolServerChanges(before, after)).toBe("agents DEPTH; dog args; fresh added; old removed");
  });

  it("is empty when nothing about the servers changed", () => {
    const same = key({ agents: { command: "node", env: { BOT: "b" } } });
    expect(toolServerChanges(same, same)).toBe("");
    expect(toolServerChanges(undefined, "not json")).toBe("");
  });
});

describe("prompt changes", () => {
  it("names the instruction groups that differ between two launches, never their text", () => {
    const prompt = (team: string) => JSON.stringify(`Identity\n\n<work>\nDo good work.\n</work>\n\n<team>\n${team}\n</team>`);
    expect(promptChanges(prompt("Ask teammates."), prompt("Ask teammates. A teammate asked this turn."))).toBe("team");
    expect(promptChanges(prompt("same"), prompt("same"))).toBe("");
  });
});
