import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { replyTiming } from "../laterdog/turn-timing.ts";
import { CodexDriver, codexModelOutput } from "./codex.ts";

const journal = vi.hoisted(() => ({ notes: [] as Array<{ kind: string; details: { threadId?: string; fields?: Record<string, unknown> } }> }));
vi.mock("../laterdog/diagnostics-journal.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../laterdog/diagnostics-journal.ts")>(),
  noteDiagnostic: (kind: string, details: { threadId?: string; fields?: Record<string, unknown> } = {}) => { journal.notes.push({ kind, details }); },
}));

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

let instance: ProviderInstance;
let recorder: EventRecorder;
let scratch: string;
let order: string[];

const firstText = (event: RuntimeEvent) =>
  (event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text");

beforeEach(async () => {
  chmodSync(FAKE_CLI, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "laterdog-codex-marks-"));
  journal.notes.length = 0;
  order = [];
  const promptSent = replyTiming.promptSent.bind(replyTiming);
  const mark = replyTiming.mark.bind(replyTiming);
  vi.spyOn(replyTiming, "promptSent").mockImplementation((threadId, prompt) => { order.push(`promptSent ${prompt.warm ? "warm" : "cold"}`); promptSent(threadId, prompt); });
  vi.spyOn(replyTiming, "mark").mockImplementation((threadId, name) => { order.push(name); mark(threadId, name); });
  process.env.FAKE_CODEX_MODE = "resume";
  process.env.FAKE_CODEX_DUMP = join(scratch, "seen.json");
  instance = await CodexDriver.create({ instanceId: "codex-marks", displayName: "Codex Marks", enabled: true,
    environment: { HOME: scratch, CODEX_HOME: join(scratch, ".codex") }, config: { cli: FAKE_CLI, fullAuto: true } });
  recorder = recordEvents(instance.adapter);
  instance.adapter.onEvent((event) => {
    if (firstText(event)) order.push("first text");
    if (event.type === "item.started" && event.itemType === "tool") order.push("tool");
    replyTiming.event(event);
  });
});

afterEach(async () => {
  delete process.env.FAKE_CODEX_MODE;
  delete process.env.FAKE_CODEX_DUMP;
  vi.restoreAllMocks();
  recorder?.stop();
  await instance?.dispose();
});

const reply = async (input: SendTurnInput) => {
  order.length = 0;
  replyTiming.asked(input.threadId, "codex", "marks-dog");
  const { turnId } = await instance.adapter.sendTurn(input);
  await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  return journal.notes.filter((note) => note.kind === "timing.reply" && note.details.threadId === input.threadId).at(-1)?.details.fields;
};

const inOrder = (names: string[]) => {
  const at = names.map((name) => order.findIndex((line) => line.startsWith(name)));
  return at.every((index, position) => index >= 0 && (position === 0 || index > at[position - 1]!));
};

it("stamps a Codex reply's marks once each and in order on a new engine and on the warm one, its tools before any text counted", async () => {
  const cold = await reply({ threadId: "codex-marks", text: "One", approvalMode: "full", effort: "high" });
  const pid = JSON.parse(readFileSync(process.env.FAKE_CODEX_DUMP!, "utf8")).pid;
  expect(order.filter((line) => line.startsWith("promptSent"))).toEqual(["promptSent cold"]);
  expect(inOrder(["promptSent", "engineReady", "modelAnswered", "tool", "first text"])).toBe(true);
  expect(order.filter((line) => line === "engineReady")).toHaveLength(1);
  expect(cold).toMatchObject({ engine: "codex", warm: false, effort: "high", ok: true, toolsBeforeText: 2, holdsBeforeText: 0, promptTokens: 7 });
  for (const field of ["promptSent", "engineReady", "modelAnswered", "firstWords"]) expect(typeof cold![field]).toBe("number");

  const session = (recorder.events.find((event) => event.type === "session.started") as { sessionId: string }).sessionId;
  const warm = await reply({ threadId: "codex-marks", text: "Two", approvalMode: "full", resumeCursor: session });
  expect(JSON.parse(readFileSync(process.env.FAKE_CODEX_DUMP!, "utf8")).pid).toBe(pid);
  expect(order.filter((line) => line.startsWith("promptSent"))).toEqual(["promptSent warm"]);
  expect(inOrder(["promptSent", "engineReady", "modelAnswered", "tool", "first text"])).toBe(true);
  expect(warm).toMatchObject({ warm: true, effort: null, ok: true, toolsBeforeText: 2 });
  for (const field of ["promptSent", "engineReady", "modelAnswered", "firstWords"]) expect(typeof warm![field]).toBe("number");

  const starts = journal.notes.filter((note) => note.kind === "timing.codex-turn-start").map((note) => Object.keys(note.details.fields ?? {}));
  expect(starts).toEqual([
    ["setup", "engine_launched", "engine_initialized", "sign_in_and_model_list", "configuration_read", "thread_opened", "prompt_sent", "total"],
    ["setup", "prompt_sent_to_warm_engine", "total"],
  ]);
});

it("counts only the model's own output as the model answering", () => {
  expect(codexModelOutput("item/agentMessage/delta", {})).toBe(true);
  expect(codexModelOutput("item/reasoning/summaryTextDelta", {})).toBe(true);
  expect(codexModelOutput("item/started", { item: { type: "commandExecution" } })).toBe(true);
  expect(codexModelOutput("item/started", { item: { type: "userMessage" } })).toBe(false);
  expect(codexModelOutput("item/completed", { item: { type: "contextCompaction" } })).toBe(false);
  expect(codexModelOutput("turn/started", {})).toBe(false);
  expect(codexModelOutput("thread/tokenUsage/updated", {})).toBe(false);
});
