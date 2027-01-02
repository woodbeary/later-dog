import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { WireMessage } from "../../shared/wire.ts";
import { HelperBoard } from "./helper-board.ts";
import { noteLeftRunning, onLeftRunning, processLines, stillRunningScript } from "./left-running.ts";
import { createStillRunning, holdsOpenCard, LONG_RUNNING_MS, type StillRunningHost } from "./still-running.ts";

const MAC_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const mine = { botId: "dog", threadId: "chat" };

const report = (body: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const started = (command: string) => ({ action: "run_command" as const, command });

function harness(over: Partial<StillRunningHost> = {}) {
  const state = { now: 1_000_000, free: true, busy: false, waiting: false, macRunning: true as boolean, computer: "" as string | null };
  const asked: { threadId: string; prompt: string; how: "start" | "steer" }[] = [];
  const probes: string[] = [];
  const tracker = createStillRunning({
    dog: () => "dog",
    request: () => "message",
    free: () => state.free,
    busy: () => state.busy,
    waitsOnPerson: () => state.waiting,
    steer: (_bot, threadId, prompt) => { asked.push({ threadId, prompt, how: "steer" }); return Promise.resolve(); },
    start: async (_bot, threadId, prompt) => { asked.push({ threadId, prompt, how: "start" }); },
    runs: () => [],
    commands: () => [],
    computer: async (_bot, script) => { probes.push(script); return state.computer; },
    now: () => state.now,
    log: () => {},
    ...over,
  });
  const probe = async () => { probes.push("mac"); return report({ command_id: MAC_ID, running: state.macRunning }); };
  const leaveOnMac = (who = mine, id = MAC_ID, command = "pnpm dev") => tracker.mac(who, started(command), report({ command_id: id, running: true }), probe);
  return { tracker, state, asked, probes, probe, leaveOnMac };
}

describe("asking a dog about what it left running", () => {
  it("says nothing, and checks nothing, when a turn ends with nothing left over", async () => {
    const { tracker, asked, probes, probe } = harness();
    tracker.mac(mine, started("ls"), report({ command_id: MAC_ID, running: false }), probe);
    await tracker.ended("chat");
    await tracker.sweep();
    expect(asked).toEqual([]);
    expect(probes).toEqual([]);
  });

  it("asks once at the end of a turn about a Mac command still going, with how to close it", async () => {
    const { tracker, asked, leaveOnMac } = harness();
    leaveOnMac();
    await tracker.ended("chat");
    await tracker.ended("chat");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.how).toBe("start");
    expect(asked[0]!.prompt).toContain('a command on the Mac, 1 min: "pnpm dev"');
    expect(asked[0]!.prompt).toContain(`command_stop on the Mac with command_id ${MAC_ID}`);
    expect(asked[0]!.prompt).toContain("Never close anything you did not start.");
  });

  it("does not prompt about a command that has finished by itself", async () => {
    const { tracker, state, asked, leaveOnMac } = harness();
    leaveOnMac();
    state.macRunning = false;
    await tracker.ended("chat");
    expect(asked).toEqual([]);
  });

  it("forgets a command the dog read to its end or stopped", async () => {
    const { tracker, asked, probes, probe, leaveOnMac } = harness();
    leaveOnMac();
    tracker.mac(mine, { action: "command_output", command_id: MAC_ID }, report({ command_id: MAC_ID, running: false }), probe);
    leaveOnMac(mine, OTHER_ID);
    tracker.mac(mine, { action: "command_stop", command_id: OTHER_ID }, report({ command_id: OTHER_ID, running: false }), probe);
    await tracker.ended("chat");
    expect(asked).toEqual([]);
    expect(probes).toEqual([]);
  });

  it("does not ask while the dog waits on the person, and asks once the person has answered", async () => {
    const { tracker, state, asked, probes, leaveOnMac } = harness();
    leaveOnMac();
    state.waiting = true;
    await tracker.ended("chat");
    state.now += LONG_RUNNING_MS;
    await tracker.sweep();
    expect(asked).toEqual([]);
    expect(probes).toEqual([]);
    state.waiting = false;
    await tracker.sweep();
    expect(asked).toHaveLength(1);
  });

  it("does not steer into a running turn that waits on the person", async () => {
    const { tracker, state, asked, leaveOnMac } = harness();
    leaveOnMac();
    Object.assign(state, { free: false, busy: true, waiting: true });
    state.now += LONG_RUNNING_MS;
    await tracker.sweep();
    expect(asked).toEqual([]);
  });

  it("does not ask when a card opens while it is still looking", async () => {
    const { tracker, state, asked, probe } = harness();
    tracker.mac(mine, started("pnpm dev"), report({ command_id: MAC_ID, running: true }), async () => { state.waiting = true; return probe(); });
    await tracker.ended("chat");
    expect(asked).toEqual([]);
  });

  it("asks again only once, after an hour, about something the dog chose to keep", async () => {
    const { tracker, state, asked, leaveOnMac } = harness();
    leaveOnMac();
    await tracker.ended("chat");
    await tracker.sweep();
    expect(asked).toHaveLength(1);
    state.now += LONG_RUNNING_MS;
    await tracker.sweep();
    state.now += LONG_RUNNING_MS * 3;
    await tracker.sweep();
    await tracker.ended("chat");
    expect(asked).toHaveLength(2);
    expect(asked[1]!.prompt).toContain("60 min");
  });

  it("steers a long background command or computer run into the turn that is waiting on it, and leaves fresh ones alone", async () => {
    const board = new HelperBoard(() => 1_000_000);
    board.update("chat", { id: "bg1", kind: "agent", label: "watch the build", state: "running", background: true, command: true, startedAt: 1_000_000 });
    board.update("chat", { id: "helper", kind: "agent", label: "a helper, not a command", state: "running", background: true, startedAt: 1_000_000 });
    const { tracker, state, asked } = harness({
      commands: (threadId) => board.commands(threadId),
      runs: (threadId) => threadId === "chat" ? [{ id: "0a1b2c3d", words: "python3 -m http.server", startedAt: 1_000_000 }] : [],
    });
    state.free = false;
    state.busy = true;
    tracker.watch("chat");
    await tracker.ended("chat");
    await tracker.sweep();
    expect(asked).toEqual([]);
    state.now += 5 * LONG_RUNNING_MS;
    await tracker.sweep();
    await tracker.sweep();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.how).toBe("steer");
    expect(asked[0]!.prompt).toContain('a background command, 5 h: "watch the build". To close it: stop background task bg1');
    expect(asked[0]!.prompt).toContain("LATERDOG_RUN_ID=0a1b2c3d");
    expect(asked[0]!.prompt).not.toContain("a helper, not a command");
  });

  it("lists only what this chat started", async () => {
    const { tracker, asked, leaveOnMac } = harness();
    leaveOnMac(mine, MAC_ID, "pnpm dev");
    leaveOnMac({ botId: "other", threadId: "elsewhere" }, OTHER_ID, "someone elses server");
    await tracker.ended("chat");
    expect(asked[0]!.prompt).not.toContain("someone elses server");
    expect(asked[0]!.prompt).not.toContain(OTHER_ID);
  });

  it("waits while the chat is not free, without probing, and stays quiet once the person has stopped it", async () => {
    let request: string | undefined = "message";
    const { tracker, state, asked, probes, leaveOnMac } = harness({ request: () => request });
    leaveOnMac();
    state.free = false;
    await tracker.ended("chat");
    expect(probes).toEqual([]);
    state.free = true;
    request = undefined;
    await tracker.ended("chat");
    expect(asked).toEqual([]);
    request = "message";
    await tracker.ended("chat");
    expect(asked).toHaveLength(1);
  });

  it("asks at the next check about what it could not ask about as the turn ended", async () => {
    const { tracker, state, asked, leaveOnMac } = harness();
    leaveOnMac();
    state.free = false;
    await tracker.ended("chat");
    await tracker.sweep();
    expect(asked).toEqual([]);
    state.free = true;
    await tracker.sweep();
    await tracker.sweep();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toContain(MAC_ID);
  });

  it("asks about a process an exec left on the computer only while it is still there", async () => {
    const { tracker, state, asked } = harness();
    const stop = onLeftRunning((found, who) => tracker.computerLeft(found, who));
    noteLeftRunning({ via: "exec", computer: "box", command: "serve &", processes: [{ pid: 4242, command: "python3 serve.py" }, { pid: 4243, command: "node watch.js" }] }, mine);
    stop();
    state.computer = "4242\tpython3 serve.py\n4243\tsomething else now\n";
    await tracker.ended("chat");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toContain("run `kill 4242` on your cloud computer");
    expect(asked[0]!.prompt).not.toContain("4243");
  });

  it("keeps quiet when the computer cannot be checked, and forgets processes once it is not running", async () => {
    const { tracker, state, asked } = harness();
    tracker.computerLeft({ via: "exec", computer: "box", command: "serve &", processes: [{ pid: 4242, command: "python3 serve.py" }] }, mine);
    state.computer = null;
    await tracker.ended("chat");
    state.computer = "";
    await tracker.ended("chat");
    state.computer = "4242\tpython3 serve.py\n";
    await tracker.ended("chat");
    expect(asked).toEqual([]);
  });

  it("names the dog's own commands, and no one else's, when the Mac is full", () => {
    const { tracker, leaveOnMac } = harness();
    const full = () => new Error("12 commands are already running on this Mac. Check or stop one (command_output, command_stop) before starting another.");
    expect((tracker.macFull("dog", full()) as Error).message).toContain("later.dog has none on record as started by you");
    leaveOnMac();
    leaveOnMac({ botId: "other", threadId: "elsewhere" }, OTHER_ID, "someone elses server");
    const told = (tracker.macFull("dog", full()) as Error).message;
    expect(told).toContain(MAC_ID);
    expect(told).toContain("Do not stop any you did not start.");
    expect(told).not.toContain(OTHER_ID);
    const unrelated = new Error("offline");
    expect(tracker.macFull("dog", unrelated)).toBe(unrelated);
    expect(unrelated.message).toBe("offline");
  });
});

describe("a card that still waits on the person", () => {
  const holds = (message: Record<string, unknown>) => holdsOpenCard(message as unknown as WireMessage);
  const approval = (over: Record<string, unknown> = {}) => ({ card: { requestId: "r", tool: "Bash", title: "Run it?", subtitle: "", options: [], ...over } });
  const connector = (over: Record<string, unknown> = {}) => ({ connector: { status: "pending", ...over } });
  const secret = (over: Record<string, unknown> = {}) => ({ secret: { label: "API key", ...over } });
  const form = (status: string) => ({ secureForm: { title: "Sign in", status } });
  const takeover = (status: string) => ({ card: { takeoverRequest: { step: "Sign in", status } } });
  const device = (status: string) => ({ card: { deviceApproval: { service: "Example", status } } });

  it.each([
    ["an approval", approval()], ["a question the dog asked", approval({ tool: undefined, requestType: "question" })], ["a connector card", connector()], ["a secret request", secret()],
    ["an open Secure Form", form("open")], ["a Secure Form being filled", form("sending")],
    ["a take-over", takeover("waiting")], ["a take-over the person holds", takeover("in-control")], ["a device sign-in", device("waiting")],
  ])("counts %s", (_name, message) => {
    expect(holds(message)).toBe(true);
  });

  it.each([
    ["an answered approval", approval({ answered: "allow" })], ["an expired approval", approval({ expired: true })],
    ["a connected connector", connector({ status: "connected" })], ["a dismissed connector", connector({ dismissed: true })],
    ["a provided secret", secret({ provided: true })], ["a replaced secret request", secret({ superseded: true })],
    ["a filled Secure Form", form("filled")], ["a Secure Form answered in chat", form("replied")],
    ["a finished take-over", takeover("done")], ["an approved device sign-in", device("approved")],
    ["a plain message", { role: "bot", text: "done" }],
  ])("does not count %s", (_name, message) => {
    expect(holds(message)).toBe(false);
  });
});

describe("the check for processes that are still there", () => {
  it.runIf(existsSync("/proc/self/cmdline"))("prints a live process and nothing for one that has gone", async () => {
    const child = spawn("sleep", ["30"]);
    const gone = spawnSync("true").pid;
    await new Promise((resolve) => child.once("spawn", resolve));
    const run = () => processLines(spawnSync("bash", ["-c", stillRunningScript([child.pid!, gone])], { encoding: "utf8" }).stdout);
    try {
      expect(readFileSync(`/proc/${child.pid}/cmdline`, "utf8")).toContain("sleep");
      expect(run()).toEqual([{ pid: child.pid, command: "sleep 30" }]);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
