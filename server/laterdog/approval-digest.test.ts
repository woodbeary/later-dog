import { describe, expect, it } from "vitest";
import { callDigest, cardDetail, commandParamsDigest, reportedCallDigest } from "./approval-digest.ts";

describe("the digest of one exact call", () => {
  it("is the same however the arguments are ordered and different when any of them changes", () => {
    const sent = callDigest("mcp__agents__run_on_computer", { computer: "cloud", command: "make", folder: "/a" });
    expect(sent).toMatch(/^[0-9a-f]{64}$/);
    expect(callDigest("mcp__agents__run_on_computer", { folder: "/a", command: "make", computer: "cloud" })).toBe(sent);
    for (const changed of [{ computer: "mac", command: "make", folder: "/a" }, { computer: "cloud", command: "make clean", folder: "/a" }, { computer: "cloud", command: "make" }]) {
      expect(callDigest("mcp__agents__run_on_computer", changed)).not.toBe(sent);
    }
    expect(callDigest("mcp__agents__shared_computer", { computer: "cloud", command: "make", folder: "/a" })).not.toBe(sent);
  });

  it("sets aside only what does not change what runs", () => {
    expect(callDigest("Bash", { command: "ls", description: "List", timeout: 5 })).toBe(callDigest("Bash", { command: "ls", description: "Look around" }));
    expect(callDigest("Bash", { command: "ls", dangerouslyDisableSandbox: true })).not.toBe(callDigest("Bash", { command: "ls" }));
    expect(callDigest("mcp__agents__run_on_computer", { command: "ls", wait_minutes: 2 })).toBe(callDigest("mcp__agents__run_on_computer", { command: "ls" }));
    expect(callDigest("Write", { file_path: "/a", content: "1", description: "x" })).not.toBe(callDigest("Write", { file_path: "/a", content: "1" }));
    expect(callDigest("Bash", undefined)).toBeUndefined();
  });

  it("needs the engine to have sent what will run", () => {
    expect(commandParamsDigest("edit", { itemId: "i1", reason: "edit" })).toBeUndefined();
    expect(commandParamsDigest("edit", { fileChanges: { "/a": { add: "1" } } })).not.toBe(commandParamsDigest("edit", { fileChanges: { "/a": { add: "2" } } }));
    expect(commandParamsDigest("shell", { command: "ls", cwd: "/a", itemId: "i1" })).toBe(commandParamsDigest("shell", { command: "ls", cwd: "/a", itemId: "i2" }));
    expect(commandParamsDigest("shell", { command: "ls", cwd: "/b" })).not.toBe(commandParamsDigest("shell", { command: "ls", cwd: "/a" }));
    expect(reportedCallDigest("shell", { kind: "execute" })).toBeUndefined();
    expect(reportedCallDigest("shell", { kind: "execute", rawInput: {} })).toBeUndefined();
    expect(reportedCallDigest("edit", { kind: "edit", rawInput: { path: "/a" }, content: [{ type: "diff", newText: "1" }] }))
      .not.toBe(reportedCallDigest("edit", { kind: "edit", rawInput: { path: "/a" }, content: [{ type: "diff", newText: "2" }] }));
  });

  it("shows both ends of a long command", () => {
    expect(cardDetail("short")).toBe("short");
    const long = `begin ${"y".repeat(2_000)} end`;
    expect(cardDetail(long).startsWith("begin ")).toBe(true);
    expect(cardDetail(long).endsWith(" end")).toBe(true);
    expect(cardDetail(long).length).toBeLessThan(700);
  });
});
