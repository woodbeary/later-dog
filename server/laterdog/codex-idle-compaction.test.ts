import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR, loadConfig } from "../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { CODEX_UUID } from "./codex-rollout.ts";
import { IDLE_COMPACT_AFTER_MS } from "./idle-compaction.ts";
import { engineIdleLimit } from "./warm-engines.ts";

vi.mock("../drivers/codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../drivers/codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");
const CONFIG = join(DATA_DIR, "config.json");

const switchIdleSummaries = (on: unknown) => {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ features: { codexIdleCompaction: on } }));
};

type Call = { pid: number; method: string; params: any };

describe("Codex summaries while a chat is idle, and tool servers that did not start", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let callsLog: string;

  const create = async (environment: Record<string, string> = {}) => {
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
    instance = await CodexDriver.create({
      instanceId: "codex-test",
      displayName: "Codex Test",
      environment: { HOME: scratch, CODEX_HOME: join(scratch, ".codex") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
  };

  const calls = () => readJsonLines<Call>(callsLog);
  const called = (method: string) => calls().filter((call) => call.method === method);

  const turn = async (threadId: string, input: Partial<SendTurnInput> = {}) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "Go", approvalMode: "full", ...input });
    const completed = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: true });
    const started = recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId);
    return { turnId, session: started?.type === "session.started" ? started.sessionId! : "" };
  };

  const compactionEvents = () => recorder.events.filter((event) => event.type === "session.compacting" || event.type === "session.compacted");

  const enginePids = () => [...new Set(called("turn/start").map((call) => call.pid))];

  const afterSummary = async (threadId: string, session: string) => {
    const before = called("turn/start").length;
    await turn(threadId, { resumeCursor: session });
    expect(called("turn/start")).toHaveLength(before + 1);
    return enginePids();
  };

  const summarize = (threadId: string, signal = new AbortController().signal) => instance.adapter.compactIdle!(threadId, signal);

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "laterdog-codex-idle-"));
    callsLog = join(scratch, "calls.log");
    vi.stubEnv("FAKE_CODEX_MODE", "resume");
    vi.stubEnv("FAKE_CODEX_CALLS_LOG", callsLog);
    vi.stubEnv("FAKE_CODEX_CONTEXT_TOKENS", "247839");
    switchIdleSummaries(true);
  });

  afterEach(async () => {
    recorder.stop();
    await instance.dispose();
    vi.unstubAllEnvs();
    rmSync(CONFIG, { force: true });
    await removeTempDir(scratch);
  });

  it("offers nothing unless the switch is exactly true", async () => {
    await create();
    for (const value of [undefined, false]) {
      switchIdleSummaries(value);
      expect(loadConfig().features?.codexIdleCompaction).toBe(value);
      expect(instance.adapter.compactIdle).toBeUndefined();
    }
    switchIdleSummaries(true);
    expect(instance.adapter.compactIdle).toBeTypeOf("function");
  });

  it("keeps a resting engine long enough for an idle summary to be due", () => {
    expect(engineIdleLimit("CODEX", {}, null)).toBeGreaterThan(IDLE_COMPACT_AFTER_MS);
  });

  it("has the resting engine summarize its own session, reports what changed, and hands the same engine the next message", async () => {
    await create();
    const { session } = await turn("chat");
    const outcome = await summarize("chat");
    expect(outcome).toEqual({ kind: "compacted", preTokens: 247839, postTokens: 12209, costUsd: null, usage: { input: 200, output: 50, cachedInput: 0 } });
    expect(called("thread/compact/start").map((call) => call.params)).toEqual([{ threadId: session }]);
    expect(compactionEvents()).toMatchObject([
      { type: "session.compacting", threadId: "chat" },
      { type: "session.compacted", ok: true, trigger: "auto", preTokens: 247839, postTokens: 12209 },
    ]);
    expect(new Set(compactionEvents().map((event) => event.turnId)).size).toBe(1);
    expect(await afterSummary("chat", session)).toHaveLength(1);
  });

  it("skips a chat with no resting engine, and never touches one that is working", async () => {
    await create();
    await expect(summarize("never-ran")).resolves.toEqual({ kind: "skipped", why: "the chat has no warm engine" });
    vi.stubEnv("FAKE_CODEX_MODE", "approval");
    await instance.adapter.sendTurn({ threadId: "working", text: "Go", approvalMode: "ask" });
    await recorder.until((event) => event.type === "request.opened");
    await expect(summarize("working")).resolves.toEqual({ kind: "skipped", why: "the engine is busy" });
    expect(called("thread/compact/start")).toEqual([]);
    expect(called("turn/interrupt")).toEqual([]);
    expect(instance.adapter.hasSession("working")).toBe(true);
  });

  it("runs one summary at a time for a chat", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT_MS: "300" });
    await turn("chat");
    const first = summarize("chat");
    await expect(summarize("chat")).resolves.toEqual({ kind: "skipped", why: "the engine is busy" });
    await expect(first).resolves.toMatchObject({ kind: "compacted" });
    expect(called("thread/compact/start")).toHaveLength(1);
  });

  it("interrupts its summary when it is aborted and keeps the engine that confirms it stopped", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT: "hang" });
    const { session } = await turn("chat");
    const abort = new AbortController();
    const running = summarize("chat", abort.signal);
    await recorder.until((event) => event.type === "session.compacting");
    abort.abort();
    await expect(running).resolves.toEqual({ kind: "failed", why: "stopped" });
    expect(called("turn/interrupt").map((call) => call.params)).toEqual([{ threadId: session, turnId: expect.stringMatching(CODEX_UUID) }]);
    expect(compactionEvents().at(-1)).toMatchObject({ type: "session.compacted", ok: true, skipped: true });
    expect(compactionEvents().at(-1)).not.toHaveProperty("error");
    expect(await afterSummary("chat", session)).toHaveLength(1);
  });

  it("gives up after its time limit", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT: "hang", LATERDOG_CODEX_IDLE_COMPACT_LIMIT_MS: "400" });
    const { session } = await turn("chat");
    await expect(summarize("chat")).resolves.toEqual({ kind: "failed", why: "the engine did not finish within 0 s" });
    expect(called("turn/interrupt")).toHaveLength(1);
    expect(compactionEvents().at(-1)).toMatchObject({ type: "session.compacted", ok: false, error: "the engine did not finish within 0 s" });
    expect(await afterSummary("chat", session)).toHaveLength(1);
  });

  it("reports the tokens a summary spent before it was stopped", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT: "hang", FAKE_CODEX_IDLE_COMPACT_SPENDS: "1" });
    await turn("chat");
    const abort = new AbortController();
    const running = summarize("chat", abort.signal);
    await recorder.until((event) => event.type === "session.compacting");
    abort.abort();
    await expect(running).resolves.toEqual({ kind: "failed", why: "stopped", usage: { input: 200, output: 50, cachedInput: 0 } });
  });

  it("stops a summary when it is offered a new message, and leaves the message to be queued", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT: "hang" });
    const { session } = await turn("chat");
    const running = summarize("chat");
    await recorder.until((event) => event.type === "session.compacting");
    await expect(instance.adapter.steer!("chat", "Are you there?")).resolves.toBe("refused");
    await expect(running).resolves.toEqual({ kind: "failed", why: "a new message arrived" });
    expect(called("turn/interrupt")).toHaveLength(1);
    expect(compactionEvents().at(-1)).toMatchObject({ type: "session.compacted", ok: true, skipped: true });
    expect(await afterSummary("chat", session)).toHaveLength(1);
  });

  it("closes an engine that will not stop its summary, so the next message starts a new one", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT: "stuck", FAKE_CODEX_INTERRUPT_GRACE_MS: "300" });
    const { session } = await turn("chat");
    const abort = new AbortController();
    const running = summarize("chat", abort.signal);
    await recorder.until((event) => event.type === "session.compacting");
    abort.abort();
    await expect(running).resolves.toEqual({ kind: "failed", why: "stopped" });
    await expect(summarize("chat")).resolves.toEqual({ kind: "skipped", why: "the chat has no warm engine" });
    expect(await afterSummary("chat", session)).toHaveLength(2);
  });

  it("stops a summary for a new message before sending it", async () => {
    await create({ FAKE_CODEX_IDLE_COMPACT: "hang" });
    const { session } = await turn("chat");
    const running = summarize("chat");
    await recorder.until((event) => event.type === "session.compacting");
    expect(await afterSummary("chat", session)).toHaveLength(1);
    await expect(running).resolves.toEqual({ kind: "failed", why: "a new message arrived" });
    const order = calls().map((call) => call.method).filter((method) => method === "turn/start" || method === "turn/interrupt");
    expect(order).toEqual(["turn/start", "turn/interrupt", "turn/start"]);
  });

  it.each([
    ["fail", { kind: "failed", why: "fixture could not summarize" }],
    ["unsupported", { kind: "failed", why: "method not found" }],
    ["nothing", { kind: "skipped", why: "the engine found nothing to compact" }],
  ])("keeps the engine after a summary that ends as %s", async (how, expected) => {
    await create({ FAKE_CODEX_IDLE_COMPACT: how });
    const { session } = await turn("chat");
    await expect(summarize("chat")).resolves.toEqual(expected);
    expect(compactionEvents().filter((event) => event.type === "session.compacted" && event.ok)).toEqual([]);
    expect(await afterSummary("chat", session)).toHaveLength(1);
  });

  const toolServerLines = (turnId: string) => recorder.events.flatMap((event: RuntimeEvent) =>
    event.type === "native.observed" && event.turnId === turnId && event.observation.kind === "activity" && event.observation.activity.label.startsWith("MCP server ")
      ? [event.observation.activity] : []);

  const connectors = { composio: { command: process.execPath, args: ["synthetic-connectors.js"], env: {} } };

  it("hears a tool server that fails while the engine rests, and says so on its next turn", async () => {
    const mark = join(scratch, "rested");
    await create({ FAKE_CODEX_MCP_FAIL_RESTING: "vault", FAKE_CODEX_MCP_RESTED_MARK: mark });
    const first = await turn("chat");
    await expect.poll(() => existsSync(mark), { timeout: 5_000 }).toBe(true);
    await new Promise((wake) => setTimeout(wake, 500));
    expect(toolServerLines(first.turnId)).toEqual([]);
    const second = await turn("chat", { resumeCursor: first.session });
    expect(enginePids()).toHaveLength(1);
    expect(toolServerLines(second.turnId).map((line) => line.label)).toEqual(["MCP server vault: failed"]);
  });

  it("hears a tool server that fails while the engine summarizes, and says so on its next turn", async () => {
    await create({ FAKE_CODEX_MCP_FAIL_COMPACTING: "vault" });
    const first = await turn("chat");
    await expect(summarize("chat")).resolves.toMatchObject({ kind: "compacted" });
    const second = await turn("chat", { resumeCursor: first.session });
    expect(enginePids()).toHaveLength(1);
    expect(toolServerLines(second.turnId).map((line) => line.label)).toEqual(["MCP server vault: failed"]);
  });

  it("says which tool server did not start, by the name later.dog gave it, on each turn of the engine that lacks it", async () => {
    await create({ FAKE_CODEX_MCP_FAIL: "laterdog_connectors" });
    const first = await turn("chat", { integrations: { composio: connectors.composio } });
    expect(toolServerLines(first.turnId)).toMatchObject([{ label: "MCP server composio: failed", state: "failed", kind: "notice" }]);
    expect(toolServerLines(first.turnId)[0]!.output).toContain("fixture tool server exited");
    const second = await turn("chat", { resumeCursor: first.session, integrations: { composio: connectors.composio } });
    expect(enginePids()).toHaveLength(1);
    expect(toolServerLines(second.turnId).map((line) => line.label)).toEqual(["MCP server composio: failed"]);
  });

  it("says a tool server needs sign-in when the engine says so, with the switch off too", async () => {
    switchIdleSummaries(false);
    await create({ FAKE_CODEX_MCP_FAIL: "vault", FAKE_CODEX_MCP_FAIL_REASON: "reauthenticationRequired" });
    const { turnId } = await turn("chat");
    expect(toolServerLines(turnId).map((line) => line.label)).toEqual(["MCP server vault: needs-auth"]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
  });
});
