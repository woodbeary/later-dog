import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";

async function restartable(before: Record<string, string>) {
  const fixture = await launchVerificationServer({ ...process.env, ...before });
  const { url, dataDir, logPath } = fixture.info;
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
  const messages = async (thread: string): Promise<any[]> => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages;
  const running = (): Array<{ threadId: string }> => {
    const file = join(dataDir, "turns-running.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  const restart = async (after: Record<string, string>) => {
    await waitForExit(server ?? fixture.child, { signal: "SIGTERM" });
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: verificationServerEnvironment(after, dataDir, Number(new URL(url).port)),
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
  };
  const close = async () => {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath }));
  };
  return { api, messages, running, restart, close, dataDir };
}

const lines = (path: string): string[] => {
  try { return readJsonLines(path).map((line) => JSON.stringify(line)); }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

it.skipIf(process.platform === "win32")("does not run an answered job again when a restart cuts the summary of its chat", async () => {
  const idle = { FAKE_CLAUDE_VERSION: "2.1.316", FAKE_CLAUDE_TURN_CONTEXT_TOKENS: "247839", FAKE_CLAUDE_IDLE_COMPACT_MS: "120000",
    LATERDOG_IDLE_COMPACT_AFTER_MS: "1000", LATERDOG_IDLE_COMPACT_TICK_MS: "1000" };
  const seen = join(process.env.TMPDIR ?? "/tmp", `cut-summary-${process.pid}-${Date.now()}.log`);
  const fixture = await restartable({ ...idle, FAKE_CLAUDE_IDLE_COMPACT_SEEN: seen });
  try {
    const prompts = join(fixture.dataDir, "prompts");
    const dog = (await fixture.api("POST", "/api/bots", { name: "Scout" })).bot;
    await fixture.api("PATCH", `/api/bots/${dog.id}/tasks/${dog.threadId}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" } });
    await fixture.api("POST", `/api/bots/${dog.id}/messages`, { threadId: dog.threadId, text: "Read the build log." });
    await expect.poll(() => existsSync(seen) && readFileSync(seen, "utf8").includes("compact "), { timeout: 40_000, interval: 250 }).toBe(true);
    expect(fixture.running().map((turn) => turn.threadId)).not.toContain(dog.threadId);

    await fixture.restart({ LATERDOG_IDLE_COMPACTION: "off", FAKE_CLAUDE_PROMPTS: prompts });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(lines(prompts)).toEqual([]);
    const rows = await fixture.messages(dog.threadId);
    expect(rows.filter((row) => row.tool?.pickup === "restart")).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 150_000);
