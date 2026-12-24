import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RoutineManager, type RoutineManagerOptions } from "../routines.ts";
import { beginStart, FAILED_STARTS_WINDOW_MS, HEALTHY_RUN_MS, safeModeSwitchedOn, START_MARKER_FILE, type SignalHost } from "./safe-mode.ts";

let dir: string;
const NOW = 1_800_000_000_000;

function switchTo(value: unknown) {
  writeFileSync(join(dir, "config.json"), JSON.stringify({ features: { safeMode: value } }));
}

function fakeHost() {
  const listeners = new Map<NodeJS.Signals, Array<(signal: NodeJS.Signals) => void>>();
  const killed: NodeJS.Signals[] = [];
  const host: SignalHost = {
    pid: 4242,
    on: (signal, listener) => listeners.set(signal, [...(listeners.get(signal) ?? []), listener]),
    removeListener: (signal, listener) => listeners.set(signal, (listeners.get(signal) ?? []).filter((each) => each !== listener)),
    listenerCount: (signal) => listeners.get(signal)?.length ?? 0,
    kill: (_pid, signal) => killed.push(signal),
  };
  return { host, killed, send: (signal: NodeJS.Signals) => { for (const listener of listeners.get(signal) ?? []) listener(signal); }, count: (signal: NodeJS.Signals) => host.listenerCount(signal) };
}

const start = (at: number, extra: Parameters<typeof beginStart>[1] = {}) => beginStart(dir, { now: () => at, host: fakeHost().host, log: () => {}, ...extra });
const marked = () => (JSON.parse(readFileSync(join(dir, START_MARKER_FILE), "utf8")) as { starts: number[] }).starts;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-safe-mode-"));
  switchTo(true);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("safe mode switch", () => {
  it("is on only when the switch is exactly true", () => {
    expect(safeModeSwitchedOn(dir)).toBe(true);
    for (const value of [false, "true", 1, null, undefined]) {
      switchTo(value);
      expect(safeModeSwitchedOn(dir)).toBe(false);
    }
    writeFileSync(join(dir, "config.json"), "{ not json");
    expect(safeModeSwitchedOn(dir)).toBe(false);
    rmSync(join(dir, "config.json"));
    expect(safeModeSwitchedOn(dir)).toBe(false);
  });

  it("changes nothing while off", () => {
    switchTo(false);
    const signals = fakeHost();
    for (let attempt = 0; attempt < 5; attempt++) expect(beginStart(dir, { host: signals.host }).active).toBe(false);
    const run = beginStart(dir, { host: signals.host });
    expect(run.health()).toEqual({});
    expect(existsSync(join(dir, START_MARKER_FILE))).toBe(false);
    expect(signals.count("SIGTERM") + signals.count("SIGINT")).toBe(0);
  });
});

describe("counting starts", () => {
  it("starts in safe mode after three starts that never became healthy, and stays there while they keep failing", () => {
    expect([0, 1, 2].map((minute) => start(NOW + minute * 60_000).active)).toEqual([false, false, false]);
    const fourth = start(NOW + 3 * 60_000);
    expect(fourth.active).toBe(true);
    expect(fourth.health()).toEqual({ safeMode: true });
    expect(fourth.notice).toContain("3 times in a row");
    expect(start(NOW + 4 * 60_000).active).toBe(true);
    expect(marked().length).toBe(3);
  });

  it("forgets starts older than the window", () => {
    start(NOW);
    start(NOW + 1);
    start(NOW + 2);
    expect(start(NOW + FAILED_STARTS_WINDOW_MS + 1).active).toBe(false);
  });

  it("clears once the server has answered and stayed up, and not before", async () => {
    vi.useFakeTimers();
    for (const attempt of [0, 1, 2]) start(NOW + attempt);
    let answering = false;
    const run = start(NOW + 3, { probe: async () => { if (!answering) throw new Error("not yet"); } });
    run.answering("http://127.0.0.1:1/api/health");
    await vi.advanceTimersByTimeAsync(HEALTHY_RUN_MS * 2);
    expect(marked().length).toBe(3);
    answering = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(HEALTHY_RUN_MS - 1);
    expect(existsSync(join(dir, START_MARKER_FILE))).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(existsSync(join(dir, START_MARKER_FILE))).toBe(false);
    expect(run.active).toBe(true);
    expect(start(NOW + 4).active).toBe(false);
  });

  it("never counts a stop by signal or by the server's own shutdown", () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const signals = fakeHost();
      const run = beginStart(dir, { now: () => NOW + attempt, host: signals.host, log: () => {} });
      expect(run.active).toBe(false);
      if (attempt % 3 === 0) run.stopped();
      else signals.send(attempt % 3 === 1 ? "SIGTERM" : "SIGINT");
      expect(existsSync(join(dir, START_MARKER_FILE))).toBe(false);
    }
  });

  it("still ends the process for a signal nothing else handles, and leaves it to a later handler otherwise", () => {
    const alone = fakeHost();
    beginStart(dir, { host: alone.host, log: () => {} });
    alone.send("SIGTERM");
    expect(alone.killed).toEqual(["SIGTERM"]);
    expect(alone.count("SIGTERM")).toBe(0);

    const shared = fakeHost();
    beginStart(dir, { host: shared.host, log: () => {} });
    let handled = 0;
    shared.host.on("SIGTERM", () => handled++);
    shared.send("SIGTERM");
    expect(handled).toBe(1);
    expect(shared.killed).toEqual([]);
  });

  it("starts normally on a damaged or unwritable marker", () => {
    writeFileSync(join(dir, START_MARKER_FILE), "{ damaged");
    expect(start(NOW).active).toBe(false);
    expect(marked()).toEqual([NOW]);

    rmSync(join(dir, START_MARKER_FILE));
    mkdirSync(join(dir, START_MARKER_FILE, "in-the-way"), { recursive: true });
    const lines: string[] = [];
    const signals = fakeHost();
    const run = beginStart(dir, { host: signals.host, log: (line) => lines.push(line) });
    expect(run.active).toBe(false);
    expect(() => run.stopped()).not.toThrow();
    expect(lines.join("\n")).toContain("could not be noted");
  });
});

describe("routines while safe mode holds", () => {
  function routines(held: () => boolean, state: () => "ready" | "busy" = () => "ready") {
    let now = NOW;
    let thread = 0;
    const started: string[] = [];
    const options: RoutineManagerOptions = {
      file: join(dir, "routines.json"),
      now: () => now,
      emit: () => {},
      botState: state,
      goalState: () => "ready",
      conversationFor: () => `thread-${++thread}`,
      startTurn: async (_botId, _threadId, prompt) => { started.push(prompt); },
      automaticHeld: held,
    };
    const manager = new RoutineManager(options);
    return { manager, options, started, setNow: (value: number) => { now = value; } };
  }

  it("starts nothing by schedule, changes nothing about the schedule, and still runs what the person asks for", async () => {
    let held = true;
    const h = routines(() => held);
    const scheduled = h.manager.create({ name: "Morning", prompt: "scheduled", botId: "dog", schedule: { type: "once", at: NOW + 60_000 } });
    const asked = h.manager.create({ name: "Asked", prompt: "asked", botId: "dog", schedule: { type: "once", at: NOW + 3_600_000 } });
    h.setNow(NOW + 120_000);
    await h.manager.tick();
    expect(h.started).toEqual([]);
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.manager.listRoutines().find((routine) => routine.id === scheduled.id)).toMatchObject({ enabled: true, nextRunAt: NOW + 60_000 });

    h.manager.runNow(asked.id);
    await h.manager.tick();
    await vi.waitFor(() => expect(h.started).toHaveLength(1));
    expect(h.started[0]).toContain("asked");

    held = false;
    await h.manager.tick();
    await vi.waitFor(() => expect(h.started).toHaveLength(2));
    expect(h.started[1]).toContain("scheduled");
  });

  it("does not report held runs or overdue routines as work, so the home can restart or sleep", async () => {
    let held = false;
    const h = routines(() => held, () => "busy");
    h.manager.create({ name: "Queued", prompt: "queued", botId: "dog", schedule: { type: "once", at: NOW + 60_000 } });
    h.setNow(NOW + 120_000);
    await h.manager.tick();
    expect(h.manager.listRuns().map((run) => run.status)).toEqual(["queued"]);
    expect(h.manager.wakeHold()).toEqual({ hold: true, reason: "running" });
    h.manager.create({ name: "Overdue", prompt: "overdue", botId: "dog", schedule: { type: "once", at: NOW + 180_000 } });
    const later = h.manager.create({ name: "Later", prompt: "later", botId: "dog", schedule: { type: "once", at: NOW + 600_000 } });
    held = true;
    h.setNow(NOW + 240_000);
    expect(h.manager.wakeHold()).toEqual({ hold: true, reason: "due", at: later.nextRunAt });
  });
});

it("holds only what started before a safe-mode start", () => {
  for (let attempt = 0; attempt < 3; attempt++) start(NOW + attempt);
  const safe = start(NOW + 100);
  expect([safe.holds(NOW + 99), safe.holds(NOW + 100)]).toEqual([true, false]);
  switchTo(false);
  expect(start(NOW + 200).holds(0)).toBe(false);
});
