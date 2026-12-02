import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;
const CAPABILITY_KEY = "send-message-fixture-capability";

describe.skipIf(process.platform === "win32")("a dog answering in several messages", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let dump: string;
  let finishGate: string;

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 15_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const busy = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy === true;
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages;

  const working = async (name: string) => {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string; name: string };
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-laterdog-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, kind: "agents", skillAuthoring: false }),
    });
    expect(minted.status).toBe(201);
    return { ...bot, token: ((await minted.json()) as { token: string }).token };
  };
  const mint = async (bot: { id: string; threadId: string }) => {
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-laterdog-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, kind: "agents", skillAuthoring: false }),
    });
    expect(minted.status).toBe(201);
    return { token: ((await minted.json()) as { token: string }).token };
  };
  const sendMessage = async (dog: { token: string }, body: unknown) => {
    const res = await fetch(`${BASE}/api/internal/send-message`, {
      method: "POST",
      headers: { authorization: `Bearer ${dog.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { text?: string; error?: string } };
  };

  const settle = async (...botIds: string[]) => {
    writeFileSync(finishGate, "finish");
    for (const botId of botIds) await waitFor(async () => !(await busy(botId)), "the turn to settle");
    rmSync(finishGate, { force: true });
  };

  const startServer = async () => {
    stderr = "";
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        LATERDOG_SERVER_PORT: String(PORT),
        LATERDOG_WEBHOOK_PORT: String(PORT + 1),
        LATERDOG_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    while (!(await fetch(`${BASE}/api/health`).then((res) => res.ok, () => false))) {
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const stopServer = async (signal: NodeJS.Signals) => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => running.once("close", () => resolve()));
    running.kill(signal);
    const hard = setTimeout(() => running.kill("SIGKILL"), 5_000);
    await closed;
    clearTimeout(hard);
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-send-message-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    dump = join(home, "fake-claude-dump.json");
    finishGate = join(home, "finish-turn.gate");
    writeFileSync(
      join(home, ".laterdog", "config.json"),
      JSON.stringify({
        profile: { name: "Robin" },
        features: { autoReview: false },
        instances: {
          claude: {
            driver: "claudeAgent",
            displayName: "Fixture Claude",
            environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_FINISH_GATE: finishGate },
            config: { cli: FAKE_CLAUDE },
          },
        },
      }),
    );
    await startServer();
  }, 30_000);

  afterAll(async () => {
    if (finishGate) writeFileSync(finishGate, "finish");
    await stopServer("SIGTERM");
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("shows each sent message as its own bubble in the live turn, before the reply", async () => {
    const dog = await working("Scout");
    const sent = await api("POST", `/api/bots/${dog.id}/messages`, { text: "what's on today and is it going to rain?", threadId: dog.threadId });
    expect(sent.status).toBeLessThan(300);
    await waitFor(() => busy(dog.id), "the turn to start");
    await waitFor(async () => existsSync(dump), "the engine to take the turn");
    Object.assign(dog, await mint(dog));

    const first = await waitFor(async () => {
      const answer = await sendMessage(dog, { text: "You have two meetings today, at 10 and at 3." });
      return answer.status === 409 ? null : answer;
    }, "the engine's turn to be live");
    expect(first.status).toBe(200);
    const second = await sendMessage(dog, { text: "No rain until Friday." });
    expect(second.status).toBe(200);

    const bubbles = await waitFor(async () => {
      const texts = (await messages(dog.threadId)).filter((m) => m.role === "bot" && m.kind === "text");
      return texts.length >= 2 ? texts : null;
    }, "both messages in the chat");
    expect(bubbles.map((m) => m.text)).toEqual(expect.arrayContaining(["You have two meetings today, at 10 and at 3.", "No rain until Friday."]));
    const ids = bubbles.filter((m) => m.text === "No rain until Friday." || m.text === "You have two meetings today, at 10 and at 3.").map((m) => m.id);
    expect(new Set(ids).size).toBe(2);

    await settle(dog.id);
    const late = await sendMessage(dog, { text: "One more thing." });
    expect([401, 409]).toContain(late.status);
    expect(JSON.stringify(await messages(dog.threadId))).not.toContain("One more thing.");
  }, 90_000);
});
