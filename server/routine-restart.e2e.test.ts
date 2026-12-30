import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../scripts/control-laterdog.ts";
import type { RoutineRun } from "./routines.ts";
import { waitForExit } from "./testing/cleanup.ts";

it("finishes a routine run a killed server cut off, once, in the chat it was in", async () => {
  const fixture = await launchVerificationServer();
  const { url, dataDir, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return await response.json() as any;
  };
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME: dataDir, USERPROFILE: dataDir, LATERDOG_HOME: dataDir,
    APPDATA: join(dataDir, "AppData", "Roaming"), LOCALAPPDATA: join(dataDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(dataDir, ".config"), XDG_CACHE_HOME: join(dataDir, ".cache"),
    XDG_DATA_HOME: join(dataDir, ".local", "share"), HERMES_HOME: join(dataDir, ".hermes"),
    TEMP: join(dataDir, "tmp"), TMP: join(dataDir, "tmp"), TMPDIR: join(dataDir, "tmp"),
    LATERDOG_SERVER_PORT: new URL(url).port, LATERDOG_WEBHOOK_PORT: String(Number(new URL(url).port) + 1),
    PATH: dirname(process.execPath),
  });
  const start = async (mode: string) => {
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...env, FAKE_CLAUDE_MODE: mode }, stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(() => api("/api/routines").then(() => true, () => false), { timeout: 30_000, interval: 150 }).toBe(true);
  };
  const run = async (id: string): Promise<RoutineRun | undefined> => ((await api("/api/routines")).runs as RoutineRun[]).find((candidate) => candidate.id === id);
  try {
    const bot = (await api("/api/bots", { name: "Cut off probe" })).bot;
    const routine = (await api("/api/routines", { name: "Long job", prompt: "Do the long job", botId: bot.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine;
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    await start("hang");
    const started = (await api(`/api/routines/${routine.id}/run`, {})).run as RoutineRun;
    await expect.poll(async () => (await run(started.id))?.status, { timeout: 20_000, interval: 150 }).toBe("running");
    const threadId = (await run(started.id))!.threadId!;
    const messages = () => runControlLaterDog(["messages", "--bot", bot.id, "--task", threadId, "--url", url]);
    await expect.poll(async () => JSON.stringify(await messages()), { timeout: 20_000, interval: 250 }).toContain("Do the long job");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await waitForExit(server, { signal: "SIGKILL" });
    await start("happy");
    await expect.poll(async () => (await run(started.id))?.status, { timeout: 30_000, interval: 200 }).toMatch(/completed|failed/);
    const after = await run(started.id);
    expect({ status: after?.status, error: after?.error, threadId: after?.threadId }).toEqual({ status: "completed", error: undefined, threadId });
    const transcript = JSON.stringify(await messages());
    expect(transcript).not.toContain("already working");
    expect(transcript).not.toContain("picking up");
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 90_000);
