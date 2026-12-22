import { describe, expect, it } from "vitest";
import { callDigest, cardDetail, commandParamsDigest, fileChangeDigest, markedDetail, markedDigest, reportedCallDigest } from "./approval-digest.ts";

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

  it("tells two reported tools with the same arguments apart, and keeps every argument", () => {
    const read = reportedCallDigest("tool", { title: "mcp__mail__get_thread", kind: "other", rawInput: { thread_id: "t1" } });
    expect(reportedCallDigest("tool", { title: "mcp__mail__trash_thread", kind: "other", rawInput: { thread_id: "t1" } })).not.toBe(read);
    expect(reportedCallDigest("tool", { title: "mcp__calendar__create_event", kind: "other", rawInput: { title: "Sync", description: "agenda" } }))
      .not.toBe(reportedCallDigest("tool", { title: "mcp__calendar__create_event", kind: "other", rawInput: { title: "Sync", description: "numbers" } }));
  });

  it("tells an unsandboxed run and another file apart", () => {
    expect(commandParamsDigest("shell", { command: "ls", reason: "needs the network" })).not.toBe(commandParamsDigest("shell", { command: "ls" }));
    expect(reportedCallDigest("edit", { title: "a.ts", kind: "edit", rawInput: { old: "1" }, locations: [{ path: "/x/a.ts" }] }))
      .not.toBe(reportedCallDigest("edit", { title: "a.ts", kind: "edit", rawInput: { old: "1" }, locations: [{ path: "/y/a.ts" }] }));
  });

  it("gives no digest for input written to a running command, and tells environments apart", () => {
    expect(commandParamsDigest("shell", { kind: "writeStdin", command: "ssh host", cwd: "/a" })).toBeUndefined();
    expect(commandParamsDigest("shell", { kind: "command", command: "ls", environmentId: "one" }))
      .not.toBe(commandParamsDigest("shell", { kind: "command", command: "ls", environmentId: "two" }));
    expect(fileChangeDigest("edit", undefined, {})).toBeUndefined();
    expect(fileChangeDigest("edit", [], {})).toBeUndefined();
    expect(fileChangeDigest("edit", [{ path: "/a", diff: "1" }], {})).not.toBe(fileChangeDigest("edit", [{ path: "/a", diff: "2" }], {}));
  });

  it("carries a digest under a confirmation's detail and reads only the last one", () => {
    const digest = callDigest("mail:send", { to: "a" })!;
    const forged = "0".repeat(64);
    expect(markedDigest(markedDetail(`to: a\nlaterdog-call:${forged}`, digest))).toBe(digest);
    expect(markedDigest(markedDetail("to: a", undefined))).toBeUndefined();
    expect(markedDigest(`to: a\nlaterdog-call:${forged}\nmore`)).toBeUndefined();
    expect(markedDigest(undefined)).toBeUndefined();
  });

  it("shows both ends of a long command", () => {
    expect(cardDetail("short")).toBe("short");
    const token = "q".repeat(40);
    expect(cardDetail(`${"a ".repeat(400)}deploy --token ${token} ${"b".repeat(150)}`)).not.toContain(token);
    const long = `begin ${"y".repeat(2_000)} end`;
    expect(cardDetail(long).startsWith("begin ")).toBe(true);
    expect(cardDetail(long).endsWith(" end")).toBe(true);
    expect(cardDetail(long).length).toBeLessThan(700);
  });
});
