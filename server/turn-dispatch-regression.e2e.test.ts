import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const MODEL = "claude-sonnet-5";
const FAKE_CODEX = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
const jsonLines = (path: string): any[] => (existsSync(path) ? readJsonLines(path) : []);

it("skips resting accounts for new dogs, fails routines fast and holds direct turns without launching an engine when already resting", async () => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const gate = join(dataDir, "claude-out-of-usage");
  const firstPrompts = join(dataDir, "claude-1-prompts.jsonl");
  const secondPrompts = join(dataDir, "claude-2-prompts.jsonl");
  const codexPrompts = join(dataDir, "codex-prompts.jsonl");
  let server: ChildProcess | undefined;

  const api = async (method: string, path: string, body?: unknown, expectedStatus?: number) => {
    const response = await fetch(url + path, {
      method,
      headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await response.json() as any;
    const context = `${method} ${path}: ${JSON.stringify(result)}`;
    if (expectedStatus === undefined) expect(response.ok, context).toBe(true);
    else expect(response.status, context).toBe(expectedStatus);
    return result;
  };

  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const cli = config.instances.claude.config.cli;
    config.instances.claude = {
      ...config.instances.claude,
      displayName: "Claude one",
      environment: {
        FAKE_CLAUDE_MODE: "usage-limit",
        FAKE_CLAUDE_USAGE_LIMIT_GATE: gate,
        FAKE_CLAUDE_USAGE_RESETS_IN: "15",
        FAKE_CLAUDE_PROMPTS: firstPrompts,
        FAKE_CLAUDE_TOOL_CALLS: "[]",
      },
    };
    config.instances["claude-two"] = {
      driver: "claudeAgent",
      displayName: "Claude two",
      config: { cli, configDir: join(dataDir, "providers", "claude-two") },
      environment: {
        FAKE_CLAUDE_MODE: "usage-limit",
        FAKE_CLAUDE_USAGE_LIMIT_GATE: gate,
        FAKE_CLAUDE_USAGE_RESETS_IN: "60",
        FAKE_CLAUDE_PROMPTS: secondPrompts,
        FAKE_CLAUDE_TOOL_CALLS: "[]",
      },
    };
    config.instances["codex-spare"] = {
      driver: "codex",
      displayName: "Codex spare",
      config: { cli: FAKE_CODEX },
      environment: {
        FAKE_CODEX_MODE: "resume",
        FAKE_CODEX_PROMPTS: codexPrompts,
        FAKE_CODEX_REPLY: "Codex ready",
        FAKE_CODEX_ACCOUNT_EMAIL: "spare@example.test",
      },
    };
    config.defaultModelSelection = { instanceId: "claude", model: MODEL };
    config.accountBattery = { enabled: true, order: { claudeAgent: ["claude", "claude-two"] } };
    writeFileSync(configPath, JSON.stringify(config));

    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/instances")).instances
      .filter((instance: any) => ["claude", "claude-two", "codex-spare"].includes(instance.instanceId) && instance.snapshot.authenticated === true)
      .length, { timeout: 20_000 }).toBe(3);

    const seed = (await api("POST", "/api/bots", { name: "Seed dog", modelSelection: { instanceId: "claude", model: MODEL } }, 201)).bot;
    writeFileSync(gate, "out of usage");
    await api("POST", `/api/bots/${seed.id}/messages`, { threadId: seed.threadId, text: "EXHAUST_BOTH_ACCOUNTS" }, 202);
    await expect.poll(async () => {
      const resting = (await api("GET", "/api/config")).accountBattery.resting;
      return Boolean(resting.claude && resting["claude-two"]);
    }, { timeout: 30_000, interval: 250 }).toBe(true);
    const promptsAfterSeed = { first: jsonLines(firstPrompts).length, second: jsonLines(secondPrompts).length };

    const freshDog = (await api("POST", "/api/bots", { name: "Fresh dog" }, 201)).bot;
    expect(freshDog.modelSelection.instanceId).toBe("codex-spare");

    const routineDog = (await api("POST", "/api/bots", { name: "Routine dog", modelSelection: { instanceId: "claude", model: MODEL } }, 201)).bot;
    const { routine } = await api("POST", "/api/routines", {
      name: "Resting check",
      prompt: "ROUTINE_SHOULD_FAIL_FAST",
      botId: routineDog.id,
      enabled: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    }, 201);
    const { run } = await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
    await expect.poll(async () => {
      const runs = (await api("GET", "/api/routines")).runs as any[];
      return runs.find((entry) => entry.id === run.id)?.status;
    }, { timeout: 10_000, interval: 100 }).toBe("failed");
    const failedRun = ((await api("GET", "/api/routines")).runs as any[]).find((entry) => entry.id === run.id);
    expect(failedRun.error).toMatch(/Claude one hit its 5-hour limit/);
    expect(jsonLines(firstPrompts).length).toBe(promptsAfterSeed.first);
    expect(jsonLines(secondPrompts).length).toBe(promptsAfterSeed.second);

    const directDog = (await api("POST", "/api/bots", { name: "Direct dog", modelSelection: { instanceId: "claude", model: MODEL } }, 201)).bot;
    await api("POST", `/api/bots/${directDog.id}/messages`, { threadId: directDog.threadId, text: "HOLD_UNTIL_RESET" }, 202);
    await expect.poll(async () => Boolean((await api("GET", "/api/config")).accountBattery.waiting?.[directDog.threadId]), { timeout: 10_000 }).toBe(true);
    expect(jsonLines(firstPrompts).length).toBe(promptsAfterSeed.first);
    expect(jsonLines(secondPrompts).length).toBe(promptsAfterSeed.second);

    rmSync(gate);
    await expect.poll(async () => {
      const messages = (await api("GET", `/api/threads/${directDog.threadId}/messages?limit=50`)).messages as any[];
      return messages.findLast((row) => row.role === "bot" && row.kind === "text")?.text;
    }, { timeout: 45_000, interval: 500 }).toBe("hello from fake claude");
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
