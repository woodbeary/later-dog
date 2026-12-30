import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineOpener } from "./engine-placement.ts";
import type { EngineLink } from "./engine-remote.ts";
import { machineWaitingText, saveTaskMachineSetting, taskMachineOpener, taskMachineSetting, turnEnded, type TaskLineService, type TicketView } from "./task-machines.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

function dataDir(enabled = true, bots?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "task-machines-"));
  scratch.push(dir);
  saveTaskMachineSetting(dir, { enabled, ...(bots ? { bots } : {}) });
  return dir;
}

function link(): EngineLink {
  const emitter = new EventEmitter() as EngineLink;
  emitter.send = () => undefined;
  emitter.close = () => { emitter.emit("close", "closed"); };
  return emitter;
}

function fakeLine(cap: number) {
  type Row = { id: string; thread: string; state: TicketView["state"]; machine?: string };
  const rows: Row[] = [];
  const waiters = new Set<() => void>();
  const dropped: string[] = [];
  const running = () => rows.filter((row) => row.state === "admitted").length;
  const settle = () => {
    for (const row of rows) if (row.state === "queued" && running() < cap) { row.state = "admitted"; row.machine = `cmp_${row.thread}`; }
    for (const wake of Array.from(waiters)) wake();
  };
  const view = (row: Row): TicketView => {
    const queued = rows.filter((other) => other.state === "queued");
    const place = row.state === "queued" ? queued.indexOf(row) + 1 : undefined;
    return { id: row.id, state: row.state, ...(place ? { place, ahead: place - 1 } : {}), ...(row.machine && row.state === "admitted" ? { machine: { id: row.machine, size: "small", computerSize: "small", reused: false } } : {}), cap, running: running() };
  };
  const service: TaskLineService = {
    async take(input) {
      const row: Row = { id: `tkt_${rows.length + 1}`, thread: input.thread, state: "queued" };
      rows.push(row);
      settle();
      return view(row);
    },
    async ticket(id, waitSeconds, signal) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) return null;
      if (waitSeconds > 0 && row.state === "queued") {
        await new Promise<void>((resolve) => {
          const done = () => { waiters.delete(done); resolve(); };
          waiters.add(done);
          setTimeout(done, 20);
          signal?.addEventListener("abort", done, { once: true });
        });
      }
      return view(row);
    },
    async drop(id) {
      const row = rows.find((candidate) => candidate.id === id);
      dropped.push(id);
      if (row) row.state = row.state === "queued" ? "cancelled" : "released";
      settle();
    },
    async line() { return { running: running() }; },
    async configure() { return {}; },
  };
  return { service, rows, dropped, running };
}

function inner(): EngineOpener & { opened: string[] } {
  const opened: string[] = [];
  return { opened, proxyPath: "/proxy", openBudgetMs: 1000, async open(_botId, plan) { opened.push(plan.threadId); return link(); } };
}

const plan = (threadId: string) => ({ threadId }) as Parameters<EngineOpener["open"]>[1];
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const placements = (dir: string) => { try { return readFileSync(join(dir, "engine-placement.log"), "utf8"); } catch { return ""; } };

describe("task machine opener", () => {
  it("runs three of five task turns on their own machines at cap 3, tells the other two their places, and admits the next when a turn ends", async () => {
    const dir = dataDir();
    const line = fakeLine(3);
    const machines: string[] = [];
    const opener = taskMachineOpener(inner(), {
      dataDir: dir, ticketClass: () => "task", size: () => "small", service: () => line.service,
      openOn: async (machineId) => { machines.push(machineId); return link(); },
    });
    const opens = ["t1", "t2", "t3", "t4", "t5"].map((thread) => opener.open("dog-1", plan(thread)));
    await settled();
    expect(machines).toEqual(["cmp_t1", "cmp_t2", "cmp_t3"]);
    expect(line.rows.map((row) => row.state)).toEqual(["admitted", "admitted", "admitted", "queued", "queued"]);
    const log = placements(dir);
    expect(log).toContain("waiting for a small machine: place 1 (0 ahead), 3 of 3 running");
    expect(log).toContain("waiting for a small machine: place 2 (1 ahead), 3 of 3 running");
    const first = await opens[0]!;
    first.emit("line", JSON.stringify({ type: "stdout", data: Buffer.from('{"type":"result","subtype":"success"}\n').toString("base64") }));
    await settled();
    expect(line.dropped).toEqual(["tkt_1"]);
    expect(machines).toEqual(["cmp_t1", "cmp_t2", "cmp_t3", "cmp_t4"]);
    expect(placements(dir)).toContain("waiting for a machine: place 1 (0 ahead), 3 of 3 running");
  });

  it("leaves turns that are not tasks, dogs not chosen and a home with the setting off on the dog's computer", async () => {
    const line = fakeLine(3);
    for (const [dir, ticketClass] of [[dataDir(), () => null], [dataDir(true, ["other"]), () => "task" as const], [dataDir(false), () => "task" as const]] as const) {
      const computer = inner();
      const opener = taskMachineOpener(computer, { dataDir: dir, ticketClass, size: () => "small", service: () => line.service, openOn: async () => { throw new Error("not here"); } });
      await opener.open("dog-1", plan("t1"));
      expect(computer.opened).toEqual(["t1"]);
    }
    const computer = inner();
    const opener = taskMachineOpener(computer, { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => { throw new Error("not here"); } });
    await opener.open("dog-1", { threadId: "t9", guestRuntime: { kind: "node" } } as Parameters<EngineOpener["open"]>[1]);
    expect(computer.opened).toEqual(["t9"]);
    expect(line.rows).toEqual([]);
  });

  it("falls back to the dog's computer and returns the slot when the machine cannot open the engine", async () => {
    const dir = dataDir();
    const line = fakeLine(3);
    const computer = inner();
    const opener = taskMachineOpener(computer, { dataDir: dir, ticketClass: () => "task", size: () => "large", service: () => line.service, openOn: async () => { throw new Error("The task machine could not start."); } });
    await opener.open("dog-1", plan("t1"));
    expect(computer.opened).toEqual(["t1"]);
    expect(line.dropped).toEqual(["tkt_1"]);
    expect(placements(dir)).toContain("falls back to the dog's computer");
  });

  it("falls back after waiting in line past its budget, and cancels the ticket", async () => {
    const dir = dataDir();
    const line = fakeLine(0);
    const computer = inner();
    const opener = taskMachineOpener(computer, { dataDir: dir, ticketClass: () => "task", size: () => "small", service: () => line.service, queueBudgetMs: 1, openOn: async () => link() });
    await opener.open("dog-1", plan("t1"));
    expect(computer.opened).toEqual(["t1"]);
    expect(line.rows[0]!.state).toBe("cancelled");
  });

  it("cancels the ticket when the turn is stopped while it waits", async () => {
    const line = fakeLine(0);
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link() });
    const abort = new AbortController();
    const opening = opener.open("dog-1", plan("t1"), abort.signal);
    await settled();
    abort.abort();
    await expect(opening).rejects.toThrow();
    expect(line.rows[0]!.state).toBe("cancelled");
  });

  it("gives the queue its own time on top of the computer's open budget, and keeps the saved setting", () => {
    const dir = dataDir(true, ["dog-1"]);
    expect(taskMachineSetting(dir)).toEqual({ enabled: true, bots: ["dog-1"] });
    const opener = taskMachineOpener(inner(), { dataDir: dir, ticketClass: () => "task", size: () => "small", openOn: async () => link(), queueBudgetMs: 5000 });
    expect(opener.openBudgetMs).toBe(6000);
  });

  it("frees the slot when a turn's reply finishes, takes it back on the machine for the next turn, and frees it when the engine closes", async () => {
    const dir = dataDir();
    const line = fakeLine(1);
    const opener = taskMachineOpener(inner(), { dataDir: dir, ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link() });
    const engine = await opener.open("dog-1", plan("t1"));
    expect(line.running()).toBe(1);
    engine.emit("line", JSON.stringify({ type: "native_exit", code: 0, signal: null }));
    await settled();
    expect(line.running()).toBe(0);
    engine.send(JSON.stringify({ type: "stdin", data: Buffer.from('{"type":"control_request","request":{"subtype":"interrupt"}}\n').toString("base64") }));
    await settled();
    expect(line.running()).toBe(0);
    engine.send(JSON.stringify({ type: "stdin", data: Buffer.from('{"type":"user","message":{"role":"user","content":"next"}}\n').toString("base64") }));
    await settled();
    expect(line.running()).toBe(1);
    expect(placements(dir)).toContain("next turn holds cmp_t1 again");
    engine.close();
    await settled();
    expect(line.running()).toBe(0);
  });

  it("keeps the machine when the engine reports an ending while the chat is still working, and frees it once the chat is idle", async () => {
    const line = fakeLine(1);
    let working = true;
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link(), stillWorking: () => working, renewMs: 2 });
    const engine = await opener.open("dog-1", plan("t1"));
    const leftover = JSON.stringify({ type: "stdout", data: Buffer.from('{"type":"result","origin":{"kind":"task-notification"}}\n').toString("base64") });
    engine.emit("line", leftover);
    await settled();
    expect(line.running()).toBe(1);
    expect(line.dropped).toEqual([]);
    working = false;
    await settled();
    expect(line.running()).toBe(0);
  });

  it("does not free the machine under a turn that started after the last ending", async () => {
    const line = fakeLine(1);
    let working = true;
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link(), stillWorking: () => working, renewMs: 2 });
    const engine = await opener.open("dog-1", plan("t1"));
    engine.emit("line", JSON.stringify({ type: "stdout", data: Buffer.from('{"type":"result"}\n').toString("base64") }));
    engine.send(JSON.stringify({ type: "stdin", data: Buffer.from('{"type":"user","message":{"role":"user","content":"next"}}\n').toString("base64") }));
    working = false;
    await settled();
    expect(line.running()).toBe(1);
    engine.close();
    await settled();
    expect(line.running()).toBe(0);
  });

  it("takes a working chat's machine back when its slot lapses, and tries again when that fails", async () => {
    const dir = dataDir();
    const line = fakeLine(1);
    let failing = false;
    const service: TaskLineService = { ...line.service, take: async (input) => { if (failing) throw new Error("no answer"); return line.service.take(input); } };
    const opener = taskMachineOpener(inner(), { dataDir: dir, ticketClass: () => "task", size: () => "small", service: () => service, openOn: async () => link(), stillWorking: () => true, renewMs: 2 });
    await opener.open("dog-1", plan("t1"));
    failing = true;
    line.rows[0]!.state = "expired";
    await settled();
    expect(line.running()).toBe(0);
    expect(placements(dir)).toContain("could not take cmp_t1 back: no answer");
    failing = false;
    await settled();
    expect(line.running()).toBe(1);
  });

  it("reports a machine lost mid-turn even after its slot lapsed", async () => {
    const line = fakeLine(1);
    const lost: string[] = [];
    let failing = false;
    const service: TaskLineService = { ...line.service, take: async (input) => { if (failing) throw new Error("no answer"); return line.service.take(input); } };
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => service, openOn: async () => link(), stillWorking: () => true, renewMs: 2, onLost: (_bot, thread) => lost.push(thread) });
    const engine = await opener.open("dog-1", plan("t1"));
    failing = true;
    line.rows[0]!.state = "expired";
    await settled();
    engine.emit("close", "relay exited 137");
    await settled();
    expect(lost).toEqual(["t1"]);
  });

  it("keeps trying for a working chat's slot, and reports a loss, after an ending came early", async () => {
    const dir = dataDir();
    const line = fakeLine(1);
    const lost: string[] = [];
    let failing = false;
    const service: TaskLineService = { ...line.service, take: async (input) => { if (failing) throw new Error("no answer"); return line.service.take(input); } };
    const opener = taskMachineOpener(inner(), { dataDir: dir, ticketClass: () => "task", size: () => "small", service: () => service, openOn: async () => link(), stillWorking: () => true, renewMs: 2, onLost: (_bot, thread) => lost.push(thread) });
    const engine = await opener.open("dog-1", plan("t1"));
    engine.emit("line", JSON.stringify({ type: "stdout", data: Buffer.from('{"type":"result","origin":{"kind":"task-notification"}}\n').toString("base64") }));
    failing = true;
    line.rows[0]!.state = "expired";
    await settled();
    expect(line.running()).toBe(0);
    failing = false;
    await settled();
    expect(line.running()).toBe(1);
    failing = true;
    line.rows.at(-1)!.state = "expired";
    await settled();
    engine.emit("close", "relay exited 137");
    await settled();
    expect(lost).toEqual(["t1"]);
  });

  it("gives an ended reply's slot to the chat's next engine instead of leaving it waiting behind itself", async () => {
    const line = fakeLine(1);
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link(), stillWorking: () => true, queueBudgetMs: 200 });
    const first = await opener.open("dog-1", plan("t1"));
    first.emit("line", JSON.stringify({ type: "stdout", data: Buffer.from('{"type":"result"}\n').toString("base64") }));
    await settled();
    expect(line.running()).toBe(1);
    await opener.open("dog-1", plan("t1"));
    expect(line.dropped).toEqual(["tkt_1"]);
    expect(line.rows.map((row) => row.state)).toEqual(["released", "admitted"]);
  });

  it("sees a turn end even when the marker is split across two output frames", () => {
    const tail = { text: "" };
    const frame = (text: string) => JSON.stringify({ type: "stdout", data: Buffer.from(text).toString("base64") });
    expect(turnEnded(frame('{"type":"assistant"}\n{"ty'), tail)).toBe(false);
    expect(turnEnded(frame('pe":"result"}\n'), tail)).toBe(true);
    expect(turnEnded(frame('{"method":"turn/completed"}\n'), { text: "" })).toBe(true);
    expect(turnEnded(JSON.stringify({ type: "stderr", data: "eyJ0eXBlIjoicmVzdWx0In0=" }), { text: "" })).toBe(false);
  });

  it("tells the chat its place in line and when it got a machine", async () => {
    const line = fakeLine(1);
    const waits: unknown[] = [];
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "large", service: () => line.service, openOn: async () => link(), onWait: (_bot, thread, wait) => waits.push([thread, wait]) });
    const first = await opener.open("dog-1", plan("t1"));
    const second = opener.open("dog-1", plan("t2"));
    await settled();
    expect(waits).toEqual([["t2", { waiting: true, place: 1, ahead: 0, running: 1, cap: 1, size: "large" }]]);
    expect(machineWaitingText({ waiting: true, place: 2, ahead: 1, running: 3, cap: 3, size: "small" })).toBe("Waiting for a small machine — 2nd in line, 3 of 3 machines busy. Starts automatically when one frees up.");
    first.emit("line", JSON.stringify({ type: "native_exit", code: 0 }));
    await second;
    expect(waits.at(-1)).toMatchObject(["t2", { waiting: false, outcome: "acquired" }]);
  });

  it("reports a machine lost in the middle of a turn, but not one the home closed or one between turns", async () => {
    const line = fakeLine(3);
    const lost: string[] = [];
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link(), onLost: (_bot, thread, machine) => lost.push(`${thread}:${machine}`) });
    const a = await opener.open("dog-1", plan("t1"));
    a.emit("close", "The computer was deleted.");
    const b = await opener.open("dog-1", plan("t2"));
    b.close();
    const c = await opener.open("dog-1", plan("t3"));
    c.emit("line", JSON.stringify({ type: "native_exit", code: 0 }));
    await settled();
    c.emit("close", "gone");
    await settled();
    expect(lost).toEqual(["t1:cmp_t1"]);
    expect(line.running()).toBe(0);
  });

  it("confirms the engine stopped when its machine is gone, so the next turn is not blocked by an unconfirmed stop", async () => {
    const line = fakeLine(3);
    const lost: string[] = [];
    const opener = taskMachineOpener(inner(), { dataDir: dataDir(), ticketClass: () => "task", size: () => "small", service: () => line.service, openOn: async () => link(), onLost: (_bot, thread) => lost.push(thread), machineGone: async (id) => id === "cmp_t1" });
    const a = await opener.open("dog-1", plan("t1"));
    const seen: string[] = [];
    a.on("line", (frame: string) => seen.push(frame));
    a.on("close", () => seen.push("close"));
    a.emit("close", "relay exited 137");
    await settled();
    expect(seen).toEqual([JSON.stringify({ type: "native_exit", code: null, signal: "SIGKILL" }), "close"]);
    expect(lost).toEqual(["t1"]);
    const b = await opener.open("dog-1", plan("t2"));
    const seenB: string[] = [];
    b.on("line", (frame: string) => seenB.push(frame));
    b.emit("close", "network");
    await settled();
    expect(seenB).toEqual([]);
    expect(lost).toEqual(["t1", "t2"]);
  });
});
