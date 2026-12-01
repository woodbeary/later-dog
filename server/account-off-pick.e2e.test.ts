import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { waitForExit } from "./testing/cleanup.ts";

const MODEL = "claude-opus-5-5";

it("refuses to give a dog an account that is turned off, keeps the dog on its own off account, and accepts the account once it is back on", async () => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const call = async (method: string, path: string, body?: unknown) => await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const cli = config.instances.claude.config.cli;
    config.instances.claude = { ...config.instances.claude, displayName: "Claude account 1", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_TOOL_CALLS: "[]" } };
    config.instances["claude-two"] = { driver: "claudeAgent", displayName: "Claude account 2", config: { cli, configDir: join(dataDir, "providers", "claude-two") },
      environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_TOOL_CALLS: "[]" } };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; } }, { timeout: 20_000 }).toBe(true);

    const { bot } = await runControlLaterDog(["new-bot", "--name", "Picky", "--url", url]) as any;
    const threadId = bot.activeTaskId as string;
    const pick = (instanceId: string) => call("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: { instanceId, model: MODEL }, updateBotDefault: true });
    const setEnabled = async (instanceId: string, enabled: boolean) => {
      expect((await call("PATCH", `/api/instances/${instanceId}`, { enabled })).ok).toBe(true);
      await expect.poll(async () => (await (await call("GET", "/api/instances")).json() as any).instances.find((row: any) => row.instanceId === instanceId)?.enabled !== false, { timeout: 20_000 }).toBe(enabled);
    };

    expect((await pick("claude")).status).toBe(200);
    await setEnabled("claude-two", false);
    const refused = await pick("claude-two");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).toContain("this account is off");
    await setEnabled("claude", false);
    expect((await pick("claude")).status).toBe(200);
    await setEnabled("claude-two", true);
    expect((await pick("claude-two")).status).toBe(200);
    const dog = (await (await call("GET", "/api/bots?messages=0")).json() as any).bots.find((row: any) => row.id === bot.id);
    expect(dog.modelSelection.instanceId).toBe("claude-two");
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
