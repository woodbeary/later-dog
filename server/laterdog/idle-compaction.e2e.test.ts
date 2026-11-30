import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { removeTempDir } from "../testing/cleanup.ts";

it("compacts a nearly full chat with its own engine while it is idle, so the next message does not wait for it, and holds that message until it is done", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-idle-compact-"));
  const seenFile = join(scratch, "idle-compact.log");
  const session = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_IDLE_COMPACT_SEEN: seenFile,
    FAKE_CLAUDE_VERSION: "2.1.316",
    FAKE_CLAUDE_TURN_CONTEXT_TOKENS: "247839",
    FAKE_CLAUDE_IDLE_COMPACT_MS: "2500",
    LATERDOG_IDLE_COMPACT_AFTER_MS: "1000",
    LATERDOG_IDLE_COMPACT_TICK_MS: "1000",
  });
  try {
    const cli = async (...args: string[]) => await runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as any;
    const api = async (path: string, body?: unknown, method = "POST") =>
      await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
    const bot = (await cli("new-bot", "--name", "Drawer")).bot;
    const thread = bot.activeTaskId;
    await api(`/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" } }, "PATCH");
    const seen = () => existsSync(seenFile) ? readFileSync(seenFile, "utf8").trim().split("\n").map((line) => line.split(" ")) : [];
    const context = async () => {
      const bots = (await api("/api/bots?messages=0", undefined, "GET")).bots as any[];
      return bots.find((b) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread).usage?.context?.tokens;
    };

    await cli("send", "--bot", bot.id, "--task", thread, "--text", "FIRST: read the big log");
    expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");
    expect(await context()).toBe(247839);

    await expect.poll(() => seen().filter(([what]) => what === "compact").length, { timeout: 30_000, interval: 250 }).toBe(1);
    await cli("send", "--bot", bot.id, "--task", thread, "--text", "SECOND: what did it say");
    expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");

    const lines = seen();
    expect(lines.map(([what]) => what)).toEqual(["turn", "compact", "compacted", "turn"]);
    expect(new Set(lines.map(([, pid]) => pid)).size).toBe(1);
    expect(Number(lines[3]![2])).toBeGreaterThanOrEqual(Number(lines[2]![2]));

    const rows = (await api(`/api/threads/${thread}/messages?limit=100`, undefined, "GET")).messages as any[];
    const firstReply = rows.findIndex((m) => m.role === "bot" && m.kind === "text");
    const compacted = rows.findIndex((m) => m.kind === "activity" && m.tool?.compaction === true);
    const second = rows.findIndex((m) => m.role === "user" && m.text === "SECOND: what did it say");
    expect(compacted).toBeGreaterThan(firstReply);
    expect(rows[compacted].tool.output).toMatch(/Before: 247,839 tokens[\s\S]*After: 12,209 tokens/);
    expect(rows.slice(second).filter((m) => m.kind === "activity" && m.tool?.compaction)).toEqual([]);
    expect(rows.filter((m) => m.kind === "activity" && m.tool?.ok === false)).toEqual([]);
    expect(rows.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["FIRST: read the big log", "SECOND: what did it say"]);
    expect(readFileSync(session.info.logPath, "utf8")).toMatch(/\[idle-compaction\] \S+ compacted while idle: 248K -> 12K tokens/);
  } finally {
    await session.close();
    await removeTempDir(scratch);
  }
}, 150_000);
