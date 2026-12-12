import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { activeThreads, boxEvents, journalDays, logEvents, messageEvents, parseArgs, pickDog, run, runEvents, timeline } from "./dog-forensics.mjs";

const now = Date.parse("2026-12-11T12:00:00.000Z");
const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("dog forensics", () => {
  it("reads the dog, the window and the switches", () => {
    expect(parseArgs(["heloc", "--since", "2d", "--no-cloud"], now)).toMatchObject({ dog: "heloc", sinceMs: now - 2 * 86_400_000, cloud: false });
    expect(parseArgs(["heloc", "--slow", "30"], now)).toMatchObject({ slowMs: 30_000 });
    expect(parseArgs([], now)).toBe("name the dog");
    expect(parseArgs(["a", "b"], now)).toBe("one dog at a time: b");
    expect(parseArgs(["a", "--since", "soon"], now)).toBe("--since is a span like 30m, 2h or 3d, or a date");
    expect(parseArgs(["a", "--what"], now)).toBe("unknown option --what");
  });

  it("finds a dog by id, id start or name, and its chats active in the window", () => {
    const bots = [{ id: "13e1e9d2-aaaa", name: "heloc", tasks: [{ threadId: "t-new", updatedAt: now }, { threadId: "t-old", updatedAt: now - 9 * 86_400_000 }] }];
    expect(pickDog(bots, "HELOC")).toBe(bots[0]);
    expect(pickDog(bots, "13e1e9d2")).toBe(bots[0]);
    expect(pickDog(bots, "nobody")).toBe(undefined);
    expect(activeThreads(bots[0], now - 86_400_000, null)).toEqual(["t-new"]);
    expect(activeThreads(bots[0], now - 86_400_000, "t-old")).toEqual(["t-old"]);
  });

  it("keeps what was said and the notices, never the digests or plain tool rows", () => {
    const events = messageEvents([
      { at: now, role: "user", kind: "text", text: "fix" },
      { at: now + 1, role: "assistant", kind: "text", text: "On it.", ran: { model: "claude-opus-5-5" } },
      { at: now + 2, role: "assistant", kind: "digest", text: "[digest]" },
      { at: now + 3, role: "assistant", kind: "activity", tool: { name: "mcp__computer__exec" } },
      { at: now + 4, role: "assistant", kind: "activity", tool: { name: "Starting this chat's engine." } },
      { at: now + 5, role: "assistant", kind: "text", text: "Sorry", turnSucceeded: false },
      { at: now - 10, role: "user", kind: "text", text: "too old" },
    ], "t1", now);
    expect(events.map((event) => event.line)).toEqual(["person: fix", "dog [claude-opus-5-5]: On it.", "notice: Starting this chat's engine.", "dog: Sorry [turn failed]"]);
  });

  it("lists failed and slow tool steps with who ran them and what came back", () => {
    const events = runEvents({ id: "run12345abc", threadId: "t1", startedAt: now, provider: "claudeAgent", state: "done", observation: "complete", failureCount: 1, activityCount: 3 }, [
      { kind: "tool", label: "mcp__agents__run_on_computer", actorId: "claude-task-1", state: "failed", startedAt: now + 1000, endedAt: now + 2000, input: { command: "ls ~/designarena" }, output: "Error: unauthorized" },
      { kind: "tool", label: "Bash", actorId: "parent", state: "done", startedAt: now, endedAt: now + 200_000, input: "sleep", output: "ok" },
      { kind: "tool", label: "Read", actorId: "parent", state: "done", startedAt: now, endedAt: now + 1000 },
      { kind: "message", label: "Message", state: "done", startedAt: now },
    ]);
    expect(events.map((event) => event.line)).toEqual([
      'helper mcp__agents__run_on_computer FAILED 1 s: {"command":"ls ~/designarena"} -> Error: unauthorized',
      "dog Bash slow 200 s: sleep -> ok",
      "run run12345 on claudeAgent ended done/complete with 1 failed steps of 3",
    ]);
  });

  it("reads the home log's own times and the box journal for this dog and the whole box", () => {
    expect(logEvents("2026-12-11T11:00:00.000Z 2026-12-11T11:00:00.000Z [pool] 13e1e9d2 lost its pool engine\nno time here\n2026-12-01T00:00:00.000Z old", now - 86_400_000)).toEqual([{ at: Date.parse("2026-12-11T11:00:00.000Z"), source: "home log", line: "[pool] 13e1e9d2 lost its pool engine" }]);
    expect(boxEvents([
      { at: "2026-12-10T18:15:31.000Z", kind: "found-stopped", line: "laterdog computers: [box] generation 3 had stopped without saving" },
      { at: "2026-12-10T18:16:00.000Z", kind: "restored", dog: "other", line: "restored other" },
      { at: "2026-12-10T18:16:05.000Z", kind: "restored", dog: "dog-a", line: "laterdog computers: [box] restored dog-a from the copy saved 2026-12-07" },
    ], "dog-a").map((event) => event.line)).toEqual(["generation 3 had stopped without saving", "restored dog-a from the copy saved 2026-12-07"]);
    expect(journalDays(Date.parse("2026-12-09T23:00:00Z"), now)).toEqual(["2026-12-09", "2026-12-10", "2026-12-11"]);
  });

  it("puts everything on one time line", () => {
    expect(timeline([{ at: now + 1000, source: "box", line: "b" }, { at: now, source: "chat", thread: "57810a5a-16ab", line: "a" }])).toEqual(["12-11 12:00:00  chat          57810a5a a", "12-11 12:00:01  box           b"]);
  });

  it("reads a home and a box journal into one report and names what it could not read", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const send = (status, body, type = "application/json") => { res.writeHead(status, { "content-type": type }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
      if (url.pathname === "/api/bots") return send(200, { bots: [{ id: "dog-a-id", name: "heloc", computer: "cloud", modelSelection: { instanceId: "claude", model: "claude-opus-5-5" }, tasks: [{ threadId: "t1", updatedAt: now }] }] });
      if (url.pathname === "/api/threads/t1/messages") return send(200, { messages: [{ at: now - 1000, role: "user", kind: "text", text: "fix" }] });
      if (url.pathname === "/api/threads/t1/runs") return send(200, { runs: [] });
      if (url.pathname === "/api/diagnostics") return send(500, { error: "down" });
      if (url.pathname === "/api/home-log") return send(200, "2026-12-11T11:59:00.000Z [engine] dog-a-id started\n", "text/plain");
      return send(404, {});
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const via = `http://127.0.0.1:${server.address().port}`;
    const cloud = {
      async list(prefix) { return prefix.includes("journal/2026-12-11") ? [{ key: `${prefix}2026-12-11T11:58:00.000Z-restored-dog-a-id.json` }] : prefix.includes("profiles/") ? [{ key: "box/registry/profiles/dog-a-id.tgz", size: 10, last_modified: "2026-12-11T06:00:00Z" }] : []; },
      async read() { return JSON.stringify({ at: "2026-12-11T11:58:00.000Z", kind: "restored", dog: "dog-a-id", line: "laterdog computers: [box] restored dog-a-id from the copy saved 2026-12-07" }); },
    };
    const lines = [];
    await run(["heloc", "--via", via, "--since", "1h"], { out: (line) => lines.push(line), now, cloud });
    expect(lines[0]).toBe("heloc dog-a-id  model claude-opus-5-5 on claude  computer cloud");
    expect(lines).toContain("saved copy profiles/dog-a-id.tgz  10 bytes  2026-12-11T06:00:00Z");
    expect(lines.some((line) => line.startsWith("not read: diagnostics t1: /api/diagnostics"))).toBe(true);
    expect(lines.slice(-3)).toEqual([
      "12-11 11:58:00  box           restored dog-a-id from the copy saved 2026-12-07",
      "12-11 11:59:00  home log      [engine] dog-a-id started",
      "12-11 11:59:59  chat          t1 person: fix",
    ]);
  });
});
