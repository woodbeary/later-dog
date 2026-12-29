import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { PROMISE_NUDGE } from "./promise-nudge.ts";
import { STOPPED_HELPERS_NOTE } from "./resume-helpers.ts";

const CLAUDE = { instanceId: "claude", model: "claude-sonnet-5" };
const ASKED = "Go through both ledgers.";
const DONE = "Both ledgers are being read again.";
const CALLS = [
  { name: "Read", input: { file_path: "notes.txt" }, ok: true, output: "two helpers were reading ledgers" },
  { name: "Grep", input: { pattern: "ledger" }, ok: true, output: "notes.txt" },
  { name: "Bash", input: { command: "echo checked" }, ok: true, output: "checked" },
  { name: "SendMessage", input: { to: "a0000000000000001", message: "Carry on where you stopped." }, ok: true, output: "resumed" },
  { name: "SendMessage", input: { to: "a0000000000000002", message: "Carry on where you stopped." }, ok: true, output: "resumed" },
];

it.skipIf(process.platform === "win32")("lets a dog picked up after a restart message every stopped helper, with no hold and no early end", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-resume-"));
  const promptsPath = join(scratch, "prompts.jsonl");
  const answersPath = join(scratch, "post-tool.jsonl");
  const deniedPath = join(scratch, "denied.jsonl");
  const gate = join(scratch, "finish-first");
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const configPath = join(dataDir, "config.json");
  const lines = (path: string): any[] => existsSync(path) ? readJsonLines(path) : [];
  const start = (environment: Record<string, string>) => {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.claude.environment = { FAKE_CLAUDE_PROMPTS: promptsPath, ...environment };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
  };
  const healthy = () => expect.poll(async () => {
    try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
  }, { timeout: 30_000 }).toBe(true);
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const control = async (...args: string[]) => runControlLaterDog([...args, "--url", url]) as Promise<any>;
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    start({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate });
    await healthy();

    const { bot } = await control("new-bot", "--name", "Scout");
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    const messages = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
    const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    const running = () => existsSync(join(dataDir, "turns-running.json")) ? JSON.parse(readFileSync(join(dataDir, "turns-running.json"), "utf8")) : [];

    await control("send", "--bot", bot.id, "--task", threadId, "--text", ASKED);
    await expect.poll(running, { timeout: 20_000 }).toEqual([expect.objectContaining({ threadId, botId: bot.id })]);
    await expect.poll(() => lines(promptsPath).length, { timeout: 20_000 }).toBe(1);
    await waitForExit(server, { signal: "SIGKILL" });
    writeFileSync(gate, "done");

    start({
      FAKE_CLAUDE_MODE: "happy",
      FAKE_CLAUDE_HOOKS: "1",
      FAKE_CLAUDE_ASK_BEFORE_TOOLS: "1",
      FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(CALLS),
      FAKE_CLAUDE_REPLIES: JSON.stringify([DONE]),
      FAKE_CLAUDE_POST_TOOL_OUTPUT: answersPath,
      FAKE_CLAUDE_DENIALS: deniedPath,
    });
    await healthy();
    await expect.poll(async () => (await messages()).some((message) => message.role === "bot" && message.kind === "text" && message.text === DONE), { timeout: 40_000, interval: 250 }).toBe(true);
    await expect.poll(busy, { timeout: 20_000 }).toBe(false);

    expect(JSON.stringify(lines(promptsPath).at(-1))).toContain(JSON.stringify(STOPPED_HELPERS_NOTE).slice(1, -1));
    expect(lines(deniedPath)).toEqual([]);
    expect(lines(answersPath).map((answer) => answer.tool)).toEqual(CALLS.map((call) => call.name));
    expect(lines(answersPath).filter((answer) => answer.hook.includes('"continue":false'))).toEqual([]);
    expect(readFileSync(logPath, "utf8")).not.toMatch(/\[turn-shape\] (held|ended) /);
  } finally {
    writeFileSync(gate, "done");
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
    console.info(JSON.stringify({ logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 180_000);

it.skipIf(process.platform === "win32")("still holds the third round of a turn later.dog starts with a note that stops no helpers", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-nudged-"));
  const promptsPath = join(scratch, "prompts.jsonl");
  const deniedPath = join(scratch, "denied.jsonl");
  const promise = "I'm checking the ledgers now.";
  const fixture = await launchVerificationServer({
    FAKE_CLAUDE_MODE: "happy",
    FAKE_CLAUDE_HOOKS: "1",
    FAKE_CLAUDE_ASK_BEFORE_TOOLS: "1",
    FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(CALLS.slice(0, 3)),
    FAKE_CLAUDE_REPLIES: JSON.stringify([promise, "Both ledgers add up."]),
    FAKE_CLAUDE_REPLY_STATE: join(scratch, "reply-state"),
    FAKE_CLAUDE_PROMPTS: promptsPath,
    FAKE_CLAUDE_DENIALS: deniedPath,
  });
  const { url, logPath } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const control = async (...args: string[]) => runControlLaterDog([...args, "--url", url]) as Promise<any>;
  const lines = (path: string): any[] => existsSync(path) ? readJsonLines(path) : [];
  try {
    await api("PATCH", "/api/config", { features: { autoReview: false } });
    const { bot } = await control("new-bot", "--name", "Scout");
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    const messages = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;

    await control("send", "--bot", bot.id, "--task", threadId, "--text", ASKED);
    await expect.poll(async () => (await messages()).some((message) => message.text === "Both ledgers add up."), { timeout: 90_000, interval: 500 }).toBe(true);

    expect(JSON.stringify(lines(promptsPath)[1])).toContain(JSON.stringify(PROMISE_NUDGE).slice(1, -1));
    const promisedAt = (await messages()).find((message) => message.text === promise).at;
    const nudged = lines(deniedPath).filter((denial) => denial.at > promisedAt);
    expect([...new Set(nudged.map((denial) => denial.tool))]).toEqual(["Bash"]);
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
    console.info(JSON.stringify({ logPath }));
  }
}, 180_000);
