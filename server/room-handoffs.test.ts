import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RoomHandoffs, ROOM_HANDOFF_LIMITS, type RoomHandoff, type RoomHandoffHooks } from "./room-handoffs.ts";
import type { HandoffRunResult } from "./laterdog/long-work.ts";
import { UNANSWERED_TURN_FAILED } from "./laterdog/joined-requests.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import type { WireMessage } from "../shared/wire.ts";

const addr = (id: string) => ({ groupId: id, threadId: `${id}-thread`, botId: `${id}-bot` });
async function fixture(test: (engine: RoomHandoffs, hooks: RoomHandoffHooks, file: string) => Promise<void> | void, now: () => number = Date.now,
  limits: Partial<typeof ROOM_HANDOFF_LIMITS> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "room-handoff-unit-"));
  const hooks: RoomHandoffHooks = { validate: () => undefined, busy: () => false,
    run: vi.fn(async () => ({ ok: true, text: "done" })), report: vi.fn(), changed: () => {} };
  try { const file = join(dir, "requests.json"); await test(new RoomHandoffs(file, hooks, now, limits), hooks, file); }
  finally { await removeTempDir(dir); }
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

describe("addressed room request tree", () => {
  it("keeps an unanswered card Needs you after turn completion and restart, then resumes", () => fixture(async (engine, hooks, file) => {
    let waiting = true;
    hooks.needsYou = () => waiting;
    const child = engine.enqueue(addr("chief"), "turn", undefined, addr("kennel"), "login", "Sign in").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush(); engine.tick();
    expect(child.status).toBe("needs-you");
    expect(engine.queueOf(child.botId)).toContain(child);
    expect(hooks.report).toHaveBeenCalledWith(child, engine.nodes.get("turn"));
    const restored = new RoomHandoffs(file, hooks);
    expect(restored.nodes.get(child.id)?.status).toBe("needs-you");
    expect(restored.nodes.get("turn")?.status).toBe("waiting");
    const restarted = new RoomHandoffs(file, { ...hooks, longWork: () => false });
    restarted.tick();
    expect(restarted.nodes.get(child.id)?.status).toBe("needs-you");
    expect(restarted.nodes.get("turn")?.status).toBe("waiting");
    waiting = false;
    engine.tick(); await flush(); engine.tick();
    expect(child.status).toBe("completed");
    expect(hooks.run).toHaveBeenCalledTimes(2);
  }));
  it("leaves a handoff whose turn fails while later.dog stops to the next start, which records the restart, whichever comes first", () => fixture(async (engine, hooks, file) => {
    for (const ending of ["failed", "threw"] as const) {
      let stopping = false;
      let finish: () => void = () => {};
      hooks.stopping = () => stopping;
      hooks.run = vi.fn(() => new Promise<HandoffRunResult>((resolve, reject) => {
        finish = () => ending === "failed" ? resolve({ ok: false, text: "engine closed" }) : reject(new Error("engine closed"));
      }));
      const child = engine.enqueue({ botId: "chief", threadId: `chief-${ending}` }, `turn-${ending}`, undefined, { botId: "lead", threadId: `lead-${ending}` }, ending, "Build it").node;
      engine.tick(); await flush();
      expect(child.status).toBe("running");
      stopping = true;
      finish(); await flush(); await flush();
      expect(child.status).toBe("running");
      expect(child.endedBy).toBeUndefined();
      const restarted = new RoomHandoffs(file, { ...hooks, stopping: () => false }); restarted.tick();
      expect(restarted.nodes.get(child.id)?.endedBy).toBe("restart");
    }
  }));
  it("ends a handoff whose turn fails while later.dog keeps running as a problem", () => fixture(async (engine, hooks) => {
    hooks.stopping = () => false;
    hooks.run = vi.fn(async () => ({ ok: false, text: "engine closed" }));
    const child = engine.enqueue({ botId: "chief", threadId: "chief-chat" }, "turn", undefined, { botId: "lead", threadId: "lead-chat" }, "build", "Build it").node;
    engine.tick(); await flush(); await flush();
    expect(child.endedBy).toBe("problem");
  }));
  it("never leaves a handoff waiting with nothing under it: it resumes its dog instead", () => fixture(async (engine, hooks) => {
    const source = { botId: "chief", threadId: "chief-chat" };
    const child = engine.enqueue(source, "turn", undefined, { botId: "builder", threadId: "builder-chat" }, "build", "Build it").node;
    child.status = "waiting";
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledWith(child, true, expect.anything());
    expect(child.status).toBe("completed");
  }));
  it("starts one direct handoff per chat at a time even when the chat does not look busy yet", () => fixture(async (engine, hooks) => {
    let release: () => void = () => {};
    hooks.run = vi.fn(() => new Promise<HandoffRunResult>(resolve => { release = () => resolve({ ok: true, text: "done" }); }));
    const target = { botId: "builder", threadId: "builder-chat" };
    const first = engine.enqueue({ botId: "chief", threadId: "chief-chat" }, "turn-1", undefined, target, "one", "First").node;
    engine.tick(); await flush();
    const second = engine.enqueue({ botId: "scout", threadId: "scout-chat" }, "turn-2", undefined, target, "two", "Second").node;
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledTimes(1);
    expect([first.status, second.status]).toEqual(["running", "queued"]);
    release(); await flush(); engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledTimes(2);
    expect(second.status).toBe("running");
  }));
  it("reads every message already waiting for a chat in one digest turn and gives each sender the outcome", () => fixture(async (engine, hooks) => {
    let release: () => void = () => {};
    hooks.run = vi.fn(() => new Promise<HandoffRunResult>(resolve => { release = () => resolve({ ok: true, text: "all three handled" }); }));
    const lead = { botId: "lead", threadId: "lead-chat" };
    const senders = ["drawer", "speed", "cushion"].map(name => ({ botId: name, threadId: `${name}-chat` }));
    const letters = senders.map((sender, index) => engine.enqueue(sender, `turn-${index}`, undefined, lead, `r${index}`, `Report ${index}`, false, false, "", undefined, undefined, undefined, undefined, false, index === 1 ? "none" : "result").node);
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledTimes(1);
    expect(hooks.run).toHaveBeenCalledWith(letters[0], false, expect.anything());
    expect(letters.map(letter => letter.status)).toEqual(["running", "running", "running"]);
    expect(engine.folded(letters[0]!.id).map(letter => letter.id)).toEqual([letters[1]!.id, letters[2]!.id]);
    expect(engine.delivery(letters[2]!.id)).toBe("started");
    release(); await flush(); engine.tick(); await flush(); engine.tick();
    expect(hooks.run).toHaveBeenCalledTimes(1);
    expect(letters.map(letter => [letter.status, letter.result])).toEqual(Array(3).fill(["completed", "all three handled"]));
    for (const [index, letter] of letters.entries()) expect(hooks.report).toHaveBeenCalledWith(letter, engine.nodes.get(`turn-${index}`));
  }));
  it("ends every message read in a digest with that turn when the turn fails", () => fixture(async (engine, hooks) => {
    let finish: (result: HandoffRunResult) => void = () => {};
    hooks.run = vi.fn(() => new Promise<HandoffRunResult>(resolve => { finish = resolve; }));
    const lead = { botId: "lead", threadId: "lead-chat" };
    const a = engine.enqueue({ botId: "a", threadId: "a-chat" }, "turn-a", undefined, lead, "a", "From a").node;
    const b = engine.enqueue({ botId: "b", threadId: "b-chat" }, "turn-b", undefined, lead, "b", "From b").node;
    engine.tick(); await flush();
    expect(b.foldedInto).toBe(a.id);
    finish({ ok: false, text: "engine broke" }); await flush(); engine.tick(); await flush(); engine.tick();
    expect([a.status, b.status]).toEqual(["failed", "failed"]);
    expect(b.result).toBe(a.result);
  }));
  it("starts independent work before its author settles, but resumes only after settlement", () => fixture(async (engine, hooks) => {
    const source = { botId: "chief", threadId: "chief-chat" };
    const child = engine.enqueue(source, "turn", undefined, { botId: "builder", threadId: "builder-chat" }, "build", "Build it").node;
    engine.tick(); await flush(); engine.tick();
    expect(child.status).toBe("completed");
    expect(engine.nodes.get("turn")?.status).toBe("source");
    expect(hooks.run).toHaveBeenCalledTimes(1);
    engine.sourceSettled("turn", false);
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledTimes(2);
    expect(engine.nodes.get("turn")?.status).toBe("completed");
  }));
  it("names the person who drove the source as the requester of every running node in its tree, and keeps it across a reload", () => fixture(async (engine, hooks, file) => {
    const chief = { botId: "chief", threadId: "chief-chat" };
    const lead = { botId: "lead", threadId: "lead-chat" };
    const reviewer = { botId: "reviewer", threadId: "reviewer-chat" };
    const seen: Array<[string, string | undefined]> = [];
    hooks.run = vi.fn(async (node, resumed) => {
      seen.push([node.botId, engine.runningRequester(node.threadId)]);
      if (node.botId === lead.botId && !resumed) engine.enqueue(lead, "unused", node.id, reviewer, "review", "Verify it", false, false, "", undefined, "bob@example.test");
      return { ok: true, text: "done" };
    });
    engine.enqueue(chief, "turn", undefined, lead, "build", "Build it", false, false, "Build it", undefined, "ada@example.test");
    expect(engine.runningRequester(lead.threadId)).toBeUndefined();
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 8; i++) { engine.tick(); await flush(); }
    expect(seen).toEqual(expect.arrayContaining([["lead", "ada@example.test"], ["reviewer", "ada@example.test"]]));
    expect(engine.runningRequester(lead.threadId)).toBeUndefined();
    expect(new RoomHandoffs(file, hooks).nodes.get("turn")?.requestedBy).toBe("ada@example.test");
  }));
  it("hands on whose shared computers the sending turn could use with the work it sends, and keeps it across a reload", () => fixture((engine, hooks, file) => {
    const chief = { botId: "chief", threadId: "chief-chat" };
    const child = engine.enqueue(chief, "turn", undefined, { botId: "patch", threadId: "patch-chat" }, "fix", "Fix it",
      false, false, "", undefined, undefined, undefined, "cloud-home").node;
    expect(child.lender).toBe("cloud-home");
    expect(engine.nodes.get("turn")?.lender).toBe("cloud-home");
    expect(new RoomHandoffs(file, hooks).nodes.get("turn")?.lender).toBe("cloud-home");
    expect(engine.enqueue(chief, "turn", undefined, { botId: "scout", threadId: "scout-chat" }, "look", "Look").node.lender).toBeUndefined();
    expect(engine.nodes.get("turn")?.lender).toBeUndefined();
    expect(engine.enqueue(chief, "turn", undefined, { botId: "clerk", threadId: "clerk-chat" }, "file", "File it",
      false, false, "", undefined, undefined, undefined, "cloud-home").node.lender).toBe("cloud-home");
    expect(engine.nodes.get("turn")?.lender).toBeUndefined();
    expect(new RoomHandoffs(file, hooks).nodes.get(child.id)?.lender).toBe("cloud-home");
    expect(new RoomHandoffs(file, hooks).nodes.get("turn")?.lender).toBeUndefined();
  }));
  it.each(["cloud-home", null])("persists separate Mac authority without broadening owner authority: %s", macLender => fixture((engine, hooks, file) => {
    const chief = { botId: "chief", threadId: "chief-chat" };
    const child = engine.enqueue(chief, "turn", undefined, { botId: "patch", threadId: "patch-chat" }, "fix", "Fix it",
      false, false, "", undefined, undefined, undefined, undefined, false, "result", macLender).node;
    expect(child.lender).toBeUndefined();
    expect(child.macLender).toBe(macLender);
    const restored = new RoomHandoffs(file, hooks);
    expect(restored.nodes.get(child.id)?.lender).toBeUndefined();
    expect(restored.nodes.get(child.id)?.macLender).toBe(macLender);
    expect(restored.nodes.get("turn")?.macLender).toBe(macLender);
    engine.enqueue(chief, "turn", undefined, { botId: "scout", threadId: "scout-chat" }, "look", "Look",
      false, false, "", undefined, undefined, undefined, undefined, false, "result", null);
    expect(new RoomHandoffs(file, hooks).nodes.get("turn")?.macLender).toBeNull();
  }));
  it("keeps same-room work queued until the current speaker settles", () => fixture(async (engine, hooks) => {
    const child = engine.enqueue(addr("A"), "turn", undefined, { ...addr("A"), botId: "peer" }, "review", "Review it").node;
    engine.tick(); await flush();
    expect(child.status).toBe("queued");
    expect(hooks.run).not.toHaveBeenCalled();
    engine.sourceSettled("turn", true); engine.tick(); await flush();
    expect(child.status).toBe("completed");
  }));
  it("keeps the replying dog's results on the completed handoff across a restart", () => fixture(async (engine, hooks, file) => {
    const results = { files: [{ path: "report.md", change: "created" as const }], commands: 2, extra: "dropped" };
    hooks.run = vi.fn(async () => ({ ok: true, text: "Wrote the report", results }));
    const child = engine.enqueue(addr("chief"), "turn", undefined, addr("kennel"), "report", "Write the report").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush(); engine.tick();
    expect(child.status).toBe("completed");
    expect(child.results).toEqual(results);
    expect(new RoomHandoffs(file, hooks).nodes.get(child.id)?.results).toEqual({ files: [{ path: "report.md", change: "created" }], commands: 2 });
  }));
  it.each([false, true])("keeps accepted nested work when its lead fails (throws: %s)", throws => fixture(async (engine, hooks) => {
    const chief = { botId: "chief", threadId: "chief" };
    const lead = { botId: "lead", threadId: "lead" };
    hooks.run = vi.fn(async (node, resumed) => {
      if (node.botId === lead.botId && !resumed) {
        engine.enqueue(lead, "unused", node.id, { botId: "reviewer", threadId: "reviewer" }, "review", "Verify it");
        if (throws) throw new Error("Lead provider disconnected");
        return { ok: false, text: "Lead provider disconnected" };
      }
      return { ok: true, text: "Verified result" };
    });
    engine.enqueue(chief, "source", undefined, lead, "build", "Build it");
    engine.sourceSettled("source", true);
    for (let i = 0; i < 8; i++) { engine.tick(); await flush(); }
    expect([...engine.nodes.values()].every(node => node.status === "completed")).toBe(true);
    expect(hooks.run).toHaveBeenCalledTimes(4);
  }));
  it("treats group-less tasks as bounded work, deduplicates pinned threads and rejects direct or mixed cycles", () => fixture(engine => {
    const source = { botId: "clive", threadId: "clive-chat" };
    const target = { botId: "lead", threadId: "lead-task" };
    const first = engine.enqueue(source, "turn", undefined, target, "build", "Build CSV").node;
    expect(first.kind).toBe("work");
    expect(engine.enqueue(source, "turn", undefined, { ...target, threadId: "changed" }, "build", "Build CSV").node.threadId).toBe("lead-task");
    expect(engine.nodes.size).toBe(2);
    first.status = "running";
    expect(() => engine.enqueue(first, "unused", first.id, { ...source, threadId: "new-chat" }, "cycle", "repeat")).toThrow("ancestor");
    expect(() => engine.enqueue(first, "unused", first.id, { ...source, groupId: "room", threadId: "room-chat" }, "mixed", "repeat")).toThrow("ancestor");
    let parent = first;
    for (let depth = 2; depth <= ROOM_HANDOFF_LIMITS.depth; depth++) {
      parent.status = "running";
      parent = engine.enqueue(parent, "unused", parent.id, { botId: `bot-${depth}`, threadId: `task-${depth}` }, "next", "do work").node;
    }
    parent.status = "running";
    expect(() => engine.enqueue(parent, "unused", parent.id, { botId: "too-deep", threadId: "too-deep" }, "next", "do work")).toThrow("depth limit");
  }));
  it("cancels only the selected direct tree and records interruption without replay on restart", () => fixture((engine, hooks, file) => {
    const one = { botId: "clive", threadId: "one" };
    const two = { botId: "clive", threadId: "two" };
    engine.enqueue(one, "first", undefined, { botId: "lead", threadId: "lead-one" }, "work", "build");
    const other = engine.enqueue(two, "second", undefined, { botId: "lead", threadId: "lead-two" }, "work", "build").node;
    engine.cancelDirect("one");
    expect(engine.activeDirect("one")).toBe(false);
    expect(engine.activeDirect("two")).toBe(true);
    expect(other.status).toBe("queued");
    const restarted = new RoomHandoffs(file, hooks); restarted.tick();
    expect(restarted.nodes.get(other.id)?.status).toBe("failed");
    expect(restarted.nodes.get(other.id)?.result).toContain("restart");
    expect(hooks.run).not.toHaveBeenCalled();
  }));
  it("publishes only changed groups, including their final idle and cancelled states", () => fixture(async (engine, hooks) => {
    const updates: Array<{ id: string; active: boolean }[]> = [];
    hooks.changed = ids => updates.push([...ids].map(id => ({ id, active: [...engine.nodes.values()]
      .some(n => n.groupId === id && !["completed", "failed", "cancelled"].includes(n.status)) })));
    engine.enqueue(addr("Old"), "old", undefined, addr("History"), "work", "old work");
    engine.cancelRoom("Old");
    updates.length = 0;
    engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
    engine.tick(); updates.length = 0;
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 5; i++) { engine.tick(); await flush(); }
    expect(updates.flat().every(update => ["A", "B"].includes(update.id))).toBe(true);
    expect(updates.flat()).toContainEqual({ id: "A", active: false });
    expect(updates.flat()).toContainEqual({ id: "B", active: false });
    engine.enqueue(addr("C"), "cancel", undefined, addr("D"), "work", "cancel work");
    updates.length = 0; engine.cancelRoom("C");
    expect(updates.flat()).toEqual([{ id: "D", active: false }, { id: "C", active: false }]);
  }));
  it("splits responsibility between existing members who send their own downstream work and return to the chair", () => fixture(async (engine, hooks) => {
    const member = (id: string) => ({ ...addr("A"), botId: id });
    const order: string[] = [];
    hooks.run = async (node, resumed) => {
      order.push(`${node.botId}:${resumed}`);
      if (node.kind === "assignment" && !resumed) {
        engine.enqueue(member(node.botId), "unused", node.id, addr(node.botId === "engineer" ? "B" : "C"), "downstream", "concrete task");
      }
      return { ok: true, text: `${node.botId} done` };
    };
    engine.enqueue(addr("A"), "turn", undefined, member("engineer"), "engineering", "own engineering");
    engine.enqueue(addr("A"), "turn", undefined, member("sales"), "sales", "own sales");
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 12; i++) { engine.tick(); await flush(); }
    expect(engine.children("turn").map(n => n.botId)).toEqual(["engineer", "sales"]);
    expect(order).toContain("engineer:true"); expect(order).toContain("sales:true");
    expect(order.at(-1)).toBe("A-bot:true");
    expect([...engine.nodes.values()].every(n => n.status === "completed")).toBe(true);
  }));
  it("allows same-room consultation without a discussion ceremony, but refuses returning to an ancestor", () => fixture(engine => {
    const local = engine.enqueue(addr("A"), "turn", undefined, { ...addr("A"), botId: "owner" }, "own", "Review the plan").node;
    expect(local.kind).toBe("assignment");
    local.status = "running";
    expect(() => engine.enqueue(local, "unused", local.id, addr("A"), "loop", "task")).toThrow("ancestor");
  }));
  it("deduplicates retries and pins the destination thread", () => fixture(engine => {
    const first = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "csv", "build");
    const again = engine.enqueue(addr("A"), "turn", undefined, { ...addr("B"), threadId: "new-active" }, "csv", "build");
    expect(again.duplicate).toBe(true); expect(again.node.id).toBe(first.node.id); expect(again.node.threadId).toBe("B-thread");
  }));
  it("retains the original request while descendants work and bounds its stored length", () => fixture(engine => {
    engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build", false, false, "original request");
    expect(engine.nodes.get("turn")?.text).toBe("original request");
    engine.enqueue(addr("A"), "turn", undefined, addr("C"), "review", "check", false, false, "later brief");
    expect(engine.nodes.get("turn")?.text).toBe("original request");
    engine.enqueue(addr("X"), "other", undefined, addr("Y"), "work", "build", false, false, "x".repeat(20_000));
    expect(engine.nodes.get("other")?.text).toHaveLength(12_000);
  }));
  it("starts independent children immediately, then returns and resumes both ancestors", () => fixture(async (engine, hooks) => {
    const order: string[] = [];
    hooks.run = async (node, resumed) => {
      order.push(`${node.groupId}:${resumed}`);
      if (node.groupId === "B" && !resumed) engine.enqueue(addr("B"), "ignored", node.id, addr("C"), "implementation", "build CSV");
      return { ok: true, text: `${node.groupId} done` };
    };
    engine.enqueue(addr("A"), "turn", undefined, addr("B"), "develop", "build");
    engine.tick(); expect(order).toEqual(["B:false", "C:false"]);
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 12; i++) { engine.tick(); await flush(); }
    expect(order).toEqual(["B:false", "C:false", "B:true", "A:true"]);
    expect(engine.nodes.get("turn")?.status).toBe("completed");
    expect(hooks.report).toHaveBeenCalledTimes(2);
  }));
  it("rejects accidental acknowledgements as new work while allowing retries and explicit additional work", () => fixture(engine => {
    const completed = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "build", "build").node;
    completed.status = "completed";
    expect(engine.enqueue(addr("A"), "turn", undefined, addr("B"), "build", "build").duplicate).toBe(true);
    expect(() => engine.enqueue(addr("A"), "turn", undefined, addr("B"), "ack", "approved")).toThrow("already completed");
    expect(engine.enqueue(addr("A"), "turn", undefined, addr("B"), "fix", "Fix the missing boundary case", false, true).node.status).toBe("queued");
    const rerun = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "build", "build", false, true);
    expect(rerun.duplicate).toBe(false);
    expect(engine.enqueue(addr("A"), "turn", undefined, addr("B"), "build", "build", false, true)).toEqual({ node: rerun.node, duplicate: true });
  }));
  it("resumes the parent only after all sibling results have been delivered", () => fixture(async (engine, hooks) => {
    const delivered: string[] = [];
    let finishSlow!: (result: { ok: boolean; text: string }) => void;
    const resumed: string[][] = [];
    hooks.report = child => { delivered.push(child.groupId!); };
    hooks.run = async (node, resume) => {
      if (resume) resumed.push([...delivered]);
      if (node.groupId === "C") return new Promise(resolve => { finishSlow = resolve; });
      return { ok: true, text: `${node.groupId} done` };
    };
    engine.enqueue(addr("A"), "turn", undefined, addr("B"), "fast", "build");
    engine.enqueue(addr("A"), "turn", undefined, addr("C"), "slow", "check");
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(delivered).toEqual(["B"]); expect(resumed).toEqual([]);
    finishSlow({ ok: true, text: "C done" }); await flush();
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(resumed).toEqual([["B", "C"]]);
    expect(engine.nodes.get("turn")?.status).toBe("completed");
  }));
  it("blocks ancestor loops and forged parents", () => fixture(engine => {
    const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
    node.status = "running";
    expect(() => engine.enqueue(addr("B"), "t2", node.id, addr("A"), "loop", "again")).toThrow("ancestor");
    expect(() => engine.enqueue(addr("X"), "t2", node.id, addr("C"), "spoof", "again")).toThrow("speaker");
    expect(() => engine.enqueue(addr("B"), "t2", "missing", addr("C"), "missing", "again")).toThrow("no longer running");
  }));
  it("bounds fan-out and depth across the entire root", () => fixture(engine => {
    for (let i = 0; i < ROOM_HANDOFF_LIMITS.requests; i++) engine.enqueue(addr("A"), "turn", undefined, addr(`B${i}`), `work${i}`, "build");
    expect(() => engine.enqueue(addr("A"), "turn", undefined, addr("X"), "overflow", "build")).toThrow(`already sent ${ROOM_HANDOFF_LIMITS.requests} requests`);
    let source = addr("root2"); let parentId: string | undefined;
    for (let i = 0; i < ROOM_HANDOFF_LIMITS.depth; i++) {
      const { node } = engine.enqueue(source, "second-root", parentId, addr(`depth${i}`), "work", "build");
      node.status = "running"; source = addr(`depth${i}`); parentId = node.id;
    }
    expect(() => engine.enqueue(source, "second-root", parentId, addr("too-deep"), "work", "build")).toThrow("depth");
  }));
  it("retains accepted work when its source fails but never runs a revoked route", () => fixture(async (engine, hooks) => {
    engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
    engine.sourceSettled("turn", false); engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledTimes(1);
    const { node } = engine.enqueue(addr("C"), "turn2", undefined, addr("D"), "work", "build");
    engine.sourceSettled("turn2", true);
    hooks.validate = n => n.id === node.id ? "route revoked" : undefined;
    engine.tick(); await flush(); expect(node.status).toBe("failed"); expect(node.result).toContain("revoked");
  }));
  it("retains busy work and aborts an executing child when the source is stopped", () => fixture(async (engine, hooks) => {
    let aborted = false;
    hooks.busy = () => true;
    hooks.run = (_n, _r, signal) => new Promise(resolve => signal.addEventListener("abort", () => { aborted = true; resolve({ ok: false, text: "stopped" }); }));
    const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
    engine.sourceSettled("turn", true); engine.tick(); expect(node.status).toBe("queued");
    hooks.busy = () => false; engine.tick(); expect(node.status).toBe("running");
    engine.cancelRoom("A"); await flush(); expect(aborted).toBe(true); expect(node.status).toBe("cancelled");
  }));
  it("names the conversation waiting on a teammate's direct thread until that work settles", () => fixture(async (engine, hooks) => {
    const source = { botId: "clive", threadId: "clive-chat" };
    let finish!: (result: { ok: boolean; text: string }) => void;
    hooks.run = () => new Promise(resolve => { finish = resolve; });
    const node = engine.enqueue(source, "turn", undefined, { botId: "lead", threadId: "lead-task" }, "build", "Build the CSV export").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    expect(node.status).toBe("running");
    expect(engine.assignerOf("lead-task")).toMatchObject({ botId: "clive", threadId: "clive-chat" });
    expect(engine.assignerOf("clive-chat")).toBeUndefined();

    finish({ ok: true, text: "done" });
    await flush();
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(engine.assignerOf("lead-task")).toBeUndefined();
  }));
  it("stops a conversation without aborting the teammate already working, and drops only what had not started", () => fixture(async (engine, hooks) => {
    const source = { botId: "clive", threadId: "clive-chat" };
    const runs: Array<{ id: string; resumed: boolean }> = [];
    let finish!: (result: { ok: boolean; text: string }) => void;
    let aborted = false;
    hooks.busy = node => node.botId === "reviewer";
    hooks.run = (node, resumed, signal) => {
      runs.push({ id: node.id, resumed });
      return new Promise(resolve => {
        signal.addEventListener("abort", () => { aborted = true; });
        finish = resolve;
      });
    };
    const running = engine.enqueue(source, "turn", undefined, { botId: "lead", threadId: "lead-task" }, "build", "Build the CSV export").node;
    const queued = engine.enqueue(source, "turn", undefined, { botId: "reviewer", threadId: "reviewer-task" }, "review", "Review the CSV export").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    expect(running.status).toBe("running");
    expect(queued.status).toBe("queued");
    expect(engine.outstandingDirect("clive-chat").map(node => node.botId)).toEqual(["lead", "reviewer"]);

    const left = engine.stopAwaitingDirect("clive-chat");
    expect(left.map(node => node.id)).toEqual([running.id]);
    expect(aborted).toBe(false);
    expect(running.status).toBe("running");
    expect(queued.status).toBe("cancelled");
    expect(engine.nodes.get("turn")?.status).toBe("cancelled");
    expect(engine.activeDirect("clive-chat")).toBe(false);
    expect(engine.outstandingDirect("clive-chat").map(node => node.botId)).toEqual(["lead"]);

    finish({ ok: true, text: "CSV export delivered" });
    await flush();
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(running.status).toBe("completed");
    expect(running.result).toBe("CSV export delivered");
    expect((hooks.report as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0].id)).toContain(running.id);
    expect(runs.map(run => run.id)).toEqual([running.id]);
  }));
  it("records interruption on restart without replaying side effects and fails closed on corrupt storage", () => fixture((engine, hooks, file) => {
    const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
    const restarted = new RoomHandoffs(file, hooks); restarted.tick();
    expect(restarted.nodes.get(node.id)?.result).toContain("restart"); expect(hooks.run).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(file, "utf8")).every((n: { status: string }) => n.status === "failed")).toBe(true);
    writeFileSync(file, "{corrupt");
    expect(() => new RoomHandoffs(file, hooks).enqueue(addr("A"), "new", undefined, addr("B"), "work", "build")).toThrow("storage");
  }));
});

const MIN = 60_000;
const settle = async (engine: RoomHandoffs, times = 4) => { for (let i = 0; i < times; i++) { engine.tick(); await flush(); } };
type Finish = (result: { ok: boolean; text: string }) => void;

describe("room handoff idle budget", () => {
  it("keeps a tree alive for hours while its dog keeps showing activity, then says plainly that time ran out", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      let aborted = false;
      hooks.activity = () => ({ at: nowMs });
      hooks.run = (_node, _resumed, signal) => new Promise(resolve =>
        signal.addEventListener("abort", () => { aborted = true; resolve({ ok: false, text: "aborted" }); }));
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      for (nowMs = 10 * MIN; nowMs < 4 * 60 * MIN; nowMs += 10 * MIN) { engine.tick(); await flush(); expect(node.status).toBe("running"); }
      nowMs = 4 * 60 * MIN - 1_000; engine.tick(); await flush();
      expect(node.status).toBe("running");
      nowMs = 4 * 60 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("failed");
      expect(node.endedBy).toBe("capped");
      expect(node.result).toContain("Ran out of time after 4 hours.");
      expect(node.result).not.toMatch(/user|stopped by/i);
      expect(aborted).toBe(true);
    }, () => nowMs);
  });
  it("stops waiting once a running node has shown nothing for the idle window, and says so", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.activity = () => ({ at: 0 });
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = ROOM_HANDOFF_LIMITS.idleMs; engine.tick(); await flush();
      expect(node.status).toBe("running");
      nowMs = ROOM_HANDOFF_LIMITS.idleMs + 1; engine.tick(); await flush();
      expect(node.status).toBe("failed");
      expect(node.endedBy).toBe("idle");
      expect(node.result).toContain("Nothing moved for 20 minutes");
      expect(engine.nodes.get("turn")?.endedBy).toBe("idle");
    }, () => nowMs);
  });
  it("renews the idle window every time the dog shows activity", async () => {
    let nowMs = 0;
    let lastActivity = 0;
    await fixture(async (engine, hooks) => {
      hooks.activity = () => ({ at: lastActivity });
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 19 * MIN; lastActivity = nowMs; engine.tick(); await flush();
      nowMs = 38 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("running");
      nowMs = 39 * MIN + 1; engine.tick(); await flush();
      expect(node.status).toBe("failed");
      expect(node.endedBy).toBe("idle");
    }, () => nowMs);
  });
  it("never counts time spent waiting on the person as idle", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.activity = () => ({ at: 0, waiting: true });
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 3 * 60 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("running");
    }, () => nowMs);
  });
  it("trusts a running node it has no activity reading for, up to the hard cap", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 3 * 60 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("running");
    }, () => nowMs);
  });
  it("keeps queued work waiting for a busy teammate alive, then ends it as out of time at the hard cap", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.busy = () => true;
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      nowMs = 2 * 60 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("queued");
      expect(engine.nodes.get("turn")?.status).toBe("waiting");
      nowMs = 4 * 60 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("failed");
      expect(node.endedBy).toBe("capped");
      expect(node.result).toBe("Ran out of time after 4 hours.");
      expect(hooks.run).not.toHaveBeenCalled();
    }, () => nowMs);
  });
  it("refuses new work in plain words once too little time is left to use it", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 3 * 60 * MIN;
      expect(() => engine.enqueue(node, "follow", node.id, addr("C"), "work", "more")).not.toThrow();
      nowMs = 4 * 60 * MIN - 9 * MIN;
      expect(() => engine.enqueue(node, "follow", node.id, addr("D"), "work", "even more"))
        .toThrow(/Time is nearly up for this team task: 9 minutes left of 4 hours.*tell the person plainly/);
    }, () => nowMs);
  });
  it("lets a parent that only owes a synthesis finish past the cap, then completes the tree", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const finish: Record<string, Finish> = {};
      hooks.run = node => new Promise(resolve => { finish[node.key] = resolve; });
      engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      nowMs = 11 * MIN; engine.tick(); await flush();
      finish.work({ ok: true, text: "child done" }); await flush();
      hooks.busy = n => n.id === "turn";
      await settle(engine, 2);
      const parent = engine.nodes.get("turn")!;
      expect(parent.status).toBe("resume");
      nowMs = 27 * MIN; hooks.busy = () => false;
      engine.tick(); await flush();
      expect(parent.status).toBe("running");
      finish.root({ ok: true, text: "synthesized" }); await flush();
      engine.tick(); await flush();
      expect(parent.status).toBe("completed");
      expect(hooks.report).toHaveBeenCalled();
    }, () => nowMs, { minRunwayMs: 5 * MIN, hardCapMs: 15 * MIN });
  });
  it("still ends a true stall past the cap when the owed synthesis cannot run", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const finish: Record<string, Finish> = {};
      hooks.run = node => new Promise(resolve => { finish[node.key] = resolve; });
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      nowMs = 11 * MIN; engine.tick(); await flush();
      finish.work({ ok: true, text: "child done" }); await flush();
      hooks.busy = () => true;
      await settle(engine, 2);
      const parent = engine.nodes.get("turn")!;
      expect(parent.status).toBe("resume");
      nowMs = 27 * MIN; engine.tick(); await flush();
      expect(parent.status).toBe("failed");
      expect(parent.endedBy).toBe("capped");
      expect(parent.result).toContain("Ran out of time after 15 minutes.");
      expect(node.status).toBe("completed");
    }, () => nowMs, { minRunwayMs: 5 * MIN, hardCapMs: 15 * MIN });
  });
  it("bounds an in-flight synthesis past the cap to its minimum runway", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      let aborted = false;
      const finish: Record<string, Finish> = {};
      hooks.run = (node, _resumed, signal) => new Promise(resolve => {
        finish[node.key] = resolve;
        signal.addEventListener("abort", () => { aborted = true; resolve({ ok: false, text: "aborted" }); });
      });
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      nowMs = 13 * MIN; engine.tick(); await flush();
      finish.work({ ok: true, text: "child done" }); await flush();
      hooks.busy = n => n.id === "turn";
      await settle(engine, 2);
      const parent = engine.nodes.get("turn")!;
      expect(parent.status).toBe("resume");
      nowMs = 14 * MIN; hooks.busy = () => false;
      engine.tick(); await flush();
      expect(parent.status).toBe("running");
      nowMs = 16 * MIN; engine.tick(); await flush();
      expect(parent.status).toBe("running");
      expect(aborted).toBe(false);
      nowMs = 14 * MIN + 5 * MIN + 1_000; engine.tick(); await flush();
      expect(parent.status).toBe("failed");
      expect(aborted).toBe(true);
      expect(parent.endedBy).toBe("capped");
      expect(node.status).toBe("completed");
    }, () => nowMs, { minRunwayMs: 5 * MIN, hardCapMs: 15 * MIN });
  });
  it("persists the progress stamp and the ending, and reloads them", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks, file) => {
      const finish: Record<string, Finish> = {};
      hooks.run = node => new Promise(resolve => { finish[node.key] = resolve; });
      engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 40 * MIN; finish.work({ ok: true, text: "child done" }); await flush();
      await settle(engine, 2);
      const parent = engine.nodes.get("turn")!;
      expect(parent.status).toBe("running");
      nowMs = 42 * MIN; finish.root({ ok: true, text: "synthesized" }); await flush();
      engine.tick(); await flush();
      expect(parent.status).toBe("completed");
      const saved = JSON.parse(readFileSync(file, "utf8")) as Array<{ id: string; lastProgressAt?: number }>;
      expect(saved.find(n => n.id === "turn")?.lastProgressAt).toBe(42 * MIN);
      expect(new RoomHandoffs(file, hooks, () => nowMs).nodes.get("turn")?.lastProgressAt).toBe(42 * MIN);
    }, () => nowMs);
  });
});

describe("room handoff endings tell the truth", () => {
  const stopped = (engine: RoomHandoffs, thread: string) => [...engine.nodes.values()].filter(n => n.threadId === thread);
  it("says the person stopped it only when the person did", () => fixture(engine => {
    engine.enqueue(addr("Old"), "old", undefined, addr("History"), "work", "old work");
    engine.cancelRoom("Old");
    for (const n of engine.nodes.values()) {
      if (n.status === "cancelled") { expect(n.endedBy).toBe("person"); expect(n.result).toBe("The person stopped this work."); }
    }
    expect(engine.nodes.get("old")?.status).toBe("cancelled");
  }));
  it("labels an interruption, a deleted conversation and a restart as what they were", () => fixture((engine, hooks, file) => {
    const one = { botId: "clive", threadId: "one" };
    const two = { botId: "clive", threadId: "two" };
    const three = { botId: "clive", threadId: "three" };
    const a = engine.enqueue(one, "first", undefined, { botId: "lead", threadId: "lead-one" }, "work", "build").node;
    const b = engine.enqueue(two, "second", undefined, { botId: "lead", threadId: "lead-two" }, "work", "build").node;
    const c = engine.enqueue(three, "third", undefined, { botId: "lead", threadId: "lead-three" }, "work", "build").node;
    engine.cancelDirect("one", "deleted");
    expect(a.endedBy).toBe("deleted");
    expect(a.result).toBe("The conversation that asked for this was deleted.");
    engine.stopAwaitingDirect("two", "interrupted");
    expect(stopped(engine, "two").some(n => n.endedBy === "interrupted")).toBe(true);
    expect(engine.nodes.get("second")?.result).toBe("Interrupted before it finished.");
    expect(b.endedBy).toBe("interrupted");
    expect(b.result).toBe("Interrupted before it started.");
    const restarted = new RoomHandoffs(file, hooks);
    expect(restarted.nodes.get(c.id)?.endedBy).toBe("restart");
    expect(restarted.nodes.get(c.id)?.result).toContain("restarted");
    expect(restarted.nodes.get(c.id)?.result).not.toMatch(/user/i);
  }));
  it("stops a person-stopped teammate that never started as stopped before it started", () => fixture(engine => {
    const { node } = engine.enqueue({ botId: "clive", threadId: "one" }, "turn", undefined, { botId: "lead", threadId: "lead" }, "work", "build");
    engine.sourceSettled("turn", true);
    engine.nodes.get("turn")!.status = "running";
    engine.stopAwaitingDirect("one");
    expect(node.status).toBe("cancelled");
    expect(node.endedBy).toBe("person");
    expect(node.result).toBe("The person stopped this before it started.");
  }));
  it("ends queued work whose originating request has ended as never started, not stopped", () => fixture(engine => {
    const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
    engine.nodes.get("turn")!.status = "completed";
    engine.tick();
    expect(node.status).toBe("cancelled");
    expect(node.endedBy).toBe("origin");
  }));
});

describe("room handoff continue", () => {
  async function timedOut(engine: RoomHandoffs, hooks: RoomHandoffHooks, setNow: (ms: number) => void) {
    const finish: Record<string, Finish> = {};
    hooks.run = node => new Promise(resolve => { finish[node.key] = resolve; });
    const source = { botId: "chief", threadId: "chief-chat" };
    const done = engine.enqueue(source, "turn", undefined, { botId: "scout", threadId: "scout-work" }, "scout", "Find the files").node;
    const slow = engine.enqueue(source, "turn", undefined, { botId: "builder", threadId: "builder-work" }, "builder", "Build it").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    finish.scout({ ok: true, text: "Found them" }); await flush();
    setNow(ROOM_HANDOFF_LIMITS.hardCapMs); engine.tick(); await flush();
    return { done, slow, source };
  }
  it("offers Continue once when a tree ends for time, and not for a person's stop", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const closed = vi.fn(); hooks.closed = closed;
      const { slow } = await timedOut(engine, hooks, ms => { nowMs = ms; });
      expect(slow.endedBy).toBe("capped");
      engine.tick(); engine.tick();
      expect(closed).toHaveBeenCalledTimes(1);
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ id: "turn", endedBy: "capped" }), "capped");
      engine.enqueue(addr("Z"), "stop", undefined, addr("Y"), "work", "build");
      engine.cancelRoom("Z");
      engine.tick();
      expect(closed).toHaveBeenCalledTimes(1);
      expect(engine.continuable("stop")).toBe(false);
    }, () => nowMs);
  });
  it.each(["cloud-home", null])("resumes the same work with its separate Mac authority: %s", async macLender => {
    let nowMs = 0;
    await fixture(async (engine, hooks, file) => {
      const { slow, done, source } = await timedOut(engine, hooks, ms => { nowMs = ms; });
      expect(engine.continuable("turn")).toBe(true);
      hooks.run = vi.fn(async node => ({ ok: true, text: `${node.key} finished` }));
      nowMs += MIN;
      slow.lender = "cloud-home";
      slow.macLender = macLender;
      engine.nodes.get("turn")!.lender = "cloud-home";
      engine.nodes.get("turn")!.macLender = macLender;
      const result = engine.continueTree("turn");
      expect(result).toMatchObject({ resent: 1, kept: 1 });
      const root = engine.nodes.get(result.rootId)!;
      expect(root).toMatchObject({ botId: "chief", threadId: "chief-chat", text: engine.nodes.get("turn")!.text, lender: "cloud-home" });
      const copies = engine.children(root.id);
      expect(copies.map(n => [n.key, n.status])).toEqual(expect.arrayContaining([["scout", "completed"], ["builder", "queued"]]));
      const again = copies.find(n => n.key === "builder")!;
      expect(again.threadId).toBe(slow.threadId);
      expect(again.text).toContain("Build it");
      expect(again.text).toContain("Continuing");
      expect(again.lender).toBe("cloud-home");
      expect(again.macLender).toBe(macLender);
      expect(root.macLender).toBe(macLender);
      expect(new RoomHandoffs(file, hooks).nodes.get(again.id)?.macLender).toBe(macLender);
      expect(copies.find(n => n.key === "scout")?.result).toBe(done.result);
      expect(engine.nodes.get("turn")?.continuedAs).toBe(root.id);
      expect(engine.continuable("turn")).toBe(false);
      expect(() => engine.continueTree("turn")).toThrow("already continued");
      await settle(engine, 8);
      expect(engine.nodes.get(result.rootId)?.status).toBe("completed");
      expect(hooks.run).toHaveBeenCalledWith(expect.objectContaining({ key: "builder" }), false, expect.anything());
      expect(hooks.run).toHaveBeenCalledWith(expect.objectContaining({ id: result.rootId }), true, expect.anything());
      expect(source.botId).toBe("chief");
    }, () => nowMs);
  });
  it("refuses to continue work that was not cut short by time", () => fixture(engine => {
    engine.enqueue(addr("Q"), "turn", undefined, addr("R"), "work", "build");
    engine.cancelRoom("Q");
    expect(() => engine.continueTree("turn")).toThrow("Nothing is waiting");
    expect(() => engine.continueTree("missing")).toThrow("no such work");
  }));
  it("leaves the old tree untouched when a continuation cannot be queued", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      await timedOut(engine, hooks, ms => { nowMs = ms; });
      const before = engine.nodes.size;
      hooks.validate = () => "A teammate is no longer reachable";
      expect(() => engine.continueTree("turn")).toThrow("no longer reachable");
      expect(engine.nodes.size).toBe(before);
      expect(engine.nodes.get("turn")?.continuedAs).toBeUndefined();
    }, () => nowMs);
  });
});

describe("room handoff time-out digest", () => {
  it("carries a bounded digest of settled children when time runs out", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const finish: Record<string, Finish> = {};
      hooks.run = node => new Promise(resolve => { finish[node.key] = resolve; });
      hooks.busy = n => n.id === "turn";
      engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.enqueue(addr("A"), "turn", undefined, addr("C"), "more", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 5 * MIN;
      finish.work({ ok: true, text: "alpha result TAIL-END" });
      finish.more({ ok: true, text: "beta result TAIL-END" }); await flush();
      await settle(engine, 2);
      const parent = engine.nodes.get("turn")!;
      expect(parent.status).toBe("resume");
      nowMs = 51 * MIN; engine.tick(); await flush();
      expect(parent.status).toBe("failed");
      expect(parent.result).toContain("Ran out of time after 45 minutes.");
      expect(parent.result).toContain("work [completed] alpha result TAIL-END");
      expect(parent.result).toContain("more [completed] beta result TAIL-END");
      expect(parent.result.length).toBeLessThan(5000);
    }, () => nowMs, { hardCapMs: 45 * MIN });
  });
  it("elides digest entries beyond the budget", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const finish: Record<string, Finish> = {};
      hooks.run = node => new Promise(resolve => { finish[node.key] = resolve; });
      hooks.busy = n => n.id === "turn";
      for (let i = 0; i < 12; i++) engine.enqueue(addr("A"), "turn", undefined, addr(`B${i}`), `work${i}`, "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 5 * MIN;
      for (let i = 0; i < 12; i++) finish[`work${i}`]({ ok: true, text: "x".repeat(2048) });
      await flush();
      await settle(engine, 2);
      const parent = engine.nodes.get("turn")!;
      expect(parent.status).toBe("resume");
      nowMs = 51 * MIN; engine.tick(); await flush();
      expect(parent.status).toBe("failed");
      expect(parent.result).toContain("Ran out of time after 45 minutes.");
      expect(parent.result).toContain("elided)");
      expect(parent.result.length).toBeLessThan(5000);
    }, () => nowMs, { hardCapMs: 45 * MIN });
  });
  it("adds no digest when nothing settled", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "work", "build");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 46 * MIN; engine.tick(); await flush();
      expect(node.status).toBe("failed");
      expect(node.result).toBe("Ran out of time after 45 minutes.");
    }, () => nowMs, { hardCapMs: 45 * MIN });
  });
});


describe("shared room request display", () => {
  it("shares one identity across one call's recipients, before and after dispatch and restart", () => fixture(async (engine, hooks, file) => {
    const source = addr("A");
    const one = engine.enqueue(source, "turn", undefined, addr("B"), "work:b", "Review", false, false, "", "work").node;
    const two = engine.enqueue(source, "turn", undefined, { ...addr("B"), botId: "c" }, "work:c", "Review", false, false, "", "work").node;
    expect(engine.sharedRequest(one)).toEqual({ id: one.id, botIds: [one.botId, two.botId] });
    expect(engine.sharedRequest(two)).toEqual(engine.sharedRequest(one));
    engine.tick();
    expect(one.status).toBe("running");
    expect(one.startedAt).toBeDefined();
    await flush();
    expect(one.status).toBe("completed");
    expect(one.executions).toBe(0);
    expect(engine.enqueue(source, "turn", undefined, addr("B"), "work:b", "Review", false, false, "", "work").duplicate).toBe(true);
    const restarted = new RoomHandoffs(file, hooks);
    expect(restarted.sharedRequest(restarted.nodes.get(two.id)!)).toEqual(engine.sharedRequest(two));
    expect(restarted.sharedRequest(restarted.nodes.get(one.id)!)).toEqual({ id: one.id, botIds: [one.botId, two.botId] });
  }));
  it("does not merge different requests, conversations, senders or direct assignments", () => fixture(engine => {
    const a = engine.enqueue(addr("A"), "turn", undefined, addr("B"), "one:b", "Review", false, false, "", "one").node;
    const b = engine.enqueue(addr("A"), "turn", undefined, { ...addr("B"), botId: "c" }, "two:c", "Review", false, false, "", "two").node;
    const c = engine.enqueue(addr("A"), "other-turn", undefined, addr("B"), "one:b", "Review", false, false, "", "one").node;
    const d = engine.enqueue(addr("A"), "turn", undefined, addr("D"), "one:d", "Review", false, false, "", "one").node;
    const direct = engine.enqueue(addr("A"), "turn", undefined, { botId: "direct", threadId: "direct" }, "one:direct", "Review").node;
    for (const node of [a,b,c,d,direct]) expect(engine.sharedRequest(node)).toEqual({ id: node.id, botIds: [node.botId] });
  }));
});

describe("long work for the owner's auto dogs", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const builder = { botId: "builder", threadId: "builder-work" };
  const scout = { botId: "scout", threadId: "scout-work" };

  it("never stops a long team task for time while its dogs keep making progress, even past a day", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const closed = vi.fn();
      hooks.longWork = () => true;
      hooks.closed = closed;
      hooks.activity = () => ({ at: nowMs });
      hooks.run = () => new Promise(() => {});
      const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
      engine.sourceSettled("turn", true);
      for (nowMs = 10 * MIN; nowMs <= 30 * 60 * MIN; nowMs += 10 * MIN) { engine.tick(); await flush(); expect(node.status).toBe("running"); }
      expect(() => engine.enqueue(builder, "turn", node.id, scout, "scout", "Find it")).not.toThrow();
      expect(closed).not.toHaveBeenCalled();
    }, () => nowMs);
  });

  it("never waits for Continue: a tree where nothing moved picks itself back up", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      const closed = vi.fn();
      const continued = vi.fn();
      const runs: Array<{ key: string; text: string }> = [];
      hooks.longWork = () => true;
      hooks.closed = closed;
      hooks.continued = continued;
      hooks.activity = () => ({ at: 0 });
      hooks.run = (node, resumed) => {
        runs.push({ key: node.key, text: node.text });
        return resumed || node.text.includes("Continuing") ? Promise.resolve({ ok: true, text: `${node.key} done` }) : new Promise(() => {});
      };
      const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = ROOM_HANDOFF_LIMITS.idleMs + 1; engine.tick(); await flush();
      expect(node.endedBy).toBe("idle");
      const old = engine.nodes.get("turn")!;
      expect(old.continuedAs).toBeDefined();
      expect(continued).toHaveBeenCalledWith(expect.objectContaining({ id: "turn" }),
        expect.objectContaining({ id: old.continuedAs, firstCreatedAt: 0 }), "idle");
      hooks.activity = () => ({ at: nowMs });
      await settle(engine, 8);
      expect(engine.nodes.get(old.continuedAs!)?.status).toBe("completed");
      expect(runs.filter(run => run.key === "build").map(run => run.text.includes("Continuing"))).toEqual([false, true]);
      expect(closed).not.toHaveBeenCalled();
    }, () => nowMs);
  });

  it("keeps the 4-hour cap and the Continue offer when any dog in the tree is not the owner's auto dog", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      let reason: unknown;
      const closed = vi.fn();
      hooks.longWork = node => node.botId !== "scout";
      hooks.closed = closed;
      hooks.activity = () => ({ at: nowMs });
      hooks.run = (_node, _resumed, signal) => new Promise(resolve =>
        signal.addEventListener("abort", () => { reason = signal.reason; resolve({ ok: false, text: "aborted" }); }));
      const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
      engine.enqueue(chief, "turn", undefined, scout, "scout", "Find it");
      engine.sourceSettled("turn", true);
      nowMs = 4 * 60 * MIN - 1_000; engine.tick(); await flush();
      expect(node.status).toBe("running");
      nowMs = 4 * 60 * MIN; engine.tick(); await flush();
      expect(node).toMatchObject({ status: "failed", endedBy: "capped" });
      expect(reason).toBe("capped");
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ id: "turn" }), "capped");
      expect(engine.continuable("turn")).toBe(true);
    }, () => nowMs);
  });

  it("tries a timed-out turn once more with a note, and names a second timeout as running out of time", () => fixture(async (engine, hooks) => {
    const seen: Array<boolean | undefined> = [];
    hooks.run = vi.fn(async (node, resumed) => {
      if (resumed) return { ok: true, text: "reviewed" };
      seen.push(node.retried);
      return { ok: false, text: "Builder's turn ran out of time.", timedOut: true };
    });
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    engine.sourceSettled("turn", true);
    await settle(engine, 8);
    expect(seen).toEqual([undefined, true]);
    expect(node).toMatchObject({ status: "failed", endedBy: "timeout" });
    expect(node.result).toBe("Builder's turn ran out of time. It was tried again and ran out of time again.");
    expect(node.result).not.toMatch(/user|stopped by/i);
    expect(hooks.report).toHaveBeenCalledWith(expect.objectContaining({ id: node.id, endedBy: "timeout" }), expect.anything());
  }));

  it("finishes normally when the retry of a timed-out turn succeeds", () => fixture(async (engine, hooks) => {
    let calls = 0;
    hooks.run = vi.fn(async (_node, resumed) => {
      if (resumed) return { ok: true, text: "reviewed" };
      calls++;
      return calls === 1 ? { ok: false, text: "timed out", timedOut: true } : { ok: true, text: "built" };
    });
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    engine.sourceSettled("turn", true);
    await settle(engine, 8);
    expect(node).toMatchObject({ status: "completed", result: "built" });
    expect(calls).toBe(2);
    expect(engine.nodes.get("turn")?.status).toBe("completed");
  }));

  it("still ends a plain failure at once, without a retry", () => fixture(async (engine, hooks) => {
    hooks.run = vi.fn(async (_node, resumed) => resumed ? { ok: true, text: "reviewed" } : { ok: false, text: "Provider refused" });
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    engine.sourceSettled("turn", true);
    await settle(engine, 6);
    expect(node).toMatchObject({ status: "failed", endedBy: "problem", result: "Provider refused" });
    expect((hooks.run as ReturnType<typeof vi.fn>).mock.calls.filter(call => call[0].id === node.id)).toHaveLength(1);
  }));

  it("picks the owner's auto work back up after a restart without posting anything about it", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    hooks.busy = node => node.botId === "scout";
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    const waiting = engine.enqueue(chief, "turn", undefined, scout, "scout", "Find it").node;
    engine.tick(); await flush();
    expect(node.status).toBe("running");
    expect(waiting.status).toBe("queued");
    const runs: Array<{ key: string; restarted?: boolean; resumed: boolean }> = [];
    const told = new Set<string>();
    const after: RoomHandoffHooks = {
      ...hooks, busy: () => false, longWork: () => true,
      run: vi.fn(async (n, resumed) => { runs.push({ key: n.key, restarted: n.restarted, resumed }); if (n.cutMidTurn) told.add(n.key); return { ok: true, text: `${n.key} done` }; }),
    };
    const restarted = new RoomHandoffs(file, after);
    expect(restarted.nodes.get(node.id)?.status).toBe("running");
    restarted.settleAfterRestart();
    expect([builder, scout, chief].map(address => restarted.resumesItself(address.threadId))).toEqual([true, false, true]);
    await settle(restarted, 8);
    expect([builder, scout, chief].map(address => restarted.resumesItself(address.threadId))).toEqual([false, false, false]);
    expect(runs).toEqual(expect.arrayContaining([
      { key: "build", restarted: true, resumed: false },
      { key: "scout", restarted: undefined, resumed: false },
      { key: "root", restarted: undefined, resumed: true },
    ]));
    expect(restarted.nodes.get(node.id)).toMatchObject({ status: "completed", restarted: undefined });
    expect(restarted.nodes.get("turn")?.status).toBe("completed");
    expect([...told]).toEqual(["root"]);
  }));

  it("does not replay anyone else's work after a restart, and reports it to the coordinator as before", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    const other = engine.enqueue(chief, "turn", undefined, scout, "scout", "Find it").node;
    engine.tick(); await flush();
    const after: RoomHandoffHooks = { ...hooks, longWork: () => false, report: vi.fn(), run: vi.fn() };
    const restarted = new RoomHandoffs(file, after);
    await settle(restarted, 4);
    for (const id of [node.id, other.id, "turn"]) expect(restarted.nodes.get(id)).toMatchObject({ status: "failed", endedBy: "restart" });
    expect(after.run).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(file, "utf8")).every((n: { status: string }) => n.status === "failed")).toBe(true);
  }));

  it("finishes anyone's team task that a release cut, and only what a release cut", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    hooks.busy = node => node.botId === "scout";
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    const waiting = engine.enqueue(chief, "turn", undefined, scout, "scout", "Find it").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    engine.markPlannedStop();
    const after: RoomHandoffHooks = { ...hooks, busy: () => false, longWork: () => false, resumable: () => true, report: vi.fn(),
      run: vi.fn(async (n) => ({ ok: true, text: `${n.key} done` })) };
    const restarted = new RoomHandoffs(file, after);
    restarted.settleAfterRestart();
    expect(restarted.nodes.get(node.id)).toMatchObject({ status: "queued", restarted: true });
    expect(restarted.nodes.get(waiting.id)?.status).toBe("queued");
    expect(restarted.nodes.get("turn")?.status).toBe("waiting");
    expect([...restarted.nodes.values()].filter(n => n.cutByStop)).toEqual([]);
    await settle(restarted, 8);
    for (const id of [node.id, waiting.id, "turn"]) expect(restarted.nodes.get(id)?.status).toBe("completed");
  }));

  it("still ends the team task a release cut when it is a routine's or not the owner's", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it", false, false, "", undefined, undefined, "routine-run");
    const guest = engine.enqueue(chief, "guest-turn", undefined, scout, "scout", "Find it").node;
    engine.tick(); await flush();
    engine.markPlannedStop();
    const after: RoomHandoffHooks = { ...hooks, longWork: () => false, resumable: n => n.rootId === "turn", report: vi.fn(), run: vi.fn() };
    const restarted = new RoomHandoffs(file, after);
    restarted.settleAfterRestart();
    for (const id of [node.id, guest.id, "turn", "guest-turn"]) expect(restarted.nodes.get(id)).toMatchObject({ status: "failed", endedBy: "restart" });
    expect(after.run).not.toHaveBeenCalled();
  }));

  it("remembers, for this start only, which channel turns the restart ended for good", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    hooks.busy = node => node.botId === "scout-bot";
    const builderRoom = { groupId: "room", threadId: "room-thread", botId: "builder-bot" };
    const scoutRoom = { groupId: "room", threadId: "room-thread", botId: "scout-bot" };
    engine.enqueue(chief, "turn", undefined, builderRoom, "build", "Build it");
    engine.enqueue(chief, "turn", undefined, scoutRoom, "scout", "Find it");
    engine.tick(); await flush();
    const after: RoomHandoffHooks = { ...hooks, longWork: () => false, report: vi.fn(), run: vi.fn() };
    const restarted = new RoomHandoffs(file, after);
    restarted.settleAfterRestart();
    expect(["builder-bot", "scout-bot"].map(botId => restarted.lostAtStart("room", "room-thread", botId))).toEqual([true, false]);
    const later = new RoomHandoffs(file, after);
    later.settleAfterRestart();
    expect(later.lostAtStart("room", "room-thread", "builder-bot")).toBe(false);
  }));

  it("leaves the cut notice to the channel when nothing else will report on the dog that had resumed there", () => fixture(async (engine, hooks, file) => {
    const room = addr("room");
    hooks.run = vi.fn(n => n.id === "turn" ? new Promise<HandoffRunResult>(() => {}) : Promise.resolve({ ok: true, text: "done" }));
    engine.enqueue(room, "turn", undefined, { botId: "builder", threadId: "builder-chat" }, "build", "Build it");
    engine.sourceSettled("turn", true);
    await settle(engine, 6);
    expect(engine.nodes.get("turn")?.status).toBe("running");
    expect(engine.children("turn").map(n => [n.status, n.reported])).toEqual([["completed", true]]);
    const restarted = new RoomHandoffs(file, { ...hooks, longWork: () => false, report: vi.fn(), run: vi.fn() });
    restarted.settleAfterRestart();
    expect(restarted.nodes.get("turn")?.status).toBe("failed");
    expect(restarted.lostAtStart(room.groupId, room.threadId, room.botId)).toBe(false);
  }));

  it("ends a routine's work with its run on restart, even when it would otherwise be picked back up", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    const { node } = engine.enqueue(chief, "turn", undefined, builder, "build", "Build it", false, false, "", undefined, undefined, "routine-run");
    const later = engine.enqueue(chief, "turn", undefined, scout, "scout", "Find it", false, false, "", undefined, undefined, "other-run").node;
    engine.tick(); await flush();
    expect(engine.nodes.get("turn")?.routineRunId).toBe("routine-run");
    const owner = engine.enqueue(scout, "owner-turn", undefined, builder, "owner", "Check it").node;
    const after: RoomHandoffHooks = { ...hooks, busy: () => false, longWork: () => true, report: vi.fn(),
      run: vi.fn(async (n) => ({ ok: true, text: `${n.key} done` })) };
    const restarted = new RoomHandoffs(file, after);
    await settle(restarted, 8);
    for (const id of [node.id, later.id, "turn"]) expect(restarted.nodes.get(id)).toMatchObject({ status: "failed", endedBy: "restart" });
    expect(restarted.nodes.get(owner.id)?.status).toBe("completed");
    expect(after.run).not.toHaveBeenCalledWith(expect.objectContaining({ rootId: "turn" }), expect.anything(), expect.anything());
  }));
});

describe("the teammate request a restart cut off", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const lead = { botId: "lead", threadId: "lead-chat" };
  const patch = { botId: "patch", threadId: "patch-chat" };
  const scout = { botId: "scout", threadId: "scout-chat" };

  it("says when its turn began, for one served in its own turn and not one given into another turn", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    hooks.busy = (node) => node.botId !== "lead";
    const own = engine.enqueue(chief, "turn", undefined, lead, "build", "Build it").node;
    const joined = engine.enqueue(chief, "turn", undefined, patch, "tag", "Tag it").node;
    const waiting = engine.enqueue(chief, "turn", undefined, scout, "check", "Check it").node;
    engine.joinRunning(joined.id, () => new Promise(() => {}));
    engine.tick(); await flush();
    expect([own.status, joined.status, waiting.status]).toEqual(["running", "running", "queued"]);
    expect(engine.errandSince(lead.threadId)).toBeUndefined();
    for (const long of [true, false]) {
      writeFileSync(`${file}.${long}`, readFileSync(file));
      const reloaded = new RoomHandoffs(`${file}.${long}`, { ...hooks, longWork: () => long });
      reloaded.settleAfterRestart();
      expect(reloaded.nodes.get(own.id)?.status).not.toBe("running");
      expect([lead, patch, scout, chief].map((address) => reloaded.errandSince(address.threadId))).toEqual([own.startedAt, undefined, undefined, undefined]);
    }
  }));
});

describe("the chat whose own turn a restart cut", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const builder = { botId: "builder", threadId: "builder-chat" };
  const scout = { botId: "scout", threadId: "scout-chat" };
  const lead = { botId: "lead", threadId: "lead-chat" };
  const resumed = (hooks: RoomHandoffHooks): RoomHandoffHooks => ({ ...hooks, busy: () => true, longWork: () => true, stopping: () => false });

  it("is not one that only has a request waiting, an older handoff, or a request that joined the person's turn", async () => {
    let nowMs = 1_000;
    await fixture(async (engine, hooks, file) => {
      hooks.run = () => new Promise(() => {});
      hooks.busy = node => node.botId !== "builder";
      engine.enqueue(chief, "older", undefined, builder, "build", "Build it");
      engine.enqueue(chief, "older", undefined, scout, "scout", "Find it");
      engine.sourceSettled("older", true);
      const joined = engine.enqueue({ botId: "other", threadId: "other-chat" }, "asking", undefined, lead, "check", "Check it").node;
      engine.sourceSettled("asking", true);
      expect(engine.joinRunning(joined.id, () => new Promise(() => {}))).toBe(true);
      engine.tick(); await flush();
      const since = 2_000;
      nowMs = 3_000;
      const restarted = new RoomHandoffs(file, resumed(hooks), () => nowMs);
      restarted.settleAfterRestart();
      expect([builder, scout, chief, lead].map(address => restarted.resumesItself(address.threadId, since))).toEqual([true, false, false, false]);
    }, () => nowMs);
  });

  it("is not claimed for a newer turn by a request an earlier restart cut and has not run yet", async () => {
    let nowMs = 1_000;
    await fixture(async (engine, hooks, file) => {
      hooks.run = () => new Promise(() => {});
      engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      nowMs = 3_000;
      new RoomHandoffs(file, resumed(hooks), () => nowMs).settleAfterRestart();
      nowMs = 5_000;
      const again = new RoomHandoffs(file, resumed(hooks), () => nowMs);
      again.settleAfterRestart();
      expect(again.resumesItself(builder.threadId, 2_000)).toBe(true);
      expect(again.resumesItself(builder.threadId, 4_000)).toBe(false);
    }, () => nowMs);
  });

  it("is one that had handed work on and was still running when the stop interrupted it", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    hooks.stopping = () => true;
    engine.enqueue(chief, "turn", undefined, builder, "build", "Build it");
    engine.tick(); await flush();
    engine.sourceSettled("turn", false);
    expect(engine.nodes.get("turn")?.status).toBe("source");
    const restarted = new RoomHandoffs(file, resumed(hooks));
    restarted.settleAfterRestart();
    expect(restarted.nodes.get("turn")).toMatchObject({ status: "waiting", cutMidTurn: true });
    expect(restarted.resumesItself(chief.threadId)).toBe(true);
  }));

  it("in a channel is the dog whose own reply was cut, not one with a request still behind it", () => fixture(async (engine, hooks, file) => {
    hooks.run = () => new Promise(() => {});
    hooks.busy = node => node.botId === "scout-bot";
    const chiefRoom = addr("room");
    const builderRoom = { groupId: "room", threadId: "room-thread", botId: "builder-bot" };
    const scoutRoom = { groupId: "room", threadId: "room-thread", botId: "scout-bot" };
    engine.enqueue(chiefRoom, "turn", undefined, builderRoom, "build", "Build it");
    engine.enqueue(chiefRoom, "turn", undefined, scoutRoom, "scout", "Find it");
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    const restarted = new RoomHandoffs(file, resumed(hooks));
    restarted.settleAfterRestart();
    expect(["builder-bot", "scout-bot"].map(botId => restarted.runsAgain("room", "room-thread", botId))).toEqual([true, false]);
  }));
});

describe("managing a dog's queue for the owner", () => {
  const patch = { botId: "patch", threadId: "patch-chat" };
  const clover = { botId: "clover", threadId: "clover-chat" };
  const task = { botId: "task", threadId: "task-chat" };
  let clock = 1_000;
  const now = () => clock++;
  const busyPatch = (hooks: RoomHandoffHooks, busy: { on: boolean }) => { hooks.busy = (n) => n.botId === "patch" && busy.on; };

  it("lists the running request first, then the queued ones in the order they will run", () => fixture(async (engine, hooks) => {
    const busy = { on: false };
    busyPatch(hooks, busy);
    hooks.run = vi.fn(() => new Promise<HandoffRunResult>(() => {}));
    const first = engine.enqueue(clover, "c1", undefined, patch, "a", "First").node;
    engine.tick(); await flush();
    busy.on = true;
    const second = engine.enqueue(clover, "c1", undefined, patch, "b", "Second").node;
    const third = engine.enqueue(task, "t1", undefined, patch, "c", "Third").node;
    expect(engine.queueOf("patch").map((n) => [n.id, n.status])).toEqual([[first.id, "running"], [second.id, "queued"], [third.id, "queued"]]);
    expect(engine.senderOf(third)).toBe("task");
  }, now));

  it("cancels one queued request by id, tells its sender, and leaves the dog's other queued work alone", () => fixture(async (engine, hooks) => {
    const busy = { on: true };
    busyPatch(hooks, busy);
    const keep = engine.enqueue(clover, "c1", undefined, patch, "a", "Keep me").node;
    const drop = engine.enqueue(clover, "c1", undefined, patch, "b", "Drop me").node;
    const cancelled = engine.cancelQueued(drop.id, "Clover cancelled this request before it started.");
    expect(cancelled).toBe(drop);
    expect(drop.status).toBe("cancelled");
    expect(keep.status).toBe("queued");
    engine.tick(); await flush();
    expect(hooks.report).toHaveBeenCalledWith(expect.objectContaining({ id: drop.id, result: "Clover cancelled this request before it started." }), expect.objectContaining({ botId: "clover" }));
    expect(engine.cancelQueued("nope", "x")).toBe("No request with that id.");
  }, now));

  it("will not cancel a running request; that takes a stop", () => fixture(async (engine, hooks) => {
    hooks.run = vi.fn(() => new Promise<HandoffRunResult>(() => {}));
    const running = engine.enqueue(clover, "c1", undefined, patch, "a", "Run").node;
    engine.tick(); await flush();
    expect(engine.cancelQueued(running.id, "x")).toBe("That request is already running; stop the dog's turn instead.");
  }, now));

  it("replaces a queued request in one step and keeps its place at the front", () => fixture(async (engine, hooks) => {
    const busy = { on: true };
    busyPatch(hooks, busy);
    const old = engine.enqueue(clover, "c1", undefined, patch, "a", "Old scope").node;
    const later = engine.enqueue(task, "t1", undefined, patch, "b", "Later").node;
    const fresh = engine.replaceQueued(old.id, "New scope");
    if (typeof fresh === "string") throw new Error(fresh);
    expect(old.status).toBe("cancelled");
    expect(old.replacedBy).toBe(fresh.id);
    expect(engine.queueOf("patch").map((n) => n.text)).toEqual(["New scope", "Later"]);
    busy.on = false;
    const ran: string[] = [];
    hooks.run = vi.fn(async (n) => { ran.push(n.text); busy.on = true; return { ok: true, text: "done" }; });
    engine.tick(); await flush();
    expect(ran).toEqual(["New scope"]);
    expect(later.foldedInto).toBe(fresh.id);
    expect(hooks.report).not.toHaveBeenCalledWith(expect.objectContaining({ id: old.id }), expect.anything());
  }, now));

  it("runs an urgent request ahead of earlier requests from the same sender, but not ahead of other senders' earlier work", () => fixture(async (engine, hooks) => {
    const busy = { on: true };
    busyPatch(hooks, busy);
    const fromTask = engine.enqueue(task, "t1", undefined, patch, "x", "Task's earlier").node;
    engine.enqueue(clover, "c1", undefined, patch, "a", "Clover earlier");
    const urgent = engine.enqueue(clover, "c1", undefined, patch, "b", "Scope change", false, false, "", undefined, undefined, undefined, undefined, true).node;
    expect(urgent.urgent).toBe(true);
    expect(engine.queueOf("patch").map((n) => n.text)).toEqual(["Task's earlier", "Scope change", "Clover earlier"]);
    expect(fromTask.status).toBe("queued");
  }, now));
});

describe("requests sent without waiting for a reply", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const relay = (engine: RoomHandoffs, to: string, text = "FYI: the release is live") =>
    engine.enqueue(chief, "turn", undefined, { botId: to, threadId: `${to}-chat` }, to, text, false, false, "", undefined, undefined, undefined, undefined, false, "none").node;

  it("runs the work, reports it, and never resumes the sender", () => fixture(async (engine, hooks) => {
    const child = relay(engine, "patch");
    expect(child.reply).toBe("none");
    engine.sourceSettled("turn", true);
    expect(engine.nodes.get("turn")?.status).toBe("completed");
    expect(engine.activeDirect(chief.threadId)).toBe(false);
    expect(engine.outstandingDirect(chief.threadId)).toEqual([]);
    for (let i = 0; i < 4; i++) { engine.tick(); await flush(); }
    expect(child.status).toBe("completed");
    expect(hooks.report).toHaveBeenCalledTimes(1);
    expect(hooks.run).toHaveBeenCalledTimes(1);
    expect(vi.mocked(hooks.run).mock.calls.map(([node, resumed]) => [node.botId, resumed])).toEqual([["patch", false]]);
  }));

  it("resumes the sender once for the replies it asked for and leaves the no-reply result out", () => fixture(async (engine, hooks) => {
    relay(engine, "patch");
    const asked = engine.enqueue(chief, "turn", undefined, { botId: "clover", threadId: "clover-chat" }, "review", "Review it").node;
    engine.sourceSettled("turn", true);
    expect(engine.nodes.get("turn")?.status).toBe("waiting");
    expect(engine.outstandingDirect(chief.threadId)).toEqual([asked]);
    for (let i = 0; i < 6; i++) { engine.tick(); await flush(); }
    const resumes = vi.mocked(hooks.run).mock.calls.filter(([, resumed]) => resumed);
    expect(resumes.map(([node]) => node.id)).toEqual(["turn"]);
    expect(engine.awaited("turn").map(node => node.botId)).toEqual(["clover"]);
    expect(engine.nodes.get("turn")?.status).toBe("completed");
  }));

  it("lets a dog that only relays work finish its own request without waiting, and the relayed work still runs", () => fixture(async (engine, hooks) => {
    const lead = { botId: "lead", threadId: "lead-chat" };
    let relayed: RoomHandoff | undefined;
    hooks.run = vi.fn(async (node: RoomHandoff, resumed: boolean) => {
      if (node.botId === lead.botId && !resumed) relayed = engine.enqueue(lead, "unused", node.id, { botId: "tester", threadId: "tester-chat" }, "pass", "Please run the suite",
        false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
      return { ok: true, text: "passed it on" };
    });
    const asked = engine.enqueue(chief, "turn", undefined, lead, "relay", "Send this to the tester").node;
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 8; i++) { engine.tick(); await flush(); }
    expect(asked.status).toBe("completed");
    expect(relayed?.status).toBe("completed");
    expect(vi.mocked(hooks.run).mock.calls.map(([node, resumed]) => [node.botId, resumed])).toEqual([["lead", false], ["tester", false], ["chief", true]]);
  }));

  it("keeps queued no-reply work after its sender finished and when old trees are pruned", () => fixture(async (engine, hooks) => {
    let busy = true;
    hooks.busy = (node) => node.botId === "patch" && busy;
    const child = relay(engine, "patch");
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    expect(child.status).toBe("queued");
    for (let i = 0; i < 1000; i++) engine.nodes.set(`old-${i}`, { id: `old-${i}`, rootId: `old-${i}`, threadId: "old", botId: "old", key: "root", text: "", createdAt: i,
      status: "completed", result: "", reported: true, executions: 0, approvalGranted: false, kind: "work" });
    engine.enqueue({ botId: "other", threadId: "other-chat" }, "later", undefined, { botId: "x", threadId: "x-chat" }, "x", "next");
    expect(engine.nodes.get(child.id)).toBe(child);
    expect(engine.nodes.get("turn")).toBeDefined();
    busy = false;
    engine.tick(); await flush();
    expect(child.status).toBe("completed");
  }));

  it("keeps the choice across a restart and does not resume the sender afterwards", () => fixture(async (engine, hooks, file) => {
    const child = relay(engine, "patch");
    const reloaded = new RoomHandoffs(file, { ...hooks, longWork: () => true });
    expect(reloaded.nodes.get(child.id)?.reply).toBe("none");
    reloaded.tick(); await flush(); reloaded.tick(); await flush();
    expect(reloaded.nodes.get("turn")?.status).toBe("completed");
    expect(vi.mocked(hooks.run).mock.calls.some(([, resumed]) => resumed)).toBe(false);
  }));
});

describe("several replies to one sender", () => {
  it("wakes the sender once after the last reply, not once per reply", () => fixture(async (engine, hooks) => {
    const chief = { botId: "chief", threadId: "chief-chat" };
    let held = true;
    hooks.busy = (node) => node.botId === "slow" && held;
    engine.enqueue(chief, "turn", undefined, { botId: "fast", threadId: "fast-chat" }, "a", "First check");
    const slow = engine.enqueue(chief, "turn", undefined, { botId: "slow", threadId: "slow-chat" }, "b", "Second check").node;
    engine.sourceSettled("turn", true);
    for (let i = 0; i < 4; i++) { engine.tick(); await flush(); }
    expect(slow.status).toBe("queued");
    expect(vi.mocked(hooks.run).mock.calls.filter(([, resumed]) => resumed)).toHaveLength(0);
    held = false;
    for (let i = 0; i < 6; i++) { engine.tick(); await flush(); }
    expect(vi.mocked(hooks.run).mock.calls.filter(([, resumed]) => resumed).map(([node]) => node.id)).toEqual(["turn"]);
  }));
});

describe("a request given to a teammate inside the turn it is running", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const lead = { botId: "lead", threadId: "lead-chat" };
  const busyLead = (hooks: RoomHandoffHooks) => { hooks.busy = (node) => node.botId === "lead"; };
  const held = () => {
    let finish: (result: HandoffRunResult) => void = () => {};
    let signal: AbortSignal | undefined;
    const wait = vi.fn((given: AbortSignal) => { signal = given; return new Promise<HandoffRunResult>(resolve => { finish = resolve; }); });
    return { wait, finish: (result: HandoffRunResult) => finish(result), signal: () => signal };
  };

  it("runs alongside the recipient's turn and settles with the answer addressed to the sender, never starting a turn of its own", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    engine.sourceSettled("turn", true);
    const turn = held();
    expect(engine.joinable(child.id)).toBe(true);
    expect(engine.joinRunning(child.id, turn.wait)).toBe(true);
    expect(child).toMatchObject({ status: "running", joined: true });
    expect(engine.root(child).executions).toBe(1);
    engine.tick(); await flush();
    expect(hooks.run).not.toHaveBeenCalled();
    turn.finish({ ok: true, text: "The export is correct", addressed: true });
    await flush();
    expect(child).toMatchObject({ status: "completed", result: "The export is correct" });
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(hooks.report).toHaveBeenCalledWith(child, engine.nodes.get("turn"));
    expect(vi.mocked(hooks.run).mock.calls.map(([node, resumed]) => [node.id, resumed])).toEqual([["turn", true]]);
  }));

  it("is not given the turn's reply when unanswered: it runs as a turn of its own, without being charged twice or joining again", () => fixture(async (engine, hooks) => {
    let leadBusy = true;
    hooks.busy = (node) => node.botId === "lead" && leadBusy;
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    engine.sourceSettled("turn", true);
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    turn.finish({ ok: true, text: "My own report, about something else" });
    await flush();
    expect(child).toMatchObject({ status: "queued", result: "", unanswered: true, prepaid: true });
    expect(child.joined).toBeUndefined();
    expect(engine.joinable(child.id)).toBe(false);
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(hooks.report).not.toHaveBeenCalled();
    hooks.run = vi.fn(async () => ({ ok: true, text: "The export is correct" }));
    leadBusy = false;
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledWith(child, false, expect.anything());
    expect(child).toMatchObject({ status: "completed", result: "The export is correct" });
    expect(child.prepaid).toBeUndefined();
    expect(engine.root(child).executions).toBe(1);
    for (let i = 0; i < 3; i++) { engine.tick(); await flush(); }
    expect(vi.mocked(hooks.run).mock.calls.map(([node, resumed]) => [node.id, resumed])).toEqual([[child.id, false], ["turn", true]]);
  }));

  it("still gets its own turn when the team has no runs left, because it was counted when it joined", () => fixture(async (engine, hooks) => {
    let leadBusy = true;
    hooks.busy = (node) => node.botId === "lead" && leadBusy;
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    turn.finish({ ok: true, text: "Something else" });
    await flush();
    leadBusy = false;
    engine.tick(); await flush();
    expect(child).toMatchObject({ status: "completed", result: "done" });
  }, Date.now, { executions: 1 }));

  it("gets an honest failure line, not the dog's last words, when the turn it joined failed before answering it", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    turn.finish({ ok: false, text: "Halfway through my own report" });
    await flush();
    expect(child).toMatchObject({ status: "failed", endedBy: "problem", result: UNANSWERED_TURN_FAILED });
  }));

  it("passes on why that turn failed, still without the dog's words", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    turn.finish({ ok: false, text: "Halfway through my own report", failure: "You reached your usage limit." });
    await flush();
    expect(child).toMatchObject({ status: "failed", result: "No answer. The turn that read this request ended before answering it: You reached your usage limit." });
  }));

  it("keeps a request set apart out of another request's digest", () => fixture(async (engine, hooks) => {
    let leadBusy = true;
    hooks.busy = (node) => node.botId === "lead" && leadBusy;
    const ask = (from: string) => engine.enqueue({ botId: from, threadId: `${from}-chat` }, `${from}-turn`, undefined, lead, from, `From ${from}`).node;
    const [first, apart, third] = [ask("chief"), ask("reviewer"), ask("scout")];
    engine.keepApart(apart.id);
    leadBusy = false;
    for (let i = 0; i < 4; i++) { engine.tick(); await flush(); }
    const ran = vi.mocked(hooks.run).mock.calls.filter(([node]) => node.botId === "lead").map(([node]) => node.id);
    expect(ran).toEqual([first.id, apart.id]);
    expect(engine.nodes.get(third.id)!.foldedInto).toBe(first.id);
    expect(engine.nodes.get(apart.id)!.foldedInto).toBeUndefined();
  }));

  it("keeps a request nobody waits on done with the turn that read it", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const notice = engine.enqueue(chief, "turn", undefined, lead, "note", "The export shipped", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    const turn = held();
    engine.joinRunning(notice.id, turn.wait);
    turn.finish({ ok: true, text: "My own report" });
    await flush();
    expect(notice).toMatchObject({ status: "completed", joined: true });
    expect(notice.unanswered).toBeUndefined();
  }));

  it("waits on a card shown since it joined, then answers in the turn the card resumes", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    let waiting = true;
    hooks.needsYou = () => waiting;
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    turn.finish({ ok: true, text: "Sign in so I can carry on with my own task" });
    await flush();
    expect(child).toMatchObject({ status: "needs-you", result: "", unanswered: true });
    hooks.busy = () => false;
    hooks.run = vi.fn(async () => ({ ok: true, text: "The export is correct" }));
    waiting = false;
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledWith(child, true, expect.anything());
    expect(child).toMatchObject({ status: "completed", result: "The export is correct" });
  }));

  it("keeps a request that still has to be answered out of a digest, so its reply is its own", () => fixture(async (engine, hooks) => {
    let leadBusy = true;
    hooks.busy = (node) => node.botId === "lead" && leadBusy;
    const joined = engine.enqueue(chief, "turn", undefined, lead, "a", "First").node;
    const turn = held();
    engine.joinRunning(joined.id, turn.wait);
    const waiting = engine.enqueue({ botId: "reviewer", threadId: "reviewer-chat" }, "review-turn", undefined, lead, "b", "Second").node;
    turn.finish({ ok: true, text: "Something else" });
    await flush();
    leadBusy = false;
    engine.tick(); await flush(); engine.tick(); await flush();
    expect(vi.mocked(hooks.run).mock.calls.filter(([node]) => node.botId === "lead").map(([node]) => node.id)).toEqual([joined.id, waiting.id]);
    expect(engine.folded(joined.id)).toEqual([]);
    expect(waiting.foldedInto).toBeUndefined();
  }));

  it("refuses work that is not a fresh direct request waiting for another chat", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const room = engine.enqueue(addr("chief"), "room-turn", undefined, addr("lead"), "room", "In the room").node;
    const direct = engine.enqueue(chief, "turn", undefined, lead, "direct", "Directly").node;
    const ownChat = engine.enqueue({ botId: "chief", threadId: "shared-chat" }, "own-turn", undefined, { botId: "lead", threadId: "shared-chat" }, "own", "Same chat").node;
    expect(engine.joinable(room.id)).toBe(false);
    expect(engine.joinRunning(room.id, held().wait)).toBe(false);
    expect(engine.joinable(ownChat.id)).toBe(false);
    expect(engine.joinable("nope")).toBe(false);
    expect(engine.joinRunning(direct.id, held().wait)).toBe(true);
    expect(engine.joinRunning(direct.id, held().wait)).toBe(false);
    expect(room.status).toBe("queued");
  }));

  it("is not offered once the team has used its runs", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    engine.root(child).executions = 1;
    expect(engine.joinable(child.id)).toBe(false);
  }, Date.now, { executions: 1 }));

  it("ends on its own when stopped, without starting or stopping any turn", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    engine.cancelTree(child, "Clive stopped asking", "cancelled", "person");
    expect(turn.signal()?.aborted).toBe(true);
    turn.finish({ ok: true, text: "late reply" });
    await flush();
    expect(child).toMatchObject({ status: "cancelled", endedBy: "person", result: "Clive stopped asking" });
    expect(hooks.run).not.toHaveBeenCalled();
  }));

  it("runs as its own turn when the turn it joined timed out, and is no longer marked as joined", () => fixture(async (engine, hooks) => {
    let leadBusy = true;
    hooks.busy = (node) => node.botId === "lead" && leadBusy;
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const turn = held();
    engine.joinRunning(child.id, turn.wait);
    turn.finish({ ok: false, text: "The turn stalled", timedOut: true });
    await flush();
    expect(child.status).toBe("queued");
    leadBusy = false;
    engine.tick(); await flush();
    expect(hooks.run).toHaveBeenCalledWith(child, false, expect.anything());
    expect(child.joined).toBeUndefined();
    expect(child.status).toBe("completed");
    expect(engine.root(child).executions).toBe(1);
  }));

  it("counts requests given inside the running turn toward the recipient's inbox, and stops counting them once they settle", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const joined = engine.enqueue(chief, "turn", undefined, lead, "a", "First").node;
    const waiting = engine.enqueue({ botId: "reviewer", threadId: "reviewer-chat" }, "review-turn", undefined, lead, "b", "Second").node;
    const turn = held();
    engine.joinRunning(joined.id, turn.wait);
    expect(engine.inbox("lead", "lead-chat").map(n => n.id).sort()).toEqual([joined.id, waiting.id].sort());
    expect(engine.inbox("lead", "other-chat")).toEqual([]);
    turn.finish({ ok: true, text: "done", addressed: true });
    await flush();
    expect(engine.inbox("lead", "lead-chat").map(n => n.id)).toEqual([waiting.id]);
  }));

  it("keeps the joined mark across a reload", () => fixture((engine, hooks, file) => {
    busyLead(hooks);
    const child = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    engine.joinRunning(child.id, held().wait);
    expect(new RoomHandoffs(file, { ...hooks, longWork: () => true }).nodes.get(child.id)?.joined).toBe(true);
  }));

  it("is not given to the recipient once the sender's work has ended, unless no reply was asked for", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const awaited = engine.enqueue(chief, "turn", undefined, lead, "check", "Check the export").node;
    const notice = engine.enqueue(chief, "turn", undefined, lead, "note", "The export shipped", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    engine.nodes.get("turn")!.status = "cancelled";
    expect(engine.joinable(awaited.id)).toBe(false);
    expect(engine.joinRunning(awaited.id, held().wait)).toBe(false);
    expect(awaited.status).toBe("queued");
    expect(engine.joinable(notice.id)).toBe(true);
    expect(engine.joinRunning(notice.id, held().wait)).toBe(true);
    expect(notice).toMatchObject({ status: "running", joined: true });
  }));

  it("lets the sender cancel or stop it without touching the recipient's turn, and refuses to swap it", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    const cancelled = engine.enqueue(chief, "turn", undefined, lead, "one", "First").node;
    const replaced = engine.enqueue(chief, "turn", undefined, lead, "two", "Second").node;
    const first = held(); const second = held();
    engine.joinRunning(cancelled.id, first.wait);
    engine.joinRunning(replaced.id, second.wait);
    expect(engine.replaceQueued(replaced.id, "Something else")).toBe("The dog already got that request inside a turn it was running for other work; cancel it and send the new request.");
    expect(engine.cancelQueued(cancelled.id, "Clive cancelled this")).toBe(cancelled);
    expect(first.signal()?.aborted).toBe(true);
    expect(cancelled).toMatchObject({ status: "cancelled", endedBy: "person", result: "Clive cancelled this" });
    expect(replaced.status).toBe("running");
    expect(hooks.run).not.toHaveBeenCalled();
  }));

  it("ends with the sender's stop instead of being left running in the recipient's turn", () => fixture(async (engine, hooks) => {
    busyLead(hooks);
    hooks.turnRunning = () => true;
    const released = vi.fn();
    hooks.released = released;
    hooks.run = vi.fn(() => new Promise<HandoffRunResult>(() => {}));
    const joined = engine.enqueue(chief, "turn", undefined, lead, "one", "First").node;
    const running = engine.enqueue(chief, "turn", undefined, { botId: "builder", threadId: "builder-chat" }, "two", "Second").node;
    const turn = held();
    engine.joinRunning(joined.id, turn.wait);
    engine.tick(); await flush();
    expect(running.status).toBe("running");
    const left = engine.stopAwaitingDirect("chief-chat", "person");
    expect(left.map(node => node.id)).toEqual([running.id]);
    expect(joined).toMatchObject({ status: "cancelled", endedBy: "person", result: "The person stopped this work." });
    expect(turn.signal()?.aborted).toBe(true);
    expect(released).not.toHaveBeenCalled();
    expect(vi.mocked(hooks.run).mock.calls.map(([node]) => node.id)).toEqual([running.id]);
  }));
});

describe("room handoff limits saved while work runs", () => {
  it("measures a running tree against a longer total limit saved after it began", async () => {
    let nowMs = 0;
    await fixture(async (engine, hooks) => {
      hooks.run = () => new Promise<never>(() => {});
      const source = { botId: "chief", threadId: "chief-chat" };
      const slow = engine.enqueue(source, "turn", undefined, { botId: "builder", threadId: "builder-work" }, "builder", "Build it").node;
      engine.sourceSettled("turn", true);
      engine.tick(); await flush();
      engine.setLimits({ hardCapMs: 24 * 60 * MIN });
      nowMs = ROOM_HANDOFF_LIMITS.hardCapMs; engine.tick(); await flush();
      expect(slow.status).toBe("running");
      expect(slow.endedBy).toBeUndefined();
      nowMs = 24 * 60 * MIN; engine.tick(); await flush();
      expect(slow.endedBy).toBe("capped");
    }, () => nowMs);
  });
});

describe("helpers a restart stopped while a teammate's request was being served", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const lead = { botId: "lead", threadId: "lead-chat" };
  const scout = { botId: "scout", threadId: "scout-chat" };
  const long = (hooks: RoomHandoffHooks, more: Partial<RoomHandoffHooks> = {}): RoomHandoffHooks => ({ ...hooks, longWork: () => true, stopping: () => false, ...more });
  const helper = (label: string, startedAt: number) => ({ label, startedAt });
  const serving = async (engine: RoomHandoffs, hooks: RoomHandoffHooks) => {
    hooks.run = () => new Promise(() => {});
    const { node } = engine.enqueue(chief, "turn", undefined, lead, "build", "Build it");
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    return node;
  };

  it("keeps the ones started for the request on it, and hands back the person's own", () => fixture(async (engine, hooks, file) => {
    const node = await serving(engine, hooks);
    const started = node.startedAt!;
    const helpersLost = vi.fn();
    const restarted = new RoomHandoffs(file, long(hooks, { helpersLost }));
    const others = restarted.keepCutHelpers(new Map([
      [lead.threadId, [helper("Sort the mail", started - 1), helper("Count the boxes", started), helper("Read the log", started + 5)]],
      [scout.threadId, [helper("Chart the sales", started + 5)]],
    ]), () => []);
    expect([...others]).toEqual([[lead.threadId, [helper("Sort the mail", started - 1)]], [scout.threadId, [helper("Chart the sales", started + 5)]]]);
    expect(restarted.nodes.get(node.id)?.cutHelpers).toEqual(["Count the boxes", "Read the log"]);
    expect(new RoomHandoffs(file, long(hooks)).nodes.get(node.id)?.cutHelpers).toEqual(["Count the boxes", "Read the log"]);
    expect(helpersLost).not.toHaveBeenCalled();
  }));

  it("leaves the person every helper started once their message went into the request's turn", () => fixture(async (engine, hooks, file) => {
    const node = await serving(engine, hooks);
    const started = node.startedAt!;
    const wrote = (at: number, more: Partial<WireMessage> = {}): WireMessage => ({ id: `row-${at}`, at, role: "user", kind: "text", text: "Sort the photos too.", ...more });
    const rows = [wrote(started - 50), wrote(started + 2, { peerAsk: { botId: "chief", name: "Chief" } }), wrote(started + 10, { steered: true }), wrote(started + 30)];
    const asked: string[] = [];
    const restarted = new RoomHandoffs(file, long(hooks));
    const others = restarted.keepCutHelpers(new Map([
      [lead.threadId, [helper("Count the boxes", started + 5), helper("Sort the photos", started + 10), helper("Label the albums", started + 40)]],
      [scout.threadId, [helper("Chart the sales", started + 5)]],
    ]), (threadId) => { asked.push(threadId); return rows; });
    expect([...others]).toEqual([[lead.threadId, [helper("Sort the photos", started + 10), helper("Label the albums", started + 40)]], [scout.threadId, [helper("Chart the sales", started + 5)]]]);
    expect(restarted.nodes.get(node.id)?.cutHelpers).toEqual(["Count the boxes"]);
    expect(asked).toEqual([lead.threadId]);
  }));

  it("gives them to the run that does the request again, and drops them once it ends", () => fixture(async (engine, hooks, file) => {
    const node = await serving(engine, hooks);
    const seen: Array<readonly string[] | undefined> = [];
    const helpersLost = vi.fn();
    const restarted = new RoomHandoffs(file, long(hooks, { helpersLost, run: async (n) => { if (n.id === node.id) seen.push(n.cutHelpers && [...n.cutHelpers]); return { ok: true, text: "done" }; } }));
    restarted.keepCutHelpers(new Map([[lead.threadId, [helper("Count the boxes", node.startedAt!)]]]), () => []);
    restarted.settleAfterRestart();
    await settle(restarted);
    expect(seen).toEqual([["Count the boxes"]]);
    expect(restarted.nodes.get(node.id)).toMatchObject({ status: "completed" });
    expect(restarted.nodes.get(node.id)?.cutHelpers).toBeUndefined();
    expect(helpersLost).not.toHaveBeenCalled();
  }));

  it("says once that they are gone when the request is lost instead of done again", () => fixture(async (engine, hooks, file) => {
    const node = await serving(engine, hooks);
    const saved = readFileSync(file);
    const endings: Array<[string, Partial<RoomHandoffHooks>]> = [
      ["not long work", { longWork: () => false }],
      ["its run fails", { run: async () => ({ ok: false, text: "no engine" }) }],
      ["its run throws", { run: async () => { throw new Error("no engine"); } }],
    ];
    for (const [name, more] of endings) {
      const copy = `${file}.${endings.findIndex(([other]) => other === name)}`;
      writeFileSync(copy, saved);
      const helpersLost = vi.fn();
      const restarted = new RoomHandoffs(copy, long(hooks, { helpersLost, ...more }));
      restarted.keepCutHelpers(new Map([[lead.threadId, [helper("Count the boxes", node.startedAt!)]]]), () => []);
      restarted.settleAfterRestart();
      await settle(restarted);
      expect(restarted.nodes.get(node.id)?.status, name).toBe("failed");
      expect(helpersLost.mock.calls.map(([told, labels]) => [told.id, labels]), name).toEqual([[node.id, ["Count the boxes"]]]);
      expect(new RoomHandoffs(copy, long(hooks)).nodes.get(node.id)?.cutHelpers, name).toBeUndefined();
    }
  }));
});

describe("sentDirect keeps direct handoffs stoppable after the person stops the sender", () => {
  const chief = { botId: "chief", threadId: "chief-chat" };
  const other = { botId: "other", threadId: "other-chat" };
  const scout = { botId: "scout", threadId: "scout-chat" };
  const patch = { botId: "patch", threadId: "patch-chat" };
  const builder = { botId: "builder", threadId: "builder-chat" };

  it("keeps a running reply:none handoff in sentDirect when the person cancels its parent, while sentStillOpen clears", () => fixture(async (engine, hooks) => {
    hooks.run = () => new Promise<HandoffRunResult>(() => {});
    const fyi = engine.enqueue(chief, "turn", undefined, scout, "fyi", "Ship it", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    engine.tick(); await flush();
    expect(fyi.status).toBe("running");
    expect(engine.nodes.get("turn")?.status).toBe("source");

    const left = engine.stopAwaitingDirect(chief.threadId, "person");
    expect(left.map(node => node.id)).toEqual([fyi.id]);
    expect(engine.nodes.get("turn")?.status).toBe("cancelled");
    expect(fyi.status).toBe("running");
    expect(fyi.letGo).toBeUndefined();
    expect(engine.sentStillOpen(chief.threadId)).toEqual([]);
    expect(engine.outstandingDirect(chief.threadId)).toEqual([]);
    expect(engine.sentDirect(chief.threadId).map(node => node.id)).toEqual([fyi.id]);

    engine.cancelTree(fyi, "Chief stopped this before it finished.", "cancelled", "interrupted");
    expect(fyi.status).toBe("cancelled");
    expect(engine.sentDirect(chief.threadId)).toEqual([]);
  }));

  it("keeps letGo reply:none handoffs stoppable in sentDirect after a completed parent is stopped, while sentStillOpen stays empty", () => fixture(async (engine, hooks) => {
    hooks.busy = node => node.botId === "patch";
    hooks.run = () => new Promise<HandoffRunResult>(() => {});
    const running = engine.enqueue(chief, "turn", undefined, scout, "ship", "Ship it", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    const queued = engine.enqueue(chief, "turn", undefined, patch, "tag", "Tag it", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    engine.sourceSettled("turn", true);
    engine.tick(); await flush();
    expect(engine.nodes.get("turn")?.status).toBe("completed");
    expect([running.status, queued.status]).toEqual(["running", "queued"]);

    const left = engine.stopAwaitingDirect(chief.threadId, "person");
    expect(left.map(node => node.id)).toEqual([running.id, queued.id]);
    expect([running.letGo, queued.letGo]).toEqual([true, true]);
    expect(engine.sentStillOpen(chief.threadId)).toEqual([]);
    expect(engine.stopAwaitingDirect(chief.threadId, "person")).toEqual([]);
    expect(engine.sentDirect(chief.threadId).map(node => node.id)).toEqual([running.id, queued.id]);

    engine.cancelTree(running, "Chief stopped this before it finished.", "cancelled", "interrupted");
    expect(engine.sentDirect(chief.threadId).map(node => node.id)).toEqual([queued.id]);
    engine.cancelTree(queued, "Chief stopped this before it finished.", "cancelled", "interrupted");
    expect(engine.sentDirect(chief.threadId)).toEqual([]);
  }));

  it("excludes terminal children, group handoffs, and handoffs from other threads", () => fixture(async (engine, hooks) => {
    let finishScout!: Finish;
    let failPatch!: Finish;
    hooks.run = (node) => {
      if (node.botId === "scout") return new Promise<HandoffRunResult>(resolve => { finishScout = resolve; });
      if (node.botId === "patch") return new Promise<HandoffRunResult>(resolve => { failPatch = resolve; });
      return new Promise<HandoffRunResult>(() => {});
    };
    const done = engine.enqueue(chief, "t1", undefined, scout, "done", "Done", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    const failed = engine.enqueue(chief, "t1", undefined, patch, "fail", "Fail", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    const live = engine.enqueue(chief, "t1", undefined, builder, "live", "Live").node;
    const foreign = engine.enqueue(other, "t2", undefined, { botId: "helper", threadId: "helper-chat" }, "other", "Other", false, false, "", undefined, undefined, undefined, undefined, false, "none").node;
    const group = engine.enqueue({ groupId: "room-1", threadId: chief.threadId, botId: chief.botId }, "t3", undefined, addr("room-2"), "room", "Room").node;
    engine.sourceSettled("t1", true);
    engine.sourceSettled("t2", true);
    engine.sourceSettled("t3", true);
    engine.tick(); await flush();
    finishScout({ ok: true, text: "Finished." });
    failPatch({ ok: false, text: "Broken." });
    await flush();
    engine.tick(); await flush();
    expect([done.status, failed.status, live.status, foreign.status, group.status]).toEqual(["completed", "failed", "running", "running", "running"]);
    expect(engine.sentDirect(chief.threadId).map(node => node.id)).toEqual([live.id]);

    engine.stopAwaitingDirect(chief.threadId, "person");
    expect(engine.nodes.get("t1")?.status).toBe("cancelled");
    expect(engine.sentStillOpen(chief.threadId)).toEqual([]);
    expect(engine.outstandingDirect(chief.threadId).map(node => node.id)).toEqual([live.id]);
    expect(engine.sentDirect(chief.threadId).map(node => node.id)).toEqual([live.id]);
  }));
});
