import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelection, TaskOpenedBy } from "../../shared/wire.ts";
import { availableTools } from "../drivers/agents-catalog.ts";
import type { PlanProviderRow } from "../plan-usage.ts";
import type { BatteryAccount } from "./account-battery.ts";
import { markedRead } from "./read-text.ts";
import {
  GATHER_MAX, gatherText, nextLaunches, PART_STOPPED, partSelection, saveSwarmSetting, startSwarmInput, SwarmBook, swarmChosen, swarmSetting,
  QUIET_PART_MS,
  SWARM_DEADLINE_MS,
  SWARM_WATCH_MS,
  type StartSwarmInput, type SwarmRecord,
} from "./swarm.ts";
import { installSwarm, swarmOn } from "./swarm-wiring.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "swarm-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

const input = (count: number, reply = ""): StartSwarmInput => ({
  goal: "check every page",
  parts: Array.from({ length: count }, (_, index) => ({ title: `Page ${index + 1}`, instruction: `PART-${index + 1} ${reply}` })),
  gather: "List the broken pages.",
});

const account = (instanceId: string, extra: Partial<BatteryAccount> = {}): BatteryAccount =>
  ({ instanceId, driverKind: "claudeAgent", enabled: true, eligible: true, signedIn: true, models: ["claude-haiku-5-5"], ...extra });

const row = (id: string, used: number): PlanProviderRow => ({
  id, name: id, driver: "claude", plan: "max", ok: true, error: null, extra: [], models: [],
  fiveHour: { available: true, usedPercent: used, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
  weekly: { available: true, usedPercent: used, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
} as unknown as PlanProviderRow);

describe("swarm input", () => {
  it("takes 2 to 100 parts", () => {
    expect(startSwarmInput.safeParse(input(1)).success).toBe(false);
    expect(startSwarmInput.safeParse(input(60)).success).toBe(true);
    expect(startSwarmInput.safeParse(input(100)).success).toBe(true);
    expect(startSwarmInput.safeParse(input(101)).success).toBe(false);
  });
});

describe("the swarm tool a dog is given", () => {
  const tool = availableTools({ skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, botId: "dog", swarm: true })
    .find((entry) => entry.name === "start_swarm")!;

  it("says to use it without being asked for work that splits, that a part sees only its instruction and that results come back together", () => {
    expect(tool.description).toMatch(/^Use without being asked for work that splits into two or more independent parts \(research, checks, reviews, bulk items, separate pieces of a build\);/);
    expect(tool.description).toContain("prefer it to start_tasks unless the person wants to follow each piece separately.");
    expect(tool.description).toContain("A part sees only its instruction.");
    expect(tool.description).toContain("All results come back here in one message; then answer.");
    expect(tool.description).not.toMatch(/only when the person asks/i);
    expect(Buffer.byteLength(tool.description)).toBeLessThan(450);
  });
});

describe("where a dog has swarm", () => {
  it("is its own chats, not a group chat or a task or part it started, and only once swarm is on for it", () => {
    const dir = temp();
    const openers: Record<string, TaskOpenedBy | undefined> = {
      main: undefined,
      part: { botId: "dog", name: "Olive", kind: "work", threadId: "main", at: 0 },
      asked: { botId: "other", name: "Basil", at: 0 },
    };
    const store = {
      taskByThread: (_botId: string, threadId: string) => (threadId in openers ? { openedBy: openers[threadId] } : undefined),
      groupByThread: (threadId: string) => (threadId === "room" ? {} : undefined),
    } as unknown as Parameters<typeof swarmOn>[1];
    const on = (threadId: string, botId = "dog") => swarmOn(dir, store, botId, threadId);
    expect(on("main")).toBe(false);
    saveSwarmSetting(dir, { enabled: true, bots: ["dog"], parallel: 4, perSwarm: 2 });
    expect([on("main"), on("asked"), on("part"), on("room"), on("main", "another")]).toEqual([true, true, false, false, false]);
  });
});

describe("swarm setting", () => {
  it("is off until turned on, keeps other placement settings, and bounds parallel", () => {
    const dir = temp();
    expect(swarmSetting(dir).enabled).toBe(false);
    writeFileSync(join(dir, "remote-engines.json"), JSON.stringify({ taskMachines: { enabled: true } }));
    saveSwarmSetting(dir, { enabled: true, bots: ["a", "a"], parallel: 500, perSwarm: 0 });
    const saved = swarmSetting(dir);
    expect(saved).toEqual({ enabled: true, bots: ["a"], parallel: 100, perSwarm: 1 });
    expect(swarmChosen(saved, "a")).toBe(true);
    expect(swarmChosen(saved, "b")).toBe(false);
  });
});

describe("nextLaunches", () => {
  const records = (count: number, parts: number, at = 0): SwarmRecord[] => Array.from({ length: count }, (_, index) => {
    const book = new SwarmBook(undefined, () => at + index);
    return book.create(`dog-${index}`, `thread-${index}`, input(parts));
  });

  it("starts no more than the per-swarm limit of one 60-part swarm", () => {
    expect(nextLaunches(records(1, 60), { home: 24, perSwarm: 12 })).toHaveLength(12);
  });

  it("shares the home limit fairly between several swarms and counts parts already running", () => {
    const three = records(3, 60);
    const first = nextLaunches(three, { home: 24, perSwarm: 12 });
    expect(first).toHaveLength(24);
    expect(three.map((record) => first.filter((pick) => pick.record === record).length)).toEqual([8, 8, 8]);
    for (const pick of first) pick.record.parts[pick.index]!.state = "running";
    expect(nextLaunches(three, { home: 24, perSwarm: 12 })).toHaveLength(0);
    three[0]!.parts.filter((part) => part.state === "running").slice(0, 5).forEach((part) => { part.state = "done"; });
    const refill = nextLaunches(three, { home: 24, perSwarm: 12 });
    expect(refill).toHaveLength(5);
    expect(refill.every((pick) => pick.record === three[0])).toBe(true);
  });
});

describe("partSelection", () => {
  const parent: ModelSelection = { instanceId: "a", model: "claude-haiku-5-5" };
  const accounts = [account("a"), account("b"), account("c"), account("d", { driverKind: "codex", models: ["gpt"] }), account("e", { signedIn: false }), account("f", { enabled: false })];
  const usage = (id: string) => ({ a: row("a", 20), b: row("b", 60), c: row("c", 10), e: row("e", 0), f: row("f", 0) } as Record<string, PlanProviderRow>)[id];

  it("spreads parts over the same engine's free accounts in proportion to room left", () => {
    const counts: Record<string, number> = {};
    for (let index = 0; index < 600; index += 1) {
      const picked = partSelection({ parent, key: `swarm:${index}`, accounts, usage, resting: (candidate) => candidate.instanceId === "c", now: Date.now() });
      counts[picked.instanceId] = (counts[picked.instanceId] ?? 0) + 1;
    }
    expect(Object.keys(counts).sort()).toEqual(["a", "b"]);
    expect(counts.a! / 600).toBeGreaterThan(0.55);
    expect(counts.b! / 600).toBeGreaterThan(0.2);
  });

  it("keeps a pinned dog's own account for every part", () => {
    for (let index = 0; index < 60; index += 1) {
      expect(partSelection({ parent, key: `pinned:${index}`, accounts, usage, resting: () => false, now: Date.now(), pinned: true })).toEqual(parent);
    }
  });

  it("stays on the dog's account when it is the only free one, and on unmeasured accounts spreads evenly", () => {
    expect(partSelection({ parent, key: "k", accounts: [account("a")], resting: () => false, now: Date.now() }).instanceId).toBe("a");
    const seen = new Set<string>();
    for (let index = 0; index < 60; index += 1) seen.add(partSelection({ parent, key: `even:${index}`, accounts: [account("a"), account("b")], resting: () => false, now: Date.now() }).instanceId);
    expect([...seen].sort()).toEqual(["a", "b"]);
  });
});

describe("gatherText", () => {
  it("keeps 100 long replies inside the gather budget and the fence intact", () => {
    const book = new SwarmBook(undefined);
    const record = book.create("dog", "thread", input(100));
    record.parts.forEach((part, index) => { part.state = "done"; part.threadId = `t${index}`; part.reply = `${"x".repeat(5_000)} END-${index}`; });
    const text = gatherText([record], Date.now());
    expect(text.length).toBeLessThan(GATHER_MAX);
    const fenced = markedRead(text.slice(text.indexOf("<read_text")));
    expect(fenced?.source).toBe("your tasks");
    const parts = JSON.parse(fenced!.body) as { title: string; reply: string }[];
    expect(parts).toHaveLength(100);
    expect(parts.every((part) => part.reply.endsWith("…"))).toBe(true);
  });

  it("names parts that never started at the deadline", () => {
    const book = new SwarmBook(undefined, () => 0);
    const record = book.create("dog", "thread", input(3));
    record.parts[0]!.state = "done";
    record.parts[0]!.reply = "fine";
    record.parts[1]!.state = "running";
    expect(gatherText([record], record.deadline)).toContain("1 of 3 parts done, 0 failed, 2 still working or never started");
  });
});

describe("SwarmBook", () => {
  it("survives a restart, keeps open swarms past the kept limit, and marks waiting parts unstarted when gathered", () => {
    const file = join(temp(), "swarms.json");
    const book = new SwarmBook(file);
    const record = book.create("dog", "thread", input(4));
    book.launched(record, 0, "t0", "a");
    for (let index = 0; index < 250; index += 1) book.gathered(book.create("dog", `old-${index}`, input(2)).id);
    const again = new SwarmBook(file);
    expect(again.open().map((entry) => entry.id)).toEqual([record.id]);
    expect(again.list().length).toBeLessThanOrEqual(200);
    expect(again.ended("t0", "done", "ok")?.id).toBe(record.id);
    expect(again.ended("t0", "done", "again")).toBeUndefined();
    again.gathered(record.id);
    expect(again.list().find((entry) => entry.id === record.id)!.parts.map((part) => part.state)).toEqual(["done", "unstarted", "unstarted", "unstarted"]);
  });
});

type Turn = { botId: string; text: string; threadId: string; settle?: (ran?: boolean) => void; card?: boolean; unattended?: boolean };

function fakeHome(dataDir: string, swarm: { parallel: number; perSwarm: number }, dogLimit = 100, refuse: (threadId: string) => boolean = () => false, lazyBusy = false, held?: (startedAt: number) => boolean, unattended?: (threadId: string) => boolean) {
  saveSwarmSetting(dataDir, { enabled: true, ...swarm });
  const dog = { id: "dog", name: "Olive", threadId: "main", modelSelection: { instanceId: "a", model: "claude-haiku-5-5" }, accountPinned: false };
  type Row = { role: string; kind: string; text?: string; at: number; turnTerminal?: boolean; turnSucceeded?: boolean; tool?: { name: string; ok: boolean } };
  const tasks = new Map<string, { busy: boolean; messages: Row[]; openedBy?: unknown }>();
  const waiting = new Set<string>();
  const helping = new Set<string>();
  const refusals: Error[] = [];
  tasks.set("main", { busy: false, messages: [] });
  let next = 0;
  const turns: Turn[] = [];
  let peak = 0;
  const running = () => [...tasks.entries()].filter(([id, task]) => id !== "main" && task.busy).length;
  const store = {
    bot: (id: string) => (id === dog.id ? dog : null),
    projectBotForTask: () => null,
    taskByThread: (_bot: string, threadId: string) => tasks.get(threadId),
    tasks: () => [...tasks.keys()].map((threadId) => ({ threadId })),
    createTask: (_bot: string, _title: string, _activate: boolean, _project: unknown, openedBy: unknown) => {
      const threadId = `part-${(next += 1)}`;
      tasks.set(threadId, { busy: false, messages: [], openedBy });
      return { threadId };
    },
    activePath: (threadId: string) => tasks.get(threadId)?.messages ?? [],
    appendMessage: (threadId: string, message: { role: string; kind: string; text?: string }) => { tasks.get(threadId)!.messages.push({ ...message, at: Date.now() }); },
  };
  const wiring = installSwarm({
    dataDir,
    store: store as never,
    machineSizes: { setTaskSize: () => undefined } as never,
    threadStarters: { set: () => undefined } as never,
    accountBattery: { route: (selection: ModelSelection) => selection, preferredFor: () => undefined, restOf: () => undefined } as never,
    batteryAccounts: () => [account("a"), account("b")],
    openerFrom: () => undefined,
    waiting: (threadId) => waiting.has(threadId),
    helping: (threadId) => helping.has(threadId),
    startTurn: async (botId, text, opts) => {
      const refusal = opts.threadId === "main" ? refusals.shift() : undefined;
      if (refusal) throw refusal;
      if (refuse(opts.threadId)) throw Object.assign(new Error("this dog has reached its limit of parallel threads"), { status: 409 });
      const task = tasks.get(opts.threadId)!;
      if (lazyBusy) await Promise.resolve();
      task.busy = true;
      peak = Math.max(peak, running());
      turns.push({ botId, text, threadId: opts.threadId, ...(opts.onTurnSettled ? { settle: opts.onTurnSettled } : {}), ...(opts.cardContinuation ? { card: true } : {}), ...(opts.unattended ? { unattended: true } : {}) });
    },
    threadBusy: (_bot, threadId) => tasks.get(threadId)?.busy === true,
    markInternalTurn: () => undefined,
    capabilityActive: () => true,
    dogThreadLimit: () => dogLimit,
    ...(held ? { held } : {}),
    ...(unattended ? { unattended } : {}),
  });
  const finish = (turn: Turn, reply?: string) => {
    const task = tasks.get(turn.threadId)!;
    if (reply) task.messages.push({ role: "bot", kind: "text", text: reply, at: Date.now(), turnTerminal: true, turnSucceeded: true });
    task.busy = false;
    turn.settle?.(Boolean(reply));
  };
  const busyTurns = () => turns.filter((turn) => turn.threadId !== "main" && tasks.get(turn.threadId)?.busy);
  const note = (threadId: string, text: string) => { tasks.get(threadId)!.messages.push({ role: "bot", kind: "activity", text, at: Date.now() }); };
  const fail = (turn: Turn, opening: string, why: string) => {
    tasks.get(turn.threadId)!.messages.push({ role: "bot", kind: "text", text: opening, at: Date.now(), turnTerminal: true, turnSucceeded: false },
      { role: "bot", kind: "activity", at: Date.now(), tool: { name: `error: ${why}`, ok: false } });
    finish(turn);
  };
  const gathers = () => turns.filter((turn) => turn.threadId === "main");
  const busy = (threadId: string, value: boolean) => { tasks.get(threadId)!.busy = value; };
  return { wiring, turns, finish, fail, note, busyTurns, gathers, busy, waiting, helping, refusals, tasks, dog, peak: () => peak, running, main: tasks.get("main")! };
}

describe("SwarmBook.stopFrom", () => {
  it("ends only the swarms a chat started: running parts stopped, waiting parts never start, done parts kept, nothing left to gather", () => {
    const book = new SwarmBook(join(temp(), "swarms.json"));
    const record = book.create("dog", "lead", input(5));
    const other = book.create("dog", "elsewhere", input(2));
    book.launched(record, 0, "p0", "a");
    book.launched(record, 1, "p1", "a");
    book.launched(record, 2, "p2", "a");
    book.ended("p0", "done", "page fine");
    expect(book.stopFrom("other-dog", "lead")).toEqual([]);
    const [stopped] = book.stopFrom("dog", "lead");
    expect(stopped).toEqual({ id: record.id, goal: "check every page", total: 5, done: 1, stopped: 2, unstarted: 2, threads: ["p1", "p2"] });
    const after = book.list().find((entry) => entry.id === record.id)!;
    expect(after.parts.map((part) => part.state)).toEqual(["done", "failed", "failed", "unstarted", "unstarted"]);
    expect(after.parts[1]!.error).toBe(PART_STOPPED);
    expect(after.parts.every((part) => part.instruction === undefined)).toBe(true);
    expect(after.stoppedAt).toBeDefined();
    expect(after.gatheredAt).toBeDefined();
    expect(book.due().map((entry) => entry.id)).not.toContain(record.id);
    expect(book.ended("p1", "done", "late reply")).toBeUndefined();
    expect(book.open().map((entry) => entry.id)).toEqual([other.id]);
    expect(book.stopFrom("dog", "lead")).toEqual([]);
  });
});

it("stops only exact swarm goals from the calling chat, ignoring case", () => {
  const book = new SwarmBook(join(temp(), "swarms.json"));
  const selected = book.create("dog", "lead", { ...input(2), goal: "Check pages" });
  const longer = book.create("dog", "lead", { ...input(2), goal: "Check pages later" });
  const elsewhere = book.create("dog", "other-chat", { ...input(2), goal: "Check pages" });
  expect(book.stopFrom("dog", "lead", ["Check"])).toEqual([]);
  expect(book.stopFrom("dog", "lead", [])).toEqual([]);
  expect(book.open().map((record) => record.id)).toEqual([selected.id, longer.id, elsewhere.id]);
  expect(book.stopFrom("dog", "lead", ["cHeCk PaGeS"]).map((record) => record.id)).toEqual([selected.id]);
  expect(book.open().map((record) => record.id)).toEqual([longer.id, elsewhere.id]);
});

describe("installSwarm", () => {
  it("leaves swarms from before a safe-mode start as they were, runs a new one, and picks the old ones up after a normal start", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const dataDir = temp();
    const bootedAt = Date.now();
    const left = (id: string, part: object) => ({ id, botId: "dog", parentThreadId: "main", goal: id, gather: "Say.", startedAt: bootedAt - 60_000, deadline: bootedAt + 3_600_000, parts: [{ title: id, instruction: `PART-${id}`, ...part }] });
    const saved = [left("waiting", { state: "waiting" }), left("ended", { state: "done", reply: "All fine." }), left("cut", { state: "running", threadId: "gone-thread", launchedAt: bootedAt - 60_000 })];
    writeFileSync(join(dataDir, "swarms.json"), JSON.stringify(saved));

    const home = fakeHome(dataDir, { parallel: 24, perSwarm: 3 }, 100, () => false, false, (startedAt) => startedAt < bootedAt);
    home.wiring.pump();
    await vi.advanceTimersByTimeAsync(QUIET_PART_MS + 2 * SWARM_WATCH_MS);
    expect(home.turns).toEqual([]);
    expect(home.main.messages).toEqual([]);
    expect(home.wiring.runningFrom("main")).toBe(0);
    expect(home.wiring.book.list()).toEqual(saved);

    home.wiring.book.create("dog", "main", input(1));
    home.wiring.pump();
    expect(home.turns.map((turn) => turn.text)).toEqual(["PART-1 "]);
    home.wiring.stop();

    const normal = fakeHome(dataDir, { parallel: 24, perSwarm: 3 });
    await vi.advanceTimersByTimeAsync(QUIET_PART_MS + 2 * SWARM_WATCH_MS);
    expect(normal.turns.some((turn) => turn.text === "PART-waiting")).toBe(true);
    expect(normal.turns.some((turn) => turn.threadId === "main" && turn.card)).toBe(true);
    expect(normal.wiring.book.list().find((record) => record.id === "cut")!.parts[0]!.state).toBe("failed");
    normal.wiring.stop();
  });

  it("stops a chat's swarm on request: running parts are handed back to stop, the rest never launch and no gather turn starts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 3 });
    const record = home.wiring.book.create("dog", "main", input(8));
    home.wiring.pump();
    expect(home.turns).toHaveLength(3);
    expect(home.wiring.runningFrom("main")).toBe(3);
    expect(home.wiring.runningFrom("part-1")).toBe(0);
    const [stopped] = home.wiring.stopFrom("dog", "main");
    expect(stopped).toMatchObject({ id: record.id, total: 8, done: 0, stopped: 3, unstarted: 5 });
    expect(stopped!.threads).toEqual(home.turns.map((turn) => turn.threadId));
    expect(home.wiring.runningFrom("main")).toBe(0);
    for (const turn of home.busyTurns()) home.finish(turn, "finished anyway");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(home.turns).toHaveLength(3);
    expect(home.turns.filter((turn) => turn.threadId === "main")).toHaveLength(0);
    home.wiring.stop();
  });

  it("runs a 60-part swarm a bounded number at a time and gathers every result in one turn", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 10 });
    const record = home.wiring.book.create("dog", "main", input(60));
    home.wiring.pump();
    expect(home.turns).toHaveLength(10);
    for (let round = 0; round < 20 && home.running() > 0; round += 1) {
      for (const turn of home.busyTurns()) home.finish(turn, `reply for ${turn.text.split(" ")[0]}`);
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(home.peak()).toBe(10);
    const parts = home.turns.filter((turn) => turn.threadId !== "main");
    expect(parts).toHaveLength(60);
    const gathers = home.turns.filter((turn) => turn.threadId === "main");
    expect(gathers).toHaveLength(1);
    expect(gathers[0]!.card).toBe(true);
    expect(gathers[0]!.text).toContain("60 of 60 parts done");
    expect(gathers[0]!.text).toContain("reply for PART-60");
    expect(home.main.messages.at(-1)?.kind).toBe("activity");
    home.finish(gathers[0]!, "Every page is fine.");
    expect(home.wiring.book.list().find((entry) => entry.id === record.id)?.gatheredAt).toBeDefined();
    home.wiring.stop();
  });

  it("shares the home limit across several dogs' swarms and fails a part that stops without a reply", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 12, perSwarm: 12 });
    for (let index = 0; index < 3; index += 1) home.wiring.book.create("dog", "main", input(20));
    home.wiring.pump();
    expect(home.turns).toHaveLength(12);
    const counts = home.wiring.book.open().map((record) => record.parts.filter((part) => part.state === "running").length);
    expect(counts).toEqual([4, 4, 4]);
    const silent = home.turns[0]!;
    home.finish(silent);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(home.wiring.book.open()[0]!.parts[0]!.state).toBe("running");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(home.wiring.book.open()[0]!.parts[0]!.state).toBe("running");
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(home.wiring.book.open()[0]!.parts[0]).toMatchObject({ state: "failed", error: "it stopped without a reply" });
    expect(home.running()).toBe(12);
    home.wiring.stop();
  });

  it("keeps two of the dog's parallel chats free for the person and never runs more parts than the dog's limit allows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 20 }, 10);
    home.wiring.book.create("dog", "main", input(60));
    home.wiring.pump();
    expect(home.running()).toBe(8);
    for (let round = 0; round < 20 && home.running() > 0; round += 1) {
      for (const turn of home.busyTurns()) home.finish(turn, "fine");
      await vi.advanceTimersByTimeAsync(600);
      expect(home.running()).toBeLessThanOrEqual(8);
    }
    expect(home.peak()).toBe(8);
    expect(home.turns.filter((turn) => turn.threadId === "main")).toHaveLength(1);
    expect(home.turns.find((turn) => turn.threadId === "main")!.text).toContain("60 of 60 parts done");
    home.wiring.stop();
  });

  it("puts a part refused for a full dog back in line and starts it in the same task later instead of failing it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let refusing = true;
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 4 }, 100, (threadId) => refusing && threadId === "part-2");
    home.wiring.book.create("dog", "main", input(4));
    home.wiring.pump();
    await vi.advanceTimersByTimeAsync(0);
    const record = home.wiring.book.open()[0]!;
    expect(record.parts[1]).toMatchObject({ state: "waiting", threadId: "part-2", tries: 1 });
    expect(record.parts.filter((part) => part.state === "failed")).toHaveLength(0);
    refusing = false;
    await vi.advanceTimersByTimeAsync(5_100);
    expect(record.parts[1]).toMatchObject({ state: "running", threadId: "part-2" });
    expect(home.turns.filter((turn) => turn.threadId === "part-2")).toHaveLength(1);
    home.wiring.stop();
  });

  it("counts parts whose turns are still starting against the dog's limit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 20 }, 10, () => false, true);
    home.wiring.book.create("dog", "main", input(30));
    home.wiring.pump();
    home.wiring.pump();
    home.wiring.pump();
    expect(home.wiring.book.open()[0]!.parts.filter((part) => part.state === "running")).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(home.running()).toBe(8);
    home.wiring.stop();
  });

  it("does not count a part as stopped while its chat keeps showing activity, such as a rate-limit retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    const waiting = home.turns[0]!;
    home.finish(waiting);
    for (let minute = 0; minute < 10; minute += 1) {
      home.note(waiting.threadId, "recovery: trying again soon");
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(home.wiring.book.open()[0]!.parts[0]!.state).toBe("running");
    home.wiring.stop();
  });

  it("starts a part as unattended once its chat is, so what it does still waits for the owner", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const marked = new Set<string>();
    const home = fakeHome(temp(), { parallel: 1, perSwarm: 1 }, 100, () => false, false, undefined, (threadId) => marked.has(threadId));
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    marked.add("main");
    home.finish(home.turns[0]!, "fine");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(home.turns.slice(0, 2).map((turn) => turn.unattended === true)).toEqual([false, true]);
    home.wiring.stop();
  });

  it("starts every part of a pinned dog on its own account", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 20 });
    home.dog.accountPinned = true;
    home.wiring.book.create("dog", "main", input(20));
    home.wiring.pump();
    expect(new Set(home.wiring.book.open()[0]!.parts.map((part) => part.instanceId))).toEqual(new Set(["a"]));
    home.wiring.stop();
  });

  it("does not take the opening line of a failed part as its result, and fails it with the turn's reason", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    home.fail(home.turns[0]!, "Checking now.", "the engine lost its connection");
    home.finish(home.turns[1]!, "Page 2 is fine.");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(home.wiring.book.open()[0]!.parts.map((part) => part.state)).toEqual(["running", "done"]);
    await vi.advanceTimersByTimeAsync(QUIET_PART_MS + 2 * SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(1);
    expect(home.gathers()[0]!.text).toContain("1 of 2 parts done, 1 failed");
    expect(home.gathers()[0]!.text).toContain("the engine lost its connection");
    expect(home.gathers()[0]!.text).not.toContain("Checking now.");
    home.wiring.stop();
  });

  it("leaves a part that waits for a usage reset or a sign-in running, and moves the deadline past the wait", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    const paused = home.turns[0]!;
    home.waiting.add(paused.threadId);
    home.fail(paused, "Checking now.", "usage ran out");
    home.finish(home.turns[1]!, "Page 2 is fine.");
    await vi.advanceTimersByTimeAsync(SWARM_DEADLINE_MS - 60_000);
    expect(home.gathers()).toHaveLength(0);
    home.waiting.delete(paused.threadId);
    home.busy(paused.threadId, true);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(home.gathers()).toHaveLength(0);
    expect(home.wiring.book.open()[0]!.parts[0]!.state).toBe("running");
    home.finish(paused, "Page 1 is broken.");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(home.gathers()).toHaveLength(1);
    expect(home.gathers()[0]!.text).toContain("2 of 2 parts done");
    home.wiring.stop();
  });

  it("passes on what is in once after two hours when only waiting parts are left, then the rest when they finish", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    const paused = home.turns[0]!;
    home.waiting.add(paused.threadId);
    home.fail(paused, "Checking now.", "usage ran out");
    home.finish(home.turns[1]!, "Page 2 is fine.");
    await vi.advanceTimersByTimeAsync(SWARM_DEADLINE_MS + 2 * SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(1);
    expect(home.gathers()[0]!.text).toContain("is not finished: 1 of 2 parts done, and 1 waiting for a usage reset or a sign-in");
    expect(home.gathers()[0]!.text).toContain("Page 2 is fine.");
    expect(home.gathers()[0]!.text).not.toContain("failed or did not finish");
    expect(home.main.messages.at(-1)?.tool?.name).toBe("Swarm parts waiting: 1 of 2 done, passing on what is in");
    home.finish(home.gathers()[0]!, "Page 2 is fine, page 1 is waiting.");
    await vi.advanceTimersByTimeAsync(3 * SWARM_DEADLINE_MS);
    expect(home.gathers()).toHaveLength(1);
    expect(home.wiring.book.open()[0]!.parts[0]!.state).toBe("running");
    home.waiting.delete(paused.threadId);
    home.busy(paused.threadId, true);
    home.finish(paused, "Page 1 is broken.");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(home.gathers()).toHaveLength(2);
    expect(home.gathers()[1]!.text).toContain("2 of 2 parts done");
    expect(home.gathers()[1]!.text).toContain("Page 1 is broken.");
    home.finish(home.gathers()[1]!, "Page 1 is broken.");
    expect(home.wiring.book.open()).toHaveLength(0);
    home.wiring.stop();
  });

  it("gives the slots of waiting parts to parts that have not started, within a swarm, the home and the dog's limit", async () => {
    for (const [parallel, perSwarm, dogLimit] of [[24, 2, 100], [2, 24, 100], [24, 24, 4]] as const) {
      vi.useFakeTimers({ shouldAdvanceTime: false });
      const home = fakeHome(temp(), { parallel, perSwarm }, dogLimit);
      home.wiring.book.create("dog", "main", input(4));
      home.wiring.pump();
      expect(home.turns).toHaveLength(2);
      for (const turn of home.turns.slice()) { home.waiting.add(turn.threadId); home.fail(turn, "Checking now.", "usage ran out"); }
      await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
      expect(home.turns).toHaveLength(4);
      expect(home.gathers()).toHaveLength(0);
      home.wiring.stop();
      vi.useRealTimers();
    }
  });

  it("does not let swarms that only wait for an account stop the dog from starting another", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 24, perSwarm: 24 });
    for (let index = 0; index < 3; index += 1) home.wiring.start(home.dog, "main", input(2));
    expect(home.wiring.start(home.dog, "main", input(2))).toMatchObject({ ok: false });
    for (const turn of home.turns.slice()) { home.waiting.add(turn.threadId); home.fail(turn, "Checking now.", "sign-in needed"); }
    await vi.advanceTimersByTimeAsync(SWARM_DEADLINE_MS + 2 * SWARM_WATCH_MS);
    home.finish(home.gathers()[0]!, "All waiting.");
    expect(home.wiring.start(home.dog, "main", input(2))).toMatchObject({ ok: true });
    home.wiring.stop();
  });

  it("fails a waiting part whose chat was deleted instead of waiting for it for ever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    const paused = home.turns[0]!;
    home.waiting.add(paused.threadId);
    home.finish(home.turns[1]!, "Page 2 is fine.");
    home.busy(paused.threadId, false);
    await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
    home.tasks.delete(paused.threadId);
    await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(1);
    expect(home.gathers()[0]!.text).toContain("it was deleted");
    home.wiring.stop();
  });

  it("does not count a part done while its background helper still works", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    const helped = home.turns[0]!;
    home.helping.add(helped.threadId);
    home.finish(helped, "On it.");
    home.finish(home.turns[1]!, "Page 2 is fine.");
    await vi.advanceTimersByTimeAsync(QUIET_PART_MS + 2 * SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(0);
    home.tasks.get(helped.threadId)!.messages.push({ role: "bot", kind: "text", text: "Page 1 is broken.", at: Date.now(), turnTerminal: true, turnSucceeded: true });
    home.helping.delete(helped.threadId);
    await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
    expect(home.gathers()[0]!.text).toContain("Page 1 is broken.");
    expect(home.gathers()[0]!.text).not.toContain("On it.");
    home.wiring.stop();
  });

  it("holds the results while the chat that started the swarm waits for usage", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.waiting.add("main");
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    for (const turn of home.busyTurns()) home.finish(turn, "fine");
    await vi.advanceTimersByTimeAsync(3 * SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(0);
    expect(home.main.messages).toEqual([]);
    expect(home.wiring.book.open()).toHaveLength(1);
    home.waiting.delete("main");
    await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(1);
    home.finish(home.gathers()[0]!, "Both fine.");
    expect(home.wiring.book.open()).toHaveLength(0);
    home.wiring.stop();
  });

  it("marks the results gathered only once the report turn runs, and tries again when it fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const home = fakeHome(temp(), { parallel: 4, perSwarm: 4 });
    home.refusals.push(new Error("the engine is not ready"));
    home.wiring.book.create("dog", "main", input(2));
    home.wiring.pump();
    for (const turn of home.busyTurns()) home.finish(turn, "fine");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(home.gathers()).toHaveLength(0);
    expect(home.wiring.book.open()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3 * SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(1);
    expect(home.wiring.book.open()).toHaveLength(1);
    home.finish(home.gathers()[0]!);
    await vi.advanceTimersByTimeAsync(3 * SWARM_WATCH_MS);
    expect(home.gathers()).toHaveLength(2);
    expect(home.wiring.book.open()).toHaveLength(1);
    expect(home.main.messages).toHaveLength(1);
    home.finish(home.gathers()[1]!, "Both fine.");
    expect(home.wiring.book.open()).toHaveLength(0);
    home.wiring.stop();
  });

  it("sends a swarm's results again after a restart that cut the report turn before it answered", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    for (const answered of [false, true]) {
      const dataDir = temp();
      const home = fakeHome(dataDir, { parallel: 4, perSwarm: 4 });
      home.wiring.book.create("dog", "main", input(2));
      home.wiring.pump();
      for (const turn of home.busyTurns()) home.finish(turn, "fine");
      await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
      expect(home.gathers()).toHaveLength(1);
      home.wiring.stop();
      const next = fakeHome(dataDir, { parallel: 4, perSwarm: 4 });
      if (answered) next.main.messages.push({ role: "bot", kind: "text", text: "Both fine.", at: Date.now() });
      await vi.advanceTimersByTimeAsync(SWARM_WATCH_MS);
      expect(next.gathers()).toHaveLength(answered ? 0 : 1);
      expect(next.wiring.book.open()).toHaveLength(answered ? 0 : 1);
      next.wiring.stop();
    }
  });
});
