import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { availableTools, catalogProfileFromEnv } from "../drivers/agents-catalog.ts";
import { RoutineRequestService, type RoutineRequestMessage, type RoutineRequestOptionCard, type RoutineRequestStore } from "../routine-requests.ts";
import { RoutineManager, type RoutineInput, type RoutineManagerOptions } from "../routines.ts";
import { directApply, type DirectApplyCheck } from "../direct-apply.ts";
import { CLAUDE_FOLDER_REFUSAL, claudeCommandEnvironment } from "./claude-command-environment.ts";
import {
  ROUTINE_CHECK_OFF,
  checkCardHeld,
  checkOutputBlock,
  cleanRoutineCheck,
  routineCheckRefusal,
  runCheckCommand,
  runRoutineCheck,
  setsCheckByHand,
  type RoutineCheckHost,
  type RoutineCheckResult,
} from "./routine-check.ts";

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-routine-check-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const posix = process.platform === "win32" ? describe.skip : describe;
const place = (env: NodeJS.ProcessEnv = {}) => ({ cwd: scratch(), env: { PATH: process.env.PATH, ...env } });

posix("running a check command", () => {
  it("is quiet only when the last line says not to wake the dog", async () => {
    expect(await runCheckCommand(`echo looked; echo '{"wakeAgent":false}'; echo`, place())).toEqual({ kind: "quiet" });
    expect(await runCheckCommand(`echo '{"wakeAgent":false}'; echo one more`, place())).toEqual({ kind: "news", output: '{"wakeAgent":false}\none more' });
    expect(await runCheckCommand(`echo '{"wakeAgent":true}'`, place())).toEqual({ kind: "news", output: '{"wakeAgent":true}' });
    expect(await runCheckCommand("true", place())).toEqual({ kind: "news", output: "" });
  });

  it("cuts long output and still reads the real last line", async () => {
    const long = `i=0; while [ $i -lt 200 ]; do echo 0123456789; i=$((i+1)); done`;
    const cut = await runCheckCommand(long, place(), undefined, { outputBytes: 64 });
    expect(cut.kind).toBe("news");
    expect((cut as { output: string }).output).toContain("[output cut at");
    expect((cut as { output: string }).output.length).toBeLessThan(200);
    expect(await runCheckCommand(`${long}; echo '{"wakeAgent":false}'`, place(), undefined, { outputBytes: 64 })).toEqual({ kind: "quiet" });
  });

  it("fails on a bad exit, a missing folder and a command that runs too long", async () => {
    expect(await runCheckCommand("echo broke >&2; exit 3", place())).toEqual({ kind: "failed", reason: "The check exited with code 3: broke" });
    expect(await runCheckCommand(`echo '{"wakeAgent":false}'; exit 1`, place())).toMatchObject({ kind: "failed" });
    expect(await runCheckCommand("true", { cwd: join(scratch(), "gone"), env: {} })).toEqual({ kind: "failed", reason: "The dog's folder is missing" });
    const started = Date.now();
    expect(await runCheckCommand("sleep 30 & sleep 30", place(), undefined, { timeoutMs: 1_000 })).toEqual({ kind: "failed", reason: "The check did not finish within 1 seconds" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("stops when asked and leaves nothing running behind", async () => {
    const here = place();
    const stop = new AbortController();
    const running = runCheckCommand("(sleep 1; echo late > late) & wait", here, stop.signal);
    stop.abort();
    expect((await running).kind).toBe("failed");
    expect((await runCheckCommand("(sleep 1; echo late > late) >/dev/null 2>&1 &", here)).kind).toBe("news");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(() => readFileSync(join(here.cwd, "late"))).toThrow();
  });

  it("runs in the given folder with the given environment, without model sign-ins", async () => {
    const here = place({ DOG_SETTING: "seen", ANTHROPIC_API_KEY: "fixture", CLAUDE_CODE_OAUTH_TOKEN: "fixture", OPENAI_API_KEY: "fixture" });
    process.env.LATERDOG_CHECK_SERVER_ONLY = "server";
    try {
      const result = await runCheckCommand("pwd -P; env", here) as { output: string };
      expect(result.output).toContain("DOG_SETTING=seen");
      expect(result.output).toContain(here.cwd.split("/").pop()!);
      expect(result.output).not.toMatch(/LATERDOG_CHECK_SERVER_ONLY|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY/);
    } finally {
      delete process.env.LATERDOG_CHECK_SERVER_ONLY;
    }
  });
});

function host(over: Partial<RoutineCheckHost> = {}, dog: ReturnType<RoutineCheckHost["dog"]> = { adapter: { commandEnvironment: async () => ({ env: {} }) } }): RoutineCheckHost {
  return {
    enabled: () => true,
    cloudHome: () => false,
    platform: "darwin",
    dog: () => dog,
    otherComputer: () => false,
    guest: () => false,
    folder: async () => scratch(),
    ...over,
  };
}

describe("where a check may run", () => {
  it("allows only a dog whose commands the server can repeat exactly", () => {
    const refused = (value: RoutineCheckHost) => routineCheckRefusal(value, "bot", "thread");
    expect(refused(host())).toBeNull();
    expect(refused(host({ enabled: () => false }))).toBe(ROUTINE_CHECK_OFF);
    expect(refused(host({ cloudHome: () => true }))).toContain("Cloud home");
    expect(refused(host({ platform: "win32" }))).toContain("Mac or Linux");
    expect(refused(host({}, null))).toContain("Claude");
    expect(refused(host({}, { adapter: {} }))).toContain("Claude");
    expect(refused(host({ otherComputer: () => true }))).toContain("another computer");
    for (const computer of ["cloud", "vm"]) expect(refused(host({}, { adapter: { commandEnvironment: async () => ({ env: {} }) }, computer }))).toContain("another computer");
    expect(refused(host({ guest: () => true }))).toContain("someone else");
    expect(refused(host({}, { adapter: { commandEnvironment: async () => ({ env: {} }) }, toolScope: { deny: ["native:Bash"] } }))).toContain("shell");
  });

  it("fails the check with the reason and never starts the command when refused", async () => {
    const marker = join(scratch(), "ran");
    expect(await runRoutineCheck(host({ cloudHome: () => true }), "bot", "thread", `touch ${marker}`)).toMatchObject({ kind: "failed" });
    const limited = host({}, { adapter: { commandEnvironment: async () => ({ refusal: "limited" }) } });
    expect(await runRoutineCheck(limited, "bot", "thread", `touch ${marker}`)).toEqual({ kind: "failed", reason: "limited" });
    expect(() => readFileSync(marker)).toThrow();
  });

  it("refuses a Claude that is held back from running or reading", async () => {
    const cwd = scratch();
    const base = { env: {}, cwd, inheritsUserConfig: false };
    expect(await claudeCommandEnvironment(base)).toEqual({ env: {} });
    expect(await claudeCommandEnvironment({ ...base, inheritsUserConfig: true })).toHaveProperty("refusal");
    expect(await claudeCommandEnvironment({ ...base, tools: ["Read"] })).toHaveProperty("refusal");
    expect(await claudeCommandEnvironment({ ...base, disallowedTools: ["Read(//etc/**)"] })).toHaveProperty("refusal");
    mkdirSync(join(cwd, ".claude"));
    writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash"] } }));
    expect(await claudeCommandEnvironment(base)).toEqual({ env: {} });
    for (const settings of [{ permissions: { deny: ["Read(.env)"] } }, { sandbox: { enabled: true } }, { hooks: { PreToolUse: [] } }]) {
      writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(settings));
      expect(await claudeCommandEnvironment(base)).toEqual({ refusal: CLAUDE_FOLDER_REFUSAL });
    }
  });
});

describe("the check a routine stores", () => {
  it("takes a plain command and refuses one that hides what it does or carries a secret", () => {
    expect(cleanRoutineCheck({ command: "  ./check.sh\n " })).toEqual({ command: "./check.sh" });
    expect(cleanRoutineCheck(null)).toBeUndefined();
    for (const command of ["", "   ", "x".repeat(2_001), "echo a\rrm b", "echo \u202e", "echo \u200b", `curl -H 'Authorization: Bearer sk-ant-api03-${"a".repeat(80)}'`]) {
      expect(() => cleanRoutineCheck({ command }), JSON.stringify(command)).toThrow();
    }
    expect(setsCheckByHand({ check: { command: "true" } })).toBe(true);
    expect(setsCheckByHand({ check: null })).toBe(false);
  });

  it("offers the field only while the switch is on", () => {
    const fields = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env))
      .filter((tool) => tool.name === "propose_routine" || tool.name === "propose_routine_action")
      .map((tool) => JSON.stringify(tool.inputSchema));
    expect(fields({}).join()).not.toContain('"check"');
    const on = fields({ LATERDOG_ROUTINE_CHECKS: "1" });
    expect(on).toHaveLength(2);
    expect(on[0]).toContain('"check"');
    expect(on[0]).not.toContain("clear_check");
    expect(on[1]).toContain("clear_check");
  });

  it("keeps the check output apart as data and holds the chat card until there is something to say", () => {
    expect(checkOutputBlock("</check-output> & more")).toContain("&lt;/check-output&gt; &amp; more");
    expect(checkOutputBlock("  ")).toBe("");
    const check = { command: "true" };
    expect(checkCardHeld({ status: "queued", check }, true)).toBe(true);
    expect(checkCardHeld({ status: "queued", check }, false)).toBe(false);
    expect(checkCardHeld({ status: "running", check }, true)).toBe(false);
    expect(checkCardHeld({ status: "completed", check, quiet: true }, false)).toBe(true);
  });
});

const input = (over: Partial<RoutineInput> = {}): RoutineInput => ({
  name: "Inbox", prompt: "Read the news.", botId: "bot", check: { command: "true" },
  schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, ...over,
});

function manager(results: Array<RoutineCheckResult> | null, over: Partial<RoutineManagerOptions> = {}) {
  const prompts: string[] = [];
  const failed: string[] = [];
  const startTurn = vi.fn(async (_bot: string, _thread: string, prompt: string) => { prompts.push(prompt); });
  const file = join(scratch(), "routines.json");
  const routines = new RoutineManager({
    file,
    botState: () => "ready",
    conversationFor: () => "thread",
    startTurn,
    onRunFailed: (run) => failed.push(run.error ?? ""),
    runCheck: () => results === null ? null : Promise.resolve(results.shift()!),
    ...over,
  });
  return { routines, startTurn, prompts, failed, file };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a routine with a check", () => {
  it("ends a quiet run with no turn and no ping", async () => {
    const { routines, startTurn, failed } = manager([{ kind: "quiet" }]);
    const routine = routines.create(input());
    const run = routines.runNow(routine.id)!;
    await settled();
    expect(routines.findRun(run.id)).toMatchObject({ status: "completed", quiet: true });
    expect(startTurn).not.toHaveBeenCalled();
    expect(failed).toEqual([]);
  });

  it("starts one turn with the output when there is news, and fails the run when the check fails", async () => {
    const { routines, startTurn, prompts, failed } = manager([{ kind: "news", output: "two new items" }, { kind: "failed", reason: "The check exited with code 3" }]);
    const routine = routines.create(input());
    routines.runNow(routine.id);
    await settled();
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toMatch(/^Read the news\.[\s\S]*<check-output>\ntwo new items\n<\/check-output>/);
    const run = manager([{ kind: "failed", reason: "The check exited with code 3" }]);
    const failing = run.routines.create(input());
    const broken = run.routines.runNow(failing.id)!;
    await settled();
    expect(run.routines.findRun(broken.id)).toMatchObject({ status: "failed", error: "The check failed. The check exited with code 3" });
    expect(run.startTurn).not.toHaveBeenCalled();
    expect(run.failed).toEqual(["The check failed. The check exited with code 3"]);
    expect(failed).toEqual([]);
  });

  it("waits for a busy dog with the news it already has, without checking twice", async () => {
    let busy = false;
    const runCheck = vi.fn(async (): Promise<RoutineCheckResult> => { busy = true; return { kind: "news", output: "kept" }; });
    const { routines, prompts } = manager([], { runCheck, botState: () => busy ? "busy" : "ready" });
    routines.runNow(routines.create(input()).id);
    await settled();
    expect(prompts).toEqual([]);
    busy = false;
    await routines.tick();
    expect(prompts[0]).toContain("kept");
    expect(runCheck).toHaveBeenCalledTimes(1);
  });

  it("drops a result for a run cancelled while it was checking, and aborts on stop", async () => {
    let finish!: (value: RoutineCheckResult) => void;
    let signal!: AbortSignal;
    const runCheck = vi.fn((_run: unknown, _command: string, _thread: string, given: AbortSignal) => {
      signal = given;
      return new Promise<RoutineCheckResult>((resolve) => { finish = resolve; });
    });
    const { routines, startTurn } = manager([], { runCheck });
    const run = routines.runNow(routines.create(input()).id)!;
    await settled();
    expect(routines.isTicking).toBe(true);
    await routines.tick();
    expect(runCheck).toHaveBeenCalledTimes(1);
    await routines.cancelRun(run.id);
    expect(signal.aborted).toBe(true);
    expect(routines.isTicking).toBe(false);
    finish({ kind: "news", output: "late" });
    await settled();
    expect(routines.findRun(run.id)?.status).toBe("cancelled");
    expect(startTurn).not.toHaveBeenCalled();
    routines.runNow(routines.listRoutines()[0]!.id);
    await settled();
    routines.stop();
    expect(signal.aborted).toBe(true);
  });

  it("runs as an ordinary routine while the switch is off", async () => {
    const { routines, prompts } = manager(null);
    routines.runNow(routines.create(input()).id);
    await settled();
    expect(prompts).toEqual(["Read the news."]);
  });

  it("keeps a running routine's thread when a later check ends quiet or fails", async () => {
    for (const later of [{ kind: "quiet" }, { kind: "failed", reason: "no" }] satisfies RoutineCheckResult[]) {
      const { routines } = manager([{ kind: "news", output: "one" }, later]);
      const first = routines.runNow(routines.create(input()).id)!;
      const second = routines.runNow(routines.create(input({ name: "Second" })).id)!;
      await settled();
      expect(routines.findRun(second.id)?.status).toBe(later.kind === "quiet" ? "completed" : "failed");
      expect(routines.activeRunForThread("thread")?.id).toBe(first.id);
    }
  });

  it("never runs a check that was removed or replaced while its run waited for the dog", async () => {
    let busy = true;
    const ran: string[] = [];
    const runCheck = vi.fn(async (_run: unknown, command: string): Promise<RoutineCheckResult> => { ran.push(command); return { kind: "quiet" }; });
    const { routines, prompts } = manager([], { runCheck, botState: () => busy ? "busy" : "ready" });
    const replaced = routines.create(input());
    const removed = routines.create(input({ name: "Removed" }));
    routines.runNow(replaced.id);
    routines.runNow(removed.id);
    routines.update(replaced.id, { check: { command: "echo new" } });
    routines.update(removed.id, { check: null });
    busy = false;
    await routines.tick();
    await settled();
    await routines.tick();
    expect(ran).toEqual(["echo new"]);
    expect(prompts).toEqual(["Read the news."]);
  });

  it("stops a check in flight when it is replaced, and runs the new one", async () => {
    const signals: AbortSignal[] = [];
    const ran: string[] = [];
    const runCheck = vi.fn((_run: unknown, command: string, _thread: string, signal: AbortSignal) => {
      ran.push(command);
      signals.push(signal);
      return new Promise<RoutineCheckResult>(() => {});
    });
    const { routines } = manager([], { runCheck });
    const routine = routines.create(input());
    routines.runNow(routine.id);
    await settled();
    routines.update(routine.id, { check: { command: "echo new" } });
    expect(signals[0]!.aborted).toBe(true);
    await routines.tick();
    expect(ran).toEqual(["true", "echo new"]);
    routines.stop();
  });

  it("keeps the news across a restart, so a check that marks items seen loses nothing", async () => {
    let busy = false;
    const runCheck = async (): Promise<RoutineCheckResult> => { busy = true; return { kind: "news", output: "seen once" }; };
    const first = manager([], { runCheck, botState: () => busy ? "busy" : "ready" });
    first.routines.runNow(first.routines.create(input()).id);
    await settled();
    const again = vi.fn(async (): Promise<RoutineCheckResult> => ({ kind: "quiet" }));
    const second = manager([], { file: first.file, runCheck: again });
    await second.routines.tick();
    expect(again).not.toHaveBeenCalled();
    expect(second.prompts[0]).toContain("seen once");
    second.routines.handleRuntimeEvent({ eventId: "done", provider: "fake", threadId: "thread", createdAt: new Date().toISOString(), type: "turn.completed", ok: true });
    expect(readFileSync(first.file, "utf8")).not.toContain("seen once");
  });

  it("gives a run a restart cut off the output its check already found", async () => {
    const first = manager([{ kind: "news", output: "seen once" }]);
    first.routines.runNow(first.routines.create(input()).id);
    await settled();
    const again = vi.fn(async (): Promise<RoutineCheckResult> => ({ kind: "quiet" }));
    const second = manager([], { file: first.file, runCheck: again });
    await second.routines.tick();
    expect(again).not.toHaveBeenCalled();
    expect(second.prompts[0]).toContain("seen once");
  });

  it("queues the next scheduled run while a check is still going", async () => {
    let now = Date.now();
    const runCheck = vi.fn(() => new Promise<RoutineCheckResult>(() => {}));
    const { routines } = manager([], { runCheck, now: () => now });
    const routine = routines.create(input({ overlap: "queue", schedule: { type: "interval", everyMinutes: 60, anchorAt: now + 1_000 } }));
    now += 2_000;
    await routines.tick();
    now += 3_600_000;
    await routines.tick();
    expect(routines.listRuns().map((run) => run.status)).toEqual(["queued", "queued"]);
    expect(runCheck).toHaveBeenCalledTimes(1);
    expect(routines.listRoutines().find((candidate) => candidate.id === routine.id)?.skippedRuns).toBeUndefined();
    routines.stop();
  });

  it("keeps the check across a restart, refuses a silent move to another dog, and only takes it for the dog's own computer", () => {
    const { routines, file } = manager(null);
    const routine = routines.create(input());
    expect(new RoutineManager({ file, botState: () => "busy", conversationFor: () => null, startTurn: async () => {} }).listRoutines()[0]!.check).toEqual({ command: "true" });
    expect(routines.update(routine.id, { name: "Renamed" })!.check).toEqual({ command: "true" });
    expect(() => routines.update(routine.id, { runOn: "cloud" })).toThrow("own computer");
    expect(() => routines.update(routine.id, { botId: "other" })).toThrow("Remove the check");
    expect(routines.listRoutines()[0]).toMatchObject({ botId: "bot", check: { command: "true" } });
    expect(routines.update(routine.id, { botId: "other", check: null })!.check).toBeUndefined();
    expect(() => routines.create(input({ target: "room-goal", groupId: "room" }))).toThrow("own computer");
  });
});

class Cards implements RoutineRequestStore {
  lines: RoutineRequestMessage[] = [];
  messagesFor() { return this.lines; }
  appendMessage(_thread: string, message: { card: RoutineRequestOptionCard }) {
    const line = { id: `m${this.lines.length}`, card: message.card };
    this.lines.push(line);
    return line;
  }
  patchMessage(_thread: string, id: string, patch: { card: RoutineRequestOptionCard }) {
    const line = this.lines.find((candidate) => candidate.id === id);
    if (line) line.card = patch.card;
    return line ?? null;
  }
}

function proposals(options: { full?: boolean; checkRefusal?: (botId: string) => string | null } = {}) {
  const routines = new RoutineManager({ file: join(scratch(), "routines.json"), botState: () => "busy", conversationFor: () => null, startTurn: async () => {} });
  const store = new Cards();
  const autoApply: DirectApplyCheck = (botId, _thread, targetBotId) => directApply({ fullAccess: Boolean(options.full), botId, targetBotId, blocked: false });
  const service = new RoutineRequestService({ store, routines, autoApply, ...("checkRefusal" in options ? { checkRefusal: options.checkRefusal } : { checkRefusal: () => null }) });
  const create = (command?: string, forBot?: { botId: string; name: string }) => service.submit({
    botId: "bot", threadId: "thread",
    proposal: { action: "create", ...(forBot ? { forBot } : {}), routine: {
      name: "Inbox", instructions: "Read the news.", schedule: { type: "interval", everyMinutes: 60 },
      ...(command ? { check: { command } } : {}),
    } },
  });
  const confirm = (requestId: string) => service.resolve({ botId: "bot", threadId: "thread", requestId, behavior: "allow" });
  return { routines, store, service, create, confirm };
}

describe("asking for a check", () => {
  const command = 'if [ -s inbox ]; then cat inbox; else echo \'{"wakeAgent":false}\'; fi';

  it("waits for a card that shows the whole command, though a routine without one applies by itself", async () => {
    const { routines, store, create, confirm } = proposals();
    expect((await create()).state).toBe("applied");
    const asked = await create(command);
    expect(asked.state).toBe("pending");
    expect(store.lines.at(-1)!.card!.subtitle).toContain(command);
    expect(store.lines.at(-1)!.card!.title).toContain("with a check command");
    expect(routines.listRoutines().filter((routine) => routine.check)).toHaveLength(0);
    expect(confirm(asked.requestId)).toMatchObject({ state: "applied" });
    expect(routines.listRoutines().find((routine) => routine.check)?.check).toEqual({ command });
  });

  it("applies by itself only for a Full access dog's own routine", async () => {
    expect((await proposals({ full: true }).create(command)).state).toBe("applied");
    expect((await proposals({ full: true }).create(command, { botId: "other", name: "Other" })).state).toBe("pending");
  });

  it("changes and removes a check through the same card, and undo puts it back", async () => {
    const { routines, store, service, create, confirm } = proposals({ full: true });
    await create(command);
    const id = routines.listRoutines()[0]!.id;
    const change = async (changes: Record<string, unknown>) =>
      service.submit({ botId: "bot", threadId: "thread", proposal: { action: "update", routineId: id, changes } });
    const removed = await change({ check: null });
    expect(store.lines.at(-1)!.card!.subtitle).toContain("Check command: removed");
    expect(removed.state).toBe("applied");
    expect(routines.listRoutines()[0]!.check).toBeUndefined();
    service.undo({ botId: "bot", threadId: "thread", requestId: removed.requestId });
    expect(routines.listRoutines()[0]!.check).toEqual({ command });
    const own = proposals();
    const asked = await own.create(command);
    own.confirm(asked.requestId);
    const next = await own.service.submit({ botId: "bot", threadId: "thread", proposal: { action: "update", routineId: own.routines.listRoutines()[0]!.id, changes: { check: { command: "true" } } } });
    expect(next.state).toBe("pending");
    expect(confirm).toBeTypeOf("function");
  });

  it("is refused with the reason when the dog can't run one, at the ask and at the approval", async () => {
    await expect(proposals({ checkRefusal: () => "Not on this dog." }).create(command)).rejects.toThrow("Not on this dog.");
    await expect(proposals({ checkRefusal: undefined }).create(command)).rejects.toThrow(ROUTINE_CHECK_OFF);
    let refusal: string | null = null;
    const later = proposals({ checkRefusal: () => refusal });
    const asked = await later.create(command);
    refusal = ROUTINE_CHECK_OFF;
    expect(later.confirm(asked.requestId)).toMatchObject({ state: "invalid", error: ROUTINE_CHECK_OFF });
    expect(later.routines.listRoutines()).toHaveLength(0);
  });
});
