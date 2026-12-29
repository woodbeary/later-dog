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
import { carryingHelpersNotice } from "./restart-pickup.ts";
import { STOPPED_HELPERS_NOTE } from "./resume-helpers.ts";

const CLAUDE = { instanceId: "claude", model: "claude-sonnet-5" };
const ASKED = "Pull every loan result.";
const DONE = "The helper has the rest of the loans.";

it.skipIf(process.platform === "win32")("carries on a helper that was still working when the server shut down after the dog had replied", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-helpers-"));
  const promptsPath = join(scratch, "prompts.jsonl");
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const configPath = join(dataDir, "config.json");
  const lines = (path: string): unknown[] => existsSync(path) ? readJsonLines(path) : [];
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
    start({ FAKE_CLAUDE_MODE: "background-helper" });
    await healthy();

    const { bot } = await control("new-bot", "--name", "Scout");
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    const messages = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
    const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    const helper = async () => ((await api("GET", `/api/threads/${threadId}/runs`)) as NativeRunList)
      .runs.flatMap((run) => run.actors).find((actor) => actor.label === BACKGROUND_HELPER_LABEL)?.state;

    await control("send", "--bot", bot.id, "--task", threadId, "--text", ASKED);
    await expect.poll(async () => (await messages()).some((message) => message.text === BACKGROUND_HELPER_OPENING), { timeout: 30_000 }).toBe(true);
    await expect.poll(helper, { timeout: 20_000 }).toBe("running");
    const before = lines(promptsPath).length;
    await waitForExit(server, { signal: "SIGTERM" });

    start({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_REPLIES: JSON.stringify([DONE]) });
    await healthy();
    await expect.poll(async () => (await messages()).some((message) => message.role === "bot" && message.text === DONE), { timeout: 60_000, interval: 250 }).toBe(true);
    await expect.poll(busy, { timeout: 20_000 }).toBe(false);

    const prompts = lines(promptsPath).slice(before).map((entry) => JSON.stringify(entry));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("do not send that again");
    expect(prompts[0]).toContain(BACKGROUND_HELPER_LABEL);
    expect(prompts[0]).toContain(JSON.stringify(STOPPED_HELPERS_NOTE).slice(1, -1));
    expect((await messages()).filter((message) => message.tool?.name === `recovery: ${carryingHelpersNotice("Scout")}`)).toHaveLength(1);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
    console.info(JSON.stringify({ logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 180_000);
