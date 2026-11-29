import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { waitForExit } from "../testing/cleanup.ts";

const OVERFLOW = { FAKE_CLAUDE_RESUMED_API_ERROR: "1", FAKE_CLAUDE_API_ERROR: "API Error: 400 prompt is too long: 1000412 tokens > 1000000 maximum" };

it("carries a chat that outgrew the model's context on by itself: fresh session, same request, nothing for the person to resend", async () => {
  const env = { ...process.env, ...OVERFLOW };
  const session = await launchVerificationServer(env, undefined, undefined, undefined, undefined, { scripted: true });
  let restarted: ChildProcess | undefined;
  try {
    const cli = async (...args: string[]) => await runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as any;
    const api = async (path: string, body?: unknown, method = "POST") =>
      await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
    const bot = (await cli("new-bot", "--name", "Long job")).bot;
    const thread = bot.activeTaskId;
    await api(`/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" } }, "PATCH");
    const messages = async () => (await api(`/api/threads/${thread}/messages`)).messages as any[];
    await cli("send", "--bot", bot.id, "--task", thread, "--text", "FIRST part of the job");
    expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");

    await waitForExit(session.child, { signal: "SIGTERM" });
    const log = openSync(session.info.logPath, "a", 0o600);
    restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: process.cwd(), env: verificationServerEnvironment(env, session.info.dataDir, Number(new URL(session.info.url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${session.info.url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);

    await cli("send", "--bot", bot.id, "--task", thread, "--text", "SECOND part of the job");
    const afterSecond = async () => {
      const rows = await messages();
      return rows.slice(rows.findIndex(m => m.role === "user" && m.text === "SECOND part of the job") + 1);
    };
    await expect.poll(async () => (await afterSecond()).filter(m => m.kind === "digest").length, { timeout: 90_000, interval: 500 }).toBe(2);
    expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");
    const after = await afterSecond();
    expect(after.filter(m => m.role === "user")).toEqual([]);
    expect(after.filter(m => m.kind === "activity" && m.tool?.ok === false)).toEqual([]);
    expect(after.filter(m => m.kind === "activity").map(m => m.tool?.name)).toEqual([expect.stringMatching(/^notice: .*summarized it and carried on with the same job/)]);
    const bots = JSON.parse(readFileSync(join(session.info.dataDir, "bots.json"), "utf8"));
    const task = bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread);
    expect(task.rewound).not.toBe(true);
    const argv = JSON.parse(readFileSync(session.fixtureDumpPath, "utf8")).argv as string[];
    expect(argv).not.toContain("--resume");
  } finally {
    try { if (restarted) await waitForExit(restarted, { signal: "SIGTERM" }); } finally { await session.close(); }
  }
}, 180_000);
