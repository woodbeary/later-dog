import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { pickingUpNotice } from "./restart-pickup.ts";

it.skipIf(process.platform === "win32")("finishes the job a planned restart cut before the message waiting behind it, and picks up a job that had started from the queue", async () => {
  const fixture = await launchVerificationServer({});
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
  const prompts = (thread: string): string[] => {
    try { return readJsonLines(join(dataDir, `${thread}.prompts`)).map((prompt) => JSON.stringify(prompt)); }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const start = async () => {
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
  try {
    const wrapper = join(dataDir, "gated-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync } from "node:fs";',
      'import { basename, join } from "node:path";',
      "const thread = basename(process.cwd());",
      `const home = ${JSON.stringify(dataDir)};`,
      'process.env.FAKE_CLAUDE_MODE = existsSync(join(home, "restarted")) ? "happy" : "slow";',
      'process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(home, thread + ".gate");',
      'process.env.FAKE_CLAUDE_PROMPTS = join(home, thread + ".prompts");',
      'process.stdin.on("end", () => process.exit(0));',
      `await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url))).href)});`,
    ].join("\n"), { mode: 0o700 });
    await api("PATCH", "/api/instances/claude", { cli: wrapper });
    await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } });
    const behind = (await api("POST", "/api/bots", { name: "Scout" })).bot;
    const queued = (await api("POST", "/api/bots", { name: "Rex" })).bot;
    const second = (await api("POST", `/api/bots/${queued.id}/tasks`, { title: "Second job" })).task;

    await api("POST", `/api/bots/${behind.id}/messages`, { threadId: behind.threadId, text: "Write the release notes." });
    await expect.poll(() => prompts(behind.threadId).length, { timeout: 20_000 }).toBe(1);
    await api("POST", `/api/bots/${behind.id}/messages`, { threadId: behind.threadId, text: "Also add a footer.", deliver: "queue" });

    await api("POST", `/api/bots/${queued.id}/messages`, { threadId: queued.threadId, text: "First job." });
    await expect.poll(() => prompts(queued.threadId).length, { timeout: 20_000 }).toBe(1);
    await api("POST", `/api/bots/${queued.id}/messages`, { threadId: second.threadId, text: "Second job." });
    writeFileSync(join(dataDir, `${queued.threadId}.gate`), "finish the first job");
    await expect.poll(() => prompts(second.threadId).length, { timeout: 20_000 }).toBe(1);

    await waitForExit(fixture.child, { signal: "SIGTERM" });
    writeFileSync(join(dataDir, "restarted"), "finish every turn from here on");
    await start();

    await expect.poll(() => prompts(behind.threadId).length, { timeout: 30_000, interval: 250 }).toBe(3);
    const [, again, footer] = prompts(behind.threadId);
    expect(again).toContain("later.dog restarted while you were working");
    expect(again).toContain("Write the release notes.");
    expect(footer).toContain("Also add a footer.");
    const rows = await messages(behind.threadId);
    const pickedUp = rows.findIndex((row) => row.tool?.name === `recovery: ${pickingUpNotice("Scout")}`);
    expect(pickedUp).toBeGreaterThan(-1);
    expect(rows.findIndex((row) => row.role === "user" && row.text === "Also add a footer.")).toBeGreaterThan(pickedUp);

    await expect.poll(() => prompts(second.threadId).length, { timeout: 30_000, interval: 250 }).toBe(2);
    expect(prompts(second.threadId)[1]).toContain("later.dog restarted while you were working");
    expect(prompts(second.threadId)[1]).toContain("Second job.");
    const secondRows = await messages(second.threadId);
    expect(secondRows.map((row) => row.tool?.name)).toContain(`recovery: ${pickingUpNotice("Rex")}`);
    expect(secondRows.some((row) => row.tool?.name?.startsWith("Queued follow-up interrupted"))).toBe(false);
  } finally {
    writeFileSync(join(dataDir, "restarted"), "finish every turn from here on");
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath }));
  }
}, 180_000);
