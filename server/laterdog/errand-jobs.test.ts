import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { NativeActor } from "../../shared/native-runs.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { RoomHandoffs, type RoomHandoff } from "../room-handoffs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { errandForCommand, errandOver, runningErrand } from "./chat-work.ts";
import { handleComputerRun } from "./computer-run-route.ts";
import { ComputerJobs } from "./computer-jobs.ts";
import type { ComputerRuns, RunRecord } from "./computer-runs.ts";
import { helperFromBeforeStillWorking } from "./helper-report.ts";
import { createJobWake } from "./job-wake.ts";
import type { HandoffRunResult } from "./long-work.ts";
import { NativeRunProjector } from "./native-run-projector.ts";
import { ensureNativeRuns, NativeRunStore, type NativeRunDatabase } from "./native-run-store.ts";

const START = Date.parse("2026-11-02T09:00:00Z");
const chief = { botId: "chief", threadId: "chief-chat" };
const scout = { botId: "scout", threadId: "scout-chat" };
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

const opened: Array<{ root: string; database: DatabaseSync }> = [];
afterEach(async () => {
  for (const { root, database } of opened.splice(0)) {
    database.close();
    await removeTempDir(root);
  }
});

function home() {
  const root = mkdtempSync(join(tmpdir(), "errand-jobs-"));
  mkdirSync(join(root, "site"), { recursive: true });
  const database = new DatabaseSync(":memory:");
  opened.push({ root, database });
  ensureNativeRuns(database);
  const access: NativeRunDatabase = { read: <T>(fn: (database: DatabaseSync) => T): T => fn(database), write: <T>(fn: (database: DatabaseSync) => T): T => fn(database) };
  const projector = new NativeRunProjector(new NativeRunStore(access), () => undefined, () => ({ label: "Scout" }));
  let clock = START;
  const tick = () => (clock += 1_000);
  const finishes = new Map<string, (result: HandoffRunResult) => void>();
  const record = new RoomHandoffs(join(root, "room-handoffs.json"), {
    validate: () => undefined, busy: () => false, report: () => {}, changed: () => {}, longWork: () => true,
    run: (node) => new Promise<HandoffRunResult>((resolve) => { finishes.set(node.id, resolve); }),
  }, () => clock);
  const ledger = join(root, "computer-jobs.json");
  const jobs = new ComputerJobs(ledger);
  const path: WireMessage[] = [];
  const turns: string[] = [];
  const steers: string[] = [];
  let live: string | null = null;
  const append = (row: Record<string, unknown>) => {
    const full = { id: `m${path.length}`, at: tick(), ...row } as unknown as WireMessage;
    path.push(full);
    return full;
  };
  const wake = createJobWake(jobs, {
    dog: () => ({ botId: "scout", name: "Scout" }),
    free: () => live === null,
    path: () => path,
    errandOver: (job) => errandOver(job, record.nodes, path),
    turnErrand: (threadId) => runningErrand(threadId, record.nodes.values())?.id,
    request: () => path.findLast((message) => message.role === "user")?.id,
    append: (_threadId, message) => append(message),
    start: async (_botId, _threadId, prompt) => { turns.push(prompt); },
    blocked: () => false,
    turn: () => live,
    steer: (_botId, _threadId, prompt, onRead) => { steers.push(prompt); onRead(); return Promise.resolve("steered"); },
    now: () => clock,
    log: () => {},
  });

  let generations = 0;
  let runs = 0;
  let events = 0;
  const event = (turnId: string, data: Record<string, unknown>) =>
    projector.observe({ eventId: `e${++events}`, threadId: scout.threadId, provider: "claudeAgent", providerInstanceId: "claude-a", createdAt: new Date(tick()).toISOString(), turnId, ...data } as RuntimeEvent);

  return {
    jobs, turns, steers, record, ledger,
    lines: () => path.filter((row) => row.tool?.pickup === "computer").map((row) => row.tool!.name),
    personWrites: (text: string) => append({ role: "user", kind: "text", text }),
    liveTurn: (turnId: string | null) => { live = turnId; },
    helper: (turnId: string, id: string, over: Partial<NativeActor> = {}) => {
      event(turnId, { type: "native.observed", observation: { kind: "actor", actor: { id, parentId: "parent", kind: "subagent", label: "Sort the photos", state: "running", background: true, startedAt: tick(), ...over } } });
    },
    turnStarted: (turnId: string) => { event(turnId, { type: "turn.started" }); },
    turnEnded: (turnId: string) => { event(turnId, { type: "turn.completed", ok: true }); },
    errand: async (): Promise<RoomHandoff> => {
      const generation = `asking-${++generations}`;
      tick();
      const { node } = record.enqueue(chief, generation, undefined, scout, `check-${generations}`, `Check list ${generations}`);
      record.sourceSettled(generation, true);
      record.tick();
      await flush();
      expect(node.status).toBe("running");
      return node;
    },
    finishErrand: async (node: RoomHandoff) => {
      tick();
      finishes.get(node.id)!({ ok: true, text: "The list is right." });
      await flush();
      expect(node.status).toBe("completed");
    },
    command: async (turnRequest?: string) => {
      const id = `run0000${++runs}`;
      tick();
      const fake = {
        record: () => null,
        leftBehind: async () => [],
        run: async (_box: unknown, input: { command: string; started?: (run: RunRecord) => void }) => {
          input.started?.({ id, botId: "scout", command: input.command, startedAt: clock } as RunRecord);
          return { id, state: "running", exitCode: null, output: "", broughtBack: [], skipped: [], sentFiles: 0, sentBytes: 0 };
        },
      } as unknown as ComputerRuns;
      const answer = await handleComputerRun({
        botId: "scout", threadId: scout.threadId, body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root,
        errand: () => errandForCommand(scout.threadId, record.nodes.values(), turnRequest,
          (startedAt) => access.read((opened) => helperFromBeforeStillWorking(opened, scout.threadId, startedAt))),
      }, { runs: fake, computer: async () => ({ box: {} as never }), jobs, now: () => clock });
      expect(answer.status).toBe(200);
      return id;
    },
    ends: async (id: string, how: "finished" | "failed" | "cut" = "finished") => {
      tick();
      jobs.finished(id, how === "cut" ? { how: "lost", restarted: true, at: clock } : { how, exitCode: how === "finished" ? 0 : 1, at: clock });
      wake.deliver();
      await flush();
    },
    deliver: async () => { wake.deliver(); await flush(); },
    errandOf: (id: string) => new ComputerJobs(ledger).unannounced().find((job) => job.id === id)?.errandId,
    kept: () => jobs.unannounced().map((job) => job.id),
  };
}

const CARRYING_ON = "recovery: Scout's command finished, so it is carrying on.";

describe("who a command on the dog's computer was started for", () => {
  it("wakes for the person's command after a teammate request came and went while it ran", async () => {
    const dog = home();
    dog.personWrites("Build the site.");
    const run = await dog.command();
    await dog.finishErrand(await dog.errand());
    await dog.ends(run);
    expect(dog.turns).toHaveLength(1);
    expect(dog.turns[0]).toContain(`run_id "${run}"`);
    expect(dog.lines()).toEqual([CARRYING_ON]);
    expect(dog.kept()).toEqual([]);
  });

  it("starts no turn and writes no line for a command the teammate request's own turn started, and hands it into the next turn", async () => {
    const dog = home();
    dog.personWrites("Build the site.");
    const errand = await dog.errand();
    const run = await dog.command(errand.id);
    await dog.finishErrand(errand);
    await dog.ends(run);
    expect(dog.turns).toEqual([]);
    expect(dog.lines()).toEqual([]);
    expect(dog.errandOf(run)).toBe(errand.id);
    await dog.deliver();
    expect(dog.kept()).toEqual([run]);
    dog.liveTurn("turn-2");
    await dog.deliver();
    expect(dog.steers).toHaveLength(1);
    expect(dog.steers[0]).toContain(`run_id "${run}"`);
    expect(dog.kept()).toEqual([]);
  });

  it("still wakes for a helper from the person's request that ran a command during a teammate request's turn", async () => {
    const dog = home();
    dog.personWrites("Sort the photos.");
    dog.turnStarted("turn-1");
    dog.helper("turn-1", "sorter");
    dog.turnEnded("turn-1");
    const errand = await dog.errand();
    dog.turnStarted("turn-2");
    const run = await dog.command(errand.id);
    expect(dog.jobs.live(scout.threadId).map((job) => job.errandId)).toEqual([undefined]);
    await dog.finishErrand(errand);
    await dog.ends(run);
    expect(dog.turns).toHaveLength(1);
    expect(dog.turns[0]).toContain(`run_id "${run}"`);
  });

  it("counts a helper the teammate request's turn started as part of that request", async () => {
    const dog = home();
    dog.personWrites("Build the site.");
    const errand = await dog.errand();
    dog.turnStarted("turn-1");
    dog.helper("turn-1", "checker");
    const run = await dog.command(errand.id);
    await dog.finishErrand(errand);
    await dog.ends(run);
    expect(dog.turns).toEqual([]);
    expect(dog.errandOf(run)).toBe(errand.id);
  });

  it("wakes when the person wrote after the request arrived and before the command started, and not for a later word from them", async () => {
    const dog = home();
    dog.personWrites("Build the site.");
    const first = await dog.errand();
    dog.personWrites("Add the gallery too.");
    const asked = await dog.command(first.id);
    await dog.finishErrand(first);
    await dog.ends(asked);
    expect(dog.turns).toHaveLength(1);
    const second = await dog.errand();
    const its = await dog.command(second.id);
    dog.personWrites("Thanks.");
    await dog.finishErrand(second);
    await dog.ends(its);
    expect(dog.turns).toHaveLength(1);
    expect(dog.kept()).toEqual([its]);
  });

  it("keeps the line for a command of a finished request that failed or was cut off, and keeps the cut one for the next turn", async () => {
    const dog = home();
    dog.personWrites("Build the site.");
    const errand = await dog.errand();
    const failed = await dog.command(errand.id);
    const cut = await dog.command(errand.id);
    await dog.finishErrand(errand);
    await dog.ends(failed, "failed");
    await dog.ends(cut, "cut");
    await dog.deliver();
    expect(dog.turns).toEqual([]);
    expect(dog.lines()).toEqual([
      "notice: Scout's command failed. Scout was not woken for it.",
      "notice: Scout's computer restarted during its command. Scout was not woken for it.",
    ]);
    expect(dog.kept()).toEqual([cut]);
  });

  it("never hands a finished request's result into another teammate request's turn", async () => {
    const dog = home();
    dog.personWrites("Build the site.");
    const first = await dog.errand();
    const theirs = await dog.command(first.id);
    const own = await dog.command();
    await dog.finishErrand(first);
    await dog.errand();
    dog.liveTurn("turn-2");
    await dog.ends(theirs);
    expect(dog.steers).toEqual([]);
    await dog.ends(own);
    expect(dog.steers).toHaveLength(1);
    expect(dog.steers[0]).toContain(`run_id "${own}"`);
    expect(dog.steers[0]).not.toContain(theirs);
    expect(dog.kept()).toEqual([theirs]);
    dog.liveTurn(null);
    await dog.deliver();
    expect(dog.lines()).toEqual([]);
    expect(dog.turns).toEqual([]);
  });
});
