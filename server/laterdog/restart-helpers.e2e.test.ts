import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import type { NativeRunList } from "../../shared/native-runs.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { BACKGROUND_HELPER_LABEL, BACKGROUND_HELPER_OPENING } from "../testing/fake-claude-background-helper.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { carryingHelpersNotice, helpersStoppedLine } from "./restart-pickup.ts";
import { STOPPED_HELPERS_NOTE } from "./resume-helpers.ts";

const CLAUDE = { instanceId: "claude", model: "claude-sonnet-5" };
const ASKED = "Pull every loan result.";
const DONE = "The helper has the rest of the loans.";

const lines = (path: string): unknown[] => existsSync(path) ? readJsonLines(path) : [];

async function restartable() {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-helpers-"));
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const configPath = join(dataDir, "config.json");
  const start = async (instances: Record<string, Record<string, string>>) => {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    for (const [id, environment] of Object.entries(instances)) config.instances[id] = { ...(config.instances[id] ?? config.instances.claude), environment };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
  };
  const stop = (signal: NodeJS.Signals = "SIGTERM") => waitForExit(server ?? fixture.child, { signal });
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
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  const helper = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/runs`)) as NativeRunList)
    .runs.flatMap((run) => run.actors).find((actor) => actor.label === BACKGROUND_HELPER_LABEL)?.state;
  const close = async () => {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
    console.info(JSON.stringify({ logPath, fixtureRemoved: !existsSync(dataDir) }));
  };
  return { scratch, dataDir, api, control, messages, helper, start, stop, close };
}

it.skipIf(process.platform === "win32")("carries on a helper that was still working when the server shut down after the dog had replied", async () => {
  const { scratch, api, control, messages: rows, helper: helperIn, start, stop, close } = await restartable();
  const promptsPath = join(scratch, "prompts.jsonl");
  try {
    await stop();
    await start({ claude: { FAKE_CLAUDE_PROMPTS: promptsPath, FAKE_CLAUDE_MODE: "background-helper" } });

    const { bot } = await control("new-bot", "--name", "Scout");
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    const messages = () => rows(threadId);
    const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    const helper = () => helperIn(threadId);

    await control("send", "--bot", bot.id, "--task", threadId, "--text", ASKED);
    await expect.poll(async () => (await messages()).some((message) => message.text === BACKGROUND_HELPER_OPENING), { timeout: 30_000 }).toBe(true);
    await expect.poll(helper, { timeout: 20_000 }).toBe("running");
    const before = lines(promptsPath).length;
    await stop();

    await start({ claude: { FAKE_CLAUDE_PROMPTS: promptsPath, FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLIES: JSON.stringify([DONE]) } });
    await expect.poll(async () => (await messages()).some((message) => message.role === "bot" && message.text === DONE), { timeout: 60_000, interval: 250 }).toBe(true);
    await expect.poll(busy, { timeout: 20_000 }).toBe(false);

    const prompts = lines(promptsPath).slice(before).map((entry) => JSON.stringify(entry));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("do not send that again");
    expect(prompts[0]).toContain(BACKGROUND_HELPER_LABEL);
    expect(prompts[0]).toContain(JSON.stringify(STOPPED_HELPERS_NOTE).slice(1, -1));
    expect((await messages()).filter((message) => message.tool?.name === `recovery: ${carryingHelpersNotice("Scout")}`)).toHaveLength(1);
  } finally {
    await close();
  }
}, 180_000);

it.skipIf(process.platform === "win32")("names a helper a restart stopped to the run that does a teammate's request again, not to the person", async () => {
  const { scratch, dataDir, api, control, messages, helper, start, stop, close } = await restartable();
  const plan = join(scratch, "room-plan.json");
  const asked = join(scratch, "engineer.jsonl");
  const directing = { claude: { FAKE_CLAUDE_ROOM_PLAN: plan } };
  const engineering = (more: Record<string, string>) => ({ claudeHelper: { FAKE_CLAUDE_PROMPTS: asked, ...more } });
  const nodes = (): any[] => {
    const file = join(dataDir, "room-handoffs.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  const request = () => nodes().find((node) => node.parentId);
  try {
    await stop();
    await start({ ...directing, ...engineering({ FAKE_CLAUDE_MODE: "background-helper" }) });
    const director = (await control("new-bot", "--name", "Director", "--section", "A")).bot;
    const engineer = (await control("new-bot", "--name", "Engineer", "--section", "A")).bot;
    await api("PATCH", `/api/bots/${director.id}/tasks/${director.activeTaskId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    await api("PATCH", `/api/bots/${engineer.id}/tasks/${engineer.activeTaskId}`, { modelSelection: { ...CLAUDE, instanceId: "claudeHelper" }, updateBotDefault: true });
    writeFileSync(plan, JSON.stringify({ [director.id]: { steps: [{ arguments: { bot_ids: [engineer.id], message: "Count the boxes." } }], reply: "Assigned", resumeReply: "Reviewed the count" } }));

    await control("send", "--bot", director.id, "--task", director.activeTaskId, "--text", "Have the boxes counted.");
    await expect.poll(() => request()?.status, { timeout: 30_000 }).toBe("running");
    const threadId = request().threadId as string;
    await expect.poll(() => helper(threadId), { timeout: 20_000 }).toBe("running");
    const before = lines(asked).length;
    await stop();

    await start({ ...directing, ...engineering({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLIES: JSON.stringify(["The boxes are counted."]) }) });
    await expect.poll(async () => (await messages(director.activeTaskId)).some((message) => message.text === "Reviewed the count"), { timeout: 60_000, interval: 500 }).toBe(true);

    const again = lines(asked).slice(before).map((entry) => JSON.stringify(entry));
    expect(again).toHaveLength(1);
    expect(again[0]).toContain(BACKGROUND_HELPER_LABEL);
    expect(again[0]).toContain(JSON.stringify(STOPPED_HELPERS_NOTE).slice(1, -1));
    expect(again[0]).toContain("Whoever asked has not received the result yet");
    expect(request()).toMatchObject({ status: "completed", result: "The boxes are counted." });
    expect(request().cutHelpers).toBeUndefined();
    const rows = await messages(threadId);
    expect(rows.filter((message) => message.tool?.pickup === "restart" || message.tool?.name?.includes("helpers"))).toEqual([]);
  } finally {
    await close();
  }
}, 180_000);

it.skipIf(process.platform === "win32").each([
  ["planned restart", "SIGTERM", "completed"],
  ["crash", "SIGKILL", "failed"],
] as const)("carries on a helper the dog started for a message the person sent into a teammate's request turn, after a %s", async (_cut, signal, ended) => {
  const { scratch, dataDir, api, control, messages, helper, start, stop, close } = await restartable();
  const plan = join(scratch, "room-plan.json");
  const asked = join(scratch, "engineer.jsonl");
  const directing = { claude: { FAKE_CLAUDE_ROOM_PLAN: plan } };
  const engineering = (more: Record<string, string>) => ({ claudeHelper: { FAKE_CLAUDE_PROMPTS: asked, ...more } });
  const nodes = (): any[] => {
    const file = join(dataDir, "room-handoffs.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  const request = () => nodes().find((node) => node.parentId);
  const wrote = "Sort the garden photos too.";
  const sorted = "The garden photos are sorted.";
  try {
    await stop();
    await start({ ...directing, ...engineering({ FAKE_CLAUDE_MODE: "background-helper", FAKE_CLAUDE_HELPER_AFTER_STEER: "1" }) });
    const director = (await control("new-bot", "--name", "Director", "--section", "A")).bot;
    const engineer = (await control("new-bot", "--name", "Engineer", "--section", "A")).bot;
    await api("PATCH", `/api/bots/${director.id}/tasks/${director.activeTaskId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    await api("PATCH", `/api/bots/${engineer.id}/tasks/${engineer.activeTaskId}`, { modelSelection: { ...CLAUDE, instanceId: "claudeHelper" }, updateBotDefault: true });
    writeFileSync(plan, JSON.stringify({ [director.id]: { steps: [{ arguments: { bot_ids: [engineer.id], message: "Count the boxes." } }], reply: "Assigned", resumeReply: "Reviewed the count" } }));

    await control("send", "--bot", director.id, "--task", director.activeTaskId, "--text", "Have the boxes counted.");
    await expect.poll(() => lines(asked).length, { timeout: 30_000 }).toBe(1);
    const threadId = request().threadId as string;
    await control("send", "--bot", engineer.id, "--task", threadId, "--text", wrote);
    await expect.poll(() => helper(threadId), { timeout: 20_000 }).toBe("running");
    expect((await messages(threadId)).find((message) => message.role === "user" && message.text === wrote)).toMatchObject({ steered: true });
    expect(request()).toMatchObject({ status: "running" });
    const before = lines(asked).length;
    await stop(signal);

    await start({ ...directing, ...engineering({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLIES: JSON.stringify([sorted, "The boxes are counted."]) }) });
    const carried = async () => (await messages(threadId)).filter((message) => message.tool?.name === `recovery: ${carryingHelpersNotice("Engineer")}`);
    await expect.poll(async () => (await carried()).length, { timeout: 60_000, interval: 500 }).toBe(1);
    await expect.poll(async () => (await messages(threadId)).some((message) => message.role === "bot" && message.text === sorted), { timeout: 60_000, interval: 500 }).toBe(true);
    await expect.poll(() => request()?.status, { timeout: 60_000, interval: 500 }).toBe(ended);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.some((entry: any) => entry.busy === true), { timeout: 30_000 }).toBe(false);

    const again = lines(asked).slice(before).map((entry) => JSON.stringify(entry));
    expect(again[0]).toContain(BACKGROUND_HELPER_LABEL);
    expect(again[0]).toContain(wrote);
    expect(again[0]).toContain(JSON.stringify(STOPPED_HELPERS_NOTE).slice(1, -1));
    expect(again.filter((prompt) => prompt.includes(BACKGROUND_HELPER_LABEL))).toHaveLength(1);
    expect(request().cutHelpers).toBeUndefined();
    expect((await messages(threadId)).filter((message) => message.tool?.name === `notice: ${helpersStoppedLine("Engineer")}`)).toEqual([]);
  } finally {
    await close();
  }
}, 180_000);
