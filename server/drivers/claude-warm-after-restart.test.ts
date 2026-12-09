import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { replyTiming } from "../laterdog/turn-timing.ts";
import { WARM_RECIPES_DIR, warmRecipes } from "../laterdog/warm-recipes.ts";
import { ClaudeDriver } from "./claude.ts";

const journal = vi.hoisted(() => ({ notes: [] as Array<{ kind: string; details: { threadId?: string; fields?: Record<string, unknown> } }> }));
vi.mock("../laterdog/diagnostics-journal.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../laterdog/diagnostics-journal.ts")>(),
  noteDiagnostic: (kind: string, details: { threadId?: string; fields?: Record<string, unknown> } = {}) => { journal.notes.push({ kind, details }); },
}));

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const SECRET = "composio-key-that-must-not-be-readable-on-disk";

let scratch: string;
const open: Array<{ instance: ProviderInstance; recorder: EventRecorder }> = [];

const startHome = async () => {
  const instance = await ClaudeDriver.create({ instanceId: "claude-warm-restart", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
  const recorder = recordEvents(instance.adapter);
  instance.adapter.onEvent((event) => replyTiming.event(event));
  open.push({ instance, recorder });
  return { instance, recorder };
};

const reply = async (home: { instance: ProviderInstance; recorder: EventRecorder }, threadId: string, text: string) => {
  replyTiming.asked(threadId, "claudeAgent", "warm-dog");
  const { turnId } = await home.instance.adapter.sendTurn({ threadId, text, model: "claude-sonnet-5", effort: "high",
    integrations: { composio: { command: "node", args: ["composio.mjs"], env: { COMPOSIO_API_KEY: SECRET } } } });
  await home.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  return journal.notes.filter((note) => note.kind === "timing.reply" && note.details.threadId === threadId).at(-1)?.details.fields;
};

const recipeFiles = () => existsSync(join(DATA_DIR, WARM_RECIPES_DIR)) ? readdirSync(join(DATA_DIR, WARM_RECIPES_DIR)).map((name) => join(DATA_DIR, WARM_RECIPES_DIR, name)) : [];

beforeEach(() => {
  ensureDirs();
  chmodSync(FAKE_CLI, 0o755);
  scratch = mkdtempSync(join(tmpdir(), "laterdog-warm-restart-"));
  journal.notes.length = 0;
  warmRecipes.unlock(randomBytes(32));
});

afterEach(async () => {
  warmRecipes.unlock(null);
  for (const { instance, recorder } of open.splice(0)) {
    recorder.stop();
    await instance.dispose();
  }
  await removeTempDir(scratch);
});

it("starts a chat's engine ahead of its first message after the home restarted, and that reply finds it warm", async () => {
  const before = await startHome();
  expect(await reply(before, "t-restart-warm", "one")).toMatchObject({ warm: false });
  await vi.waitFor(() => expect(recipeFiles().length).toBeGreaterThan(0));
  for (const file of recipeFiles()) expect(readFileSync(file, "utf8")).not.toContain(SECRET);
  open.splice(0).forEach(({ recorder }) => recorder.stop());
  await before.instance.dispose();

  const after = await startHome();
  expect(await after.instance.adapter.warm!("t-restart-warm")).toBe("started");
  expect(await after.instance.adapter.warm!("t-restart-warm")).toBe("warm");
  expect(await reply(after, "t-restart-warm", "two")).toMatchObject({ warm: true, restart: null });
});

it("answers unknown after a restart when the home holds no key to read what the chat's last turn used", async () => {
  const before = await startHome();
  await reply(before, "t-restart-locked", "one");
  await vi.waitFor(() => expect(recipeFiles().length).toBeGreaterThan(0));
  await before.instance.dispose();
  open.splice(0).forEach(({ recorder }) => recorder.stop());
  warmRecipes.unlock(randomBytes(32));
  const after = await startHome();
  expect(await after.instance.adapter.warm!("t-restart-locked")).toBe("unknown");
});
