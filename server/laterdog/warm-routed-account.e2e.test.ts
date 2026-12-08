import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";

const MODEL = "claude-sonnet-5";
const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];

it("warms the account a chat's next message runs on, so the message uses that engine instead of starting another", async () => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const outOfUsage = join(dataDir, "account-1-out-of-usage");
  const firstStarts = join(dataDir, "account-1-starts");
  const secondStarts = join(dataDir, "account-2-starts");
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const cli = config.instances.claude.config.cli;
    config.instances.claude = { ...config.instances.claude, displayName: "Claude account 1", environment: {
      FAKE_CLAUDE_MODE: "usage-limit", FAKE_CLAUDE_USAGE_LIMIT_GATE: outOfUsage, FAKE_CLAUDE_USAGE_RESETS_IN: "3600",
      FAKE_CLAUDE_STARTS: firstStarts, FAKE_CLAUDE_TOOL_CALLS: "[]",
    } };
    config.instances["claude-two"] = { driver: "claudeAgent", displayName: "Claude account 2", config: { cli, configDir: join(dataDir, "providers", "claude-two") },
      environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_STARTS: secondStarts, FAKE_CLAUDE_TOOL_CALLS: "[]", FAKE_CLAUDE_REPLIES: JSON.stringify(["first answer", "second answer"]), FAKE_CLAUDE_REPLY_STATE: join(dataDir, "account-2-replies") } };
    config.accountBattery = { enabled: true, order: { claudeAgent: ["claude", "claude-two"] } };
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), LATERDOG_CLAUDE_SESSION_IDLE_MS: "10000" },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; } }, { timeout: 20_000 }).toBe(true);

    const { bot } = await runControlLaterDog(["new-bot", "--name", "Routed", "--url", url]) as any;
    const threadId = bot.activeTaskId as string;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: { instanceId: "claude", model: MODEL }, updateBotDefault: true });
    const dog = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id);
    const replies = async (): Promise<string[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages
      .filter((row: any) => row.role === "bot" && row.kind === "text").map((row: any) => row.text);
    const answered = (text: string) => expect.poll(async () => !(await dog()).busy && (await replies()).includes(text), { timeout: 30_000, interval: 250 }).toBe(true);
    const send = (text: string) => runControlLaterDog(["send", "--bot", bot.id, "--task", threadId, "--text", text, "--url", url]);
    const engineLines = () => readFileSync(logPath, "utf8").split("\n").filter((line) => line.includes(`[engine] ${threadId.slice(0, 8)} `));

    writeFileSync(outOfUsage, "out of usage");
    await send("first");
    await answered("first answer");
    expect((await dog()).modelSelection.instanceId, "the dog keeps its own account while this chat runs on the other").toBe("claude");
    await expect.poll(() => engineLines().some((line) => line.endsWith("closes: idle")), { timeout: 30_000, interval: 250 }).toBe(true);
    const before = { first: lines(firstStarts).length, second: lines(secondStarts).length, engine: engineLines().length };

    expect((await api("POST", `/api/bots/${bot.id}/warm?wait=1`, { threadId })).outcome).toBe("started");
    await expect.poll(() => lines(secondStarts).length, { message: "the engine starts on the account the chat runs on", timeout: 10_000 }).toBe(before.second + 1);
    expect(lines(firstStarts)).toHaveLength(before.first);

    await send("second");
    await answered("second answer");
    expect(lines(secondStarts), "the message ran on the engine warmed for it").toHaveLength(before.second + 1);
    expect(lines(firstStarts)).toHaveLength(before.first);
    expect(engineLines().slice(before.engine).filter((line) => line.includes("closes: engine handoff"))).toEqual([]);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
