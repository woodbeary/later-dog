import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { START_MARKER_FILE } from "./safe-mode.ts";
import { saveSwarmSetting } from "./swarm.ts";
import { TASK_RETURN_WATCH_MS } from "./task-returns.ts";

const CLAUDE = { instanceId: "claude", model: "claude-sonnet-5" };
const NEVER_HEALTHY = 10 * 60_000;
const SLOW_MACHINE_MS = 90_000;

it.skipIf(process.platform === "win32")("boots in safe mode after three crashes, starts nothing on its own, keeps chats working, and returns to normal", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-safe-mode-e2e-"));
  const promptsPath = join(scratch, "prompts.jsonl");
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const port = Number(new URL(url).port);
  const configPath = join(dataDir, "config.json");
  const marker = join(dataDir, START_MARKER_FILE);
  let server: ChildProcess | undefined;

  const configure = (safeMode: boolean, environment: Record<string, string>) => {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.features = { ...config.features, safeMode };
    config.instances.claude.environment = { ...config.instances.claude.environment, FAKE_CLAUDE_PROMPTS: promptsPath, ...environment };
    writeFileSync(configPath, JSON.stringify(config));
  };
  const spawnServer = (healthyMs: number) => {
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, port), LATERDOG_SAFE_MODE_HEALTHY_MS: String(healthyMs) },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    return server;
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const health = async () => api("GET", "/api/health");
  const boot = async (healthyMs: number) => {
    spawnServer(healthyMs);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: SLOW_MACHINE_MS }).toBe(true);
  };
  const stop = async (signal: NodeJS.Signals) => { await waitForExit(server!, { signal }); };
  const crashOnTakenPort = async (times: number) => {
    const blocker = createServer((socket) => socket.destroy());
    blocker.listen(port, "127.0.0.1");
    await once(blocker, "listening");
    const notes: number[] = [];
    try {
      for (let attempt = 0; attempt < times; attempt++) {
        const [code] = await once(spawnServer(NEVER_HEALTHY), "exit");
        expect(code).not.toBe(0);
        notes.push(existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")).starts.length : 0);
      }
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
    return notes;
  };
  const control = async (...args: string[]) => runControlLaterDog([...args, "--url", url]) as Promise<any>;
  const prompts = (): string[] => existsSync(promptsPath) ? readFileSync(promptsPath, "utf8").trim().split("\n").filter(Boolean) : [];
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  const busy = async (botId: string) => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId)?.busy === true;
  const newDog = async (name: string) => {
    const { bot } = await control("new-bot", "--name", name);
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.activeTaskId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    return { botId: bot.id as string, threadId: bot.activeTaskId as string };
  };

  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    configure(true, { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_REPLIES: JSON.stringify(["I'm checking the login flow now."]) });

    await boot(200);
    await expect.poll(() => existsSync(marker), { timeout: SLOW_MACHINE_MS }).toBe(false);
    const worker = await newDog("Scout");
    const main = await newDog("Keeper");
    await api("PATCH", "/api/main-dog", { botId: main.botId });
    await control("send", "--bot", worker.botId, "--task", worker.threadId, "--text", "Fix the login bug.");
    await expect.poll(() => busy(worker.botId), { timeout: SLOW_MACHINE_MS }).toBe(true);
    await expect.poll(() => prompts().length, { timeout: SLOW_MACHINE_MS }).toBe(1);
    const due = Date.now() + 5_000;
    await api("POST", "/api/routines", { name: "Water", prompt: "Water the plants.", botId: main.botId, schedule: { type: "once", at: due } });
    await stop("SIGKILL");
    writeFileSync(gate, "done");
    configure(true, { FAKE_CLAUDE_MODE: "happy" });

    expect(await crashOnTakenPort(3)).toEqual([1, 2, 3]);

    await expect.poll(() => Date.now() > due, { timeout: SLOW_MACHINE_MS }).toBe(true);
    const startedAt = Date.now() - 60_000;
    const returnsFile = join(dataDir, "task-returns.json");
    const swarmsFile = join(dataDir, "swarms.json");
    const leftReturn = [{ botId: main.botId, parentThreadId: main.threadId, threadId: worker.threadId, title: "flights", startedAt, state: "done", reply: "Two on Friday." }];
    const leftSwarm = [{ id: "left-swarm", botId: main.botId, parentThreadId: main.threadId, goal: "check pages", gather: "List them.", startedAt, deadline: startedAt + 7_200_000, parts: [{ title: "Page 1", state: "waiting", instruction: "Check page 1." }] }];
    writeFileSync(returnsFile, JSON.stringify(leftReturn));
    writeFileSync(swarmsFile, JSON.stringify(leftSwarm));
    saveSwarmSetting(dataDir, { enabled: true, parallel: 4, perSwarm: 2 });

    await boot(8_000);
    expect((await health()).safeMode).toBe(true);
    await expect.poll(async () => (await messages(main.threadId)).filter((message) => message.tool?.name?.startsWith("notice: later.dog closed soon after starting 3 times")).length, { timeout: SLOW_MACHINE_MS }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, TASK_RETURN_WATCH_MS + 3_000));
    expect(prompts()).toHaveLength(1);
    expect(JSON.parse(readFileSync(returnsFile, "utf8"))).toEqual(leftReturn);
    expect(JSON.parse(readFileSync(swarmsFile, "utf8"))).toEqual(leftSwarm);
    expect((await api("GET", "/api/routines")).runs).toEqual([]);
    expect((await messages(worker.threadId)).filter((message) => message.tool?.pickup)).toEqual([]);
    expect(await busy(worker.botId)).toBe(false);

    await control("send", "--bot", main.botId, "--task", main.threadId, "--text", "Are you there?");
    await expect.poll(async () => (await messages(main.threadId)).some((message) => message.role === "bot" && message.kind === "text" && message.turnTerminal), { timeout: SLOW_MACHINE_MS, interval: 250 }).toBe(true);
    expect(prompts()).toHaveLength(2);
    await expect.poll(() => existsSync(marker), { timeout: SLOW_MACHINE_MS }).toBe(false);
    await stop("SIGTERM");

    await boot(NEVER_HEALTHY);
    expect((await health()).safeMode).toBe(false);
    await expect.poll(async () => (await messages(worker.threadId)).filter((message) => message.tool?.pickup === "restart").length, { timeout: SLOW_MACHINE_MS, interval: 250 }).toBe(1);
    await expect.poll(async () => (await api("GET", "/api/routines")).runs.map((run: any) => run.status), { timeout: SLOW_MACHINE_MS, interval: 250 }).toEqual(["completed"]);
    await expect.poll(() => JSON.parse(readFileSync(swarmsFile, "utf8"))[0].parts[0].state, { timeout: SLOW_MACHINE_MS, interval: 250 }).not.toBe("waiting");
    await expect.poll(() => JSON.parse(readFileSync(returnsFile, "utf8"))[0].returnedAt, { timeout: SLOW_MACHINE_MS, interval: 250 }).toBeGreaterThan(startedAt);
    await stop("SIGTERM");
    expect(existsSync(marker)).toBe(false);

    for (let restart = 0; restart < 3; restart++) {
      spawnServer(NEVER_HEALTHY);
      await expect.poll(() => existsSync(marker), { timeout: SLOW_MACHINE_MS, interval: 10 }).toBe(true);
      await stop("SIGTERM");
      expect(existsSync(marker)).toBe(false);
    }
    await boot(NEVER_HEALTHY);
    expect((await health()).safeMode).toBe(false);
    await stop("SIGTERM");

    configure(false, {});
    expect(await crashOnTakenPort(3)).toEqual([0, 0, 0]);
    await boot(NEVER_HEALTHY);
    expect(await health()).not.toHaveProperty("safeMode");
    expect(existsSync(marker)).toBe(false);
    await stop("SIGTERM");
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) await waitForExit(server, { signal: "SIGKILL" });
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 900_000);
