import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leasePortBlock } from "../testing/ports.ts";
import { openSse } from "../testing/sse.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;
const REPLY = "Your order form is fixed: the soup now reads Spring soup, and the tests pass.";

describe.skipIf(process.platform === "win32")("a dog's face hears it start typing its reply", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-reply-typing-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    const streamFile = join(home, "stream.json");
    writeFileSync(streamFile, JSON.stringify({ everyMs: 120, chars: 4 }));
    writeFileSync(
      join(home, ".laterdog", "config.json"),
      JSON.stringify({
        instances: {
          claudeTypes: {
            driver: "claudeAgent",
            environment: { FAKE_CLAUDE_STREAM_FILE: streamFile, FAKE_CLAUDE_REPLIES: JSON.stringify([REPLY]) },
            config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
          },
        },
      }),
    );
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(PORT) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    while (!(await fetch(`${BASE}/api/health`).then((res) => res.ok, () => false))) {
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    child?.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.on("close", () => resolve());
      setTimeout(() => (child.kill("SIGKILL"), resolve()), 5_000).unref?.();
    });
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("sends the dog as replying within a second of its first words, while the words themselves stay with the engine", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeTypes", model: "claude-fake" } });
    const events = await openSse(`${BASE}/api/events`);
    const seen = new Map<any, number>();
    const stamp = (frame: any) => {
      if (!seen.has(frame)) seen.set(frame, Date.now());
      return true;
    };
    const ours = (frame: any) => frame?.kind === "bot" && frame.bot?.id === created.id;
    try {
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "fix the order form" })).status).toBe(202);
      const firstWords = await events.until((frame) => frame?.kind === "runtime" && frame.event?.threadId === created.threadId
        && frame.event.type === "content.delta" && frame.event.streamKind === "assistant_text" && stamp(frame), 30_000);
      const heardAt = seen.get(firstWords)!;
      const replying = await events.until((frame) => ours(frame) && frame.bot.step?.kind === "replying" && stamp(frame), 5_000);
      expect(seen.get(replying)! - heardAt).toBeLessThan(1_000);
      const since = replying.bot.step.startedAt;
      expect(replying.bot.step).toEqual({ id: `reply:${created.threadId}:${since}`, kind: "replying", startedAt: since, lastActivityAt: since });
      expect(replying.bot.busy).toBe(true);
      expect(replying.bot.messages ?? []).not.toContainEqual(expect.objectContaining({ role: "bot", kind: "text", text: REPLY }));

      const live = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === created.id);
      expect(live.step).toEqual(replying.bot.step);
      expect(live.tasks.find((task: any) => task.threadId === created.threadId).step).toEqual(replying.bot.step);

      const settled = await events.until((frame) => ours(frame) && frame.bot.busy === false, 30_000);
      expect(settled.bot.step).toBeNull();
      const ids = events.frames.filter(ours).map((frame) => frame.bot.step?.id ?? null).filter((id, index, all) => id !== all[index - 1]);
      expect(ids.filter((id) => id?.startsWith("reply:"))).toEqual([replying.bot.step.id]);
      expect(ids.at(-1)).toBeNull();
      const messages = (await api("GET", `/api/threads/${created.threadId}/messages`)).body.messages ?? [];
      expect(messages.filter((message: any) => message.role === "bot" && message.kind === "text").map((message: any) => message.text)).toContain(REPLY);
    } finally {
      events.close();
    }
  }, 60_000);
});
