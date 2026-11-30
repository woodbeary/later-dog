import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";

const CLAUDE = { instanceId: "claude", model: "claude-sonnet-5" };

it.skipIf(process.platform === "win32")("carries a chat on within seconds after its engine is killed mid-turn, with one plain line and no message from the person", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-killed-"));
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.claude.environment = { ...config.instances.claude.environment,
      FAKE_CLAUDE_KILLED_ONCE: join(scratch, "killed"), FAKE_CLAUDE_REPLIES: JSON.stringify(["harbor"]) };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), LATERDOG_STALL_WATCH: "act" },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
    const { bot } = await runControlLaterDog(["new-bot", "--name", "Scout", "--url", url]) as any;
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    const messages = async (): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
    await runControlLaterDog(["send", "--bot", bot.id, "--task", threadId, "--text", "Reply with the word harbor.", "--url", url]);
    const crashed = (rows: any[]) => rows.find((message) => message.tool?.ok === false && /before result/.test(`${message.tool.detail ?? ""} ${message.tool.name}`));
    await expect.poll(async () => Boolean(crashed(await messages())), { timeout: 30_000, interval: 250 }).toBe(true);
    const failedAt = crashed(await messages()).at as number;
    await expect.poll(async () => (await messages()).some((message) => message.role === "bot" && message.kind === "text" && message.text === "harbor"),
      { timeout: 20_000, interval: 250 }).toBe(true);
    const rows = await messages();
    const answer = rows.find((message) => message.role === "bot" && message.kind === "text" && message.text === "harbor")!;
    expect(answer.at - failedAt).toBeLessThan(15_000);
    expect(rows.filter((message) => message.tool?.pickup === "watch")).toEqual([
      expect.objectContaining({ tool: { name: "recovery: Scout stopped before finishing, so it is carrying on by itself.", ok: true, pickup: "watch" } }),
    ]);
    expect(rows.filter((message) => message.role === "user")).toHaveLength(1);
  } finally {
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    rmSync(scratch, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 120_000);
