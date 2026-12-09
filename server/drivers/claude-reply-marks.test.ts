import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { replyTiming } from "../laterdog/turn-timing.ts";
import { ClaudeDriver } from "./claude.ts";

const journal = vi.hoisted(() => ({ notes: [] as Array<{ kind: string; details: { threadId?: string; fields?: Record<string, unknown> } }> }));
vi.mock("../laterdog/diagnostics-journal.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../laterdog/diagnostics-journal.ts")>(),
  noteDiagnostic: (kind: string, details: { threadId?: string; fields?: Record<string, unknown> } = {}) => { journal.notes.push({ kind, details }); },
}));

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

let instance: ProviderInstance;
let recorder: EventRecorder;
let scratch: string;
let order: string[];

const firstText = (event: RuntimeEvent) =>
  (event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text");

beforeEach(async () => {
  ensureDirs();
  chmodSync(FAKE_CLI, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "laterdog-claude-marks-"));
  journal.notes.length = 0;
  order = [];
  const promptSent = replyTiming.promptSent.bind(replyTiming);
  const mark = replyTiming.mark.bind(replyTiming);
  vi.spyOn(replyTiming, "promptSent").mockImplementation((threadId, prompt) => { order.push(`${threadId} promptSent ${prompt.warm ? "warm" : "cold"}`); promptSent(threadId, prompt); });
  vi.spyOn(replyTiming, "mark").mockImplementation((threadId, name) => { order.push(`${threadId} ${name}`); mark(threadId, name); });
  instance = await ClaudeDriver.create({ instanceId: "claude-marks", displayName: "Claude Marks", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
  recorder = recordEvents(instance.adapter);
  instance.adapter.onEvent((event) => {
    if (firstText(event)) order.push(`${event.threadId} first text`);
    if (event.type === "item.started" && event.itemType === "tool") order.push(`${event.threadId} tool`);
    replyTiming.event(event);
  });
});

afterEach(async () => {
  delete process.env.FAKE_CLAUDE_TOOL_CALLS;
  delete process.env.FAKE_CLAUDE_DUMP;
  vi.restoreAllMocks();
  recorder?.stop();
  await instance?.dispose();
  await removeTempDir(scratch);
});

const reply = async (threadId: string, text: string, effort?: "low" | "high") => {
  replyTiming.asked(threadId, "claudeAgent", "marks-dog");
  const { turnId } = await instance.adapter.sendTurn({ threadId, text, model: "claude-sonnet-5", ...(effort ? { effort } : {}) });
  await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  return journal.notes.filter((note) => note.kind === "timing.reply" && note.details.threadId === threadId).at(-1)?.details.fields;
};

const firstOf = (threadId: string, names: string[]) => {
  const seen = order.filter((line) => line.startsWith(`${threadId} `)).map((line) => line.slice(threadId.length + 1));
  return names.map((name) => seen.findIndex((line) => line.startsWith(name)));
};

it("stamps prompt sent, engine ready and model answered once each and in order on a cold engine, then again on the warm one", async () => {
  process.env.FAKE_CLAUDE_DUMP = join(scratch, "dump.json");
  const cold = await reply("t-marks", "one", "high");
  const launched = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_DUMP, "utf8")).pid;
  expect(order.filter((line) => line.includes("promptSent"))).toEqual(["t-marks promptSent cold"]);
  const [sent, ready, answered, text] = firstOf("t-marks", ["promptSent", "engineReady", "modelAnswered", "first text"]);
  expect(sent).toBe(0);
  expect([sent, ready, answered, text].every((at, index, all) => at >= 0 && (index === 0 || at > all[index - 1]!))).toBe(true);
  expect(cold).toMatchObject({ engine: "claudeAgent", model: "claude-sonnet-5", warm: false, effort: "high", ok: true, toolsBeforeText: 0 });
  for (const field of ["promptSent", "engineReady", "modelAnswered", "firstWords"]) expect(typeof cold![field]).toBe("number");
  expect(cold!.promptSent as number).toBeLessThanOrEqual(cold!.engineReady as number);
  expect(cold!.engineReady as number).toBeLessThanOrEqual(cold!.modelAnswered as number);
  expect(cold!.modelAnswered as number).toBeLessThanOrEqual(cold!.firstWords as number);
  expect(cold).toMatchObject({ promptTokens: 12, inputTokens: 12, cacheRead: 2 });

  order.length = 0;
  const warm = await reply("t-marks", "two", "high");
  expect(JSON.parse(readFileSync(process.env.FAKE_CLAUDE_DUMP, "utf8")).pid).toBe(launched);
  expect(order.filter((line) => line.includes("promptSent"))).toEqual(["t-marks promptSent warm"]);
  const warmMarks = firstOf("t-marks", ["promptSent", "engineReady", "modelAnswered", "first text"]);
  expect(warmMarks.every((at, index, all) => at >= 0 && (index === 0 || at > all[index - 1]!))).toBe(true);
  expect(warm).toMatchObject({ warm: true, effort: "high", ok: true });
  for (const field of ["promptSent", "engineReady", "modelAnswered", "firstWords"]) expect(typeof warm![field]).toBe("number");
});

it("marks a reply that starts with a tool the same way and counts the tool as before any text", async () => {
  process.env.FAKE_CLAUDE_TOOL_CALLS = JSON.stringify([{ name: "Read", input: { file_path: "notes.md" }, output: "notes" }]);
  const fields = await reply("t-tool-first", "read my notes");
  const [sent, ready, answered, tool, text] = firstOf("t-tool-first", ["promptSent", "engineReady", "modelAnswered", "tool", "first text"]);
  expect([sent, ready, answered, tool, text].every((at, index, all) => at >= 0 && (index === 0 || at > all[index - 1]!))).toBe(true);
  expect(fields).toMatchObject({ warm: false, toolsBeforeText: 1, tools: 1, ok: true });
  for (const field of ["promptSent", "engineReady", "modelAnswered", "firstWords"]) expect(typeof fields![field]).toBe("number");
});

it("names what changed when a reply had to restart its engine, and nothing on a reply that did not", async () => {
  const first = await reply("t-restart", "one", "high");
  const restarted = await reply("t-restart", "two", "low");
  const kept = await reply("t-restart", "three", "low");
  expect(first).toMatchObject({ restart: null, warm: false });
  expect(String(restarted!.restart)).toMatch(/^changed /);
  expect(restarted).toMatchObject({ warm: false });
  expect(kept).toMatchObject({ restart: null, warm: true });
});
