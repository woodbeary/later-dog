import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const FAKE_CODEX = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
const FAKE_USAGE = new URL("./testing/fake-codex-usage.mjs", import.meta.url).href;

const LIMITS = [
  { how: "a full window", app: {}, percent: "100" },
  { how: "only a worded time", app: { FAKE_CODEX_USAGE_LIMIT_PERCENT: "90", FAKE_CODEX_USAGE_LIMIT_MESSAGE: "You've hit your usage limit. Try again in 2 days." }, percent: "90" },
];

it.each(LIMITS)("picks up a chat waiting on $how as soon as its Codex reset is used", async ({ app, percent }) => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const gate = join(dataDir, "codex-out-of-usage");
  const calls = join(dataDir, "codex-calls.jsonl");
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    mkdirSync(join(dataDir, ".codex"), { recursive: true });
    writeFileSync(join(dataDir, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", account_id: "fixture-account" } }));
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.codex = {
      driver: "codex", displayName: "Codex", config: { cli: FAKE_CODEX },
      environment: { FAKE_CODEX_MODE: "usage-limit", FAKE_CODEX_USAGE_LIMIT_GATE: gate, FAKE_CODEX_USAGE_RESETS_IN: "7200", FAKE_CODEX_CALLS_LOG: calls, ...app },
    };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", "--import", FAKE_USAGE, fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), FAKE_CODEX_USAGE_CALLS: calls, FAKE_CODEX_USAGE_GATE: gate, FAKE_CODEX_USAGE_PERCENT: percent },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/instances")).instances
      .find((instance: any) => instance.instanceId === "codex")?.snapshot.state, { timeout: 30_000, interval: 500 }).toBe("available");

    writeFileSync(gate, "out of usage");
    const { bot } = await runControlLaterDog(["new-bot", "--name", "Reset", "--url", url]) as any;
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default" }, updateBotDefault: true });
    await runControlLaterDog(["send", "--bot", bot.id, "--task", threadId, "--text", "Say hello", "--url", url]);
    await expect.poll(async () => (await api("GET", "/api/config")).accountBattery.waiting?.[threadId], { timeout: 45_000, interval: 250 }).toBeTruthy();
    const usage = await api("GET", "/api/plan-usage?refresh=1");
    expect(usage.providers.find((row: any) => row.id === "codex")?.resets).toEqual({ available: 1 });

    expect(await api("POST", "/api/plan-usage/reset", { instanceId: "codex", attemptId: "attempt-0001" })).toEqual({ outcome: "reset" });
    const replied = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages
      .some((row: any) => row.role === "bot" && row.kind === "text" && row.text === "done from fake codex");
    await expect.poll(replied, { timeout: 45_000, interval: 250 }).toBe(true);
    expect((existsSync(calls) ? readJsonLines(calls) : []).filter((call: any) => call.method === "account/rateLimitResetCredit/consume")).toHaveLength(1);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 180_000);
