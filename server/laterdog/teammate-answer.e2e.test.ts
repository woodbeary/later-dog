import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { BACKGROUND_HELPER_ANSWER, BACKGROUND_HELPER_CHECK_IN, BACKGROUND_HELPER_LABEL, BACKGROUND_HELPER_OPENING } from "../testing/fake-claude-background-helper.ts";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("a question for a dog whose helper is still working", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let output = "";

  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    const answer = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(answer)}\n${output}`);
    return answer;
  };
  const rows = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages`)).messages;
  const requests = (): any[] => {
    const file = join(home, ".laterdog", "room-handoffs.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-teammate-answer-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        asker: { driver: "claudeAgent", environment: { FAKE_CLAUDE_ROOM_PLAN: join(home, "plan.json") }, config: { cli: FAKE_CLAUDE, fullAuto: true } },
        helper: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "background-helper", FAKE_CLAUDE_VERSION: "2.1.316" }, config: { cli: FAKE_CLAUDE, fullAuto: true } },
      },
    }));
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(port), PATH: process.env.PATH ?? "" };
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", (chunk) => (output += chunk));
    child.stdout!.on("data", (chunk) => (output += chunk));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. output:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  const dog = async (name: string, instanceId: string) => {
    const created = (await api("POST", "/api/bots", { name })).bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId, model: "claude-sonnet-5-5" } });
    return (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === created.id);
  };

  it("gets the answer the busy dog addresses to it, not its progress line, while the helper carries on", async () => {
    const biz = await dog("Biz", "asker");
    const proxy = await dog("Proxy", "helper");
    writeFileSync(join(home, "plan.json"), JSON.stringify({
      [biz.id]: { steps: [{ arguments: { bot_ids: [proxy.id], message: "Send me the business listings" } }], reply: "Asked Proxy", resumeReply: "Proxy answered" },
    }));

    await api("POST", `/api/bots/${proxy.id}/messages`, { text: "Pull every loan in the background", sendId: "send-proxy-000001" });
    await expect.poll(async () => (await api("GET", `/api/threads/${proxy.threadId}/runs`))?.runs.flatMap((run: any) => run.actors).find((actor: any) => actor.label === BACKGROUND_HELPER_LABEL)?.state, { timeout: 20_000, interval: 200 }).toBe("running");
    await api("POST", `/api/bots/${biz.id}/messages`, { text: "Ask Proxy for the business listings", sendId: "send-biz-00000001" });

    await expect.poll(() => requests().find((node) => node.parentId)?.joined, { timeout: 40_000, interval: 200 }).toBe(true);
    await expect.poll(() => requests().find((node) => node.parentId)?.status, { timeout: 30_000, interval: 200 }).toBe("completed");
    expect(requests().find((node) => node.parentId)).toMatchObject({ result: BACKGROUND_HELPER_ANSWER });
    expect((await rows(proxy.threadId)).map((row) => row.text)).toContain(BACKGROUND_HELPER_CHECK_IN);
    expect((await rows(proxy.threadId)).filter((row) => row.text === BACKGROUND_HELPER_OPENING)).toHaveLength(1);
    await expect.poll(async () => (await rows(biz.threadId)).some((row) => row.text === "Proxy answered"), { timeout: 30_000, interval: 200 }).toBe(true);
    expect((await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === proxy.id).busy).toBe(true);
  }, 120_000);
});
