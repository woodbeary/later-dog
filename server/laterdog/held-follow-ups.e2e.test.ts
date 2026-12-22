import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;
const CAPABILITY_KEY = "held-follow-ups-fixture-capability";
const VAULT_KEY = Buffer.alloc(32, 9).toString("base64");
const VALUE = "sk_live_held_fixture_value";

describe.skipIf(process.platform === "win32")("a card answered while the dog cannot start, then a restart", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let finishGate: string;
  let held: string;

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> => {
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
  const replies = async (threadId: string) => (await messages(threadId)).filter((m) => m.role === "bot" && m.text === "fixture turn completed").length;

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
        LATERDOG_TEST_VAULT_KEY: VAULT_KEY,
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
  const stopServer = async () => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => running.once("close", () => resolve()));
    running.kill("SIGTERM");
    const hard = setTimeout(() => running.kill("SIGKILL"), 10_000);
    await closed;
    clearTimeout(hard);
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-held-follow-ups-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    finishGate = join(home, "finish-turn.gate");
    held = join(home, ".laterdog", "held-follow-ups.json");
    writeFileSync(
      join(home, ".laterdog", "config.json"),
      JSON.stringify({
        profile: { name: "Robin" },
        features: { autoReview: false },
        threads: { maxConcurrentPerBot: 1 },
        instances: {
          claude: {
            driver: "claudeAgent",
            displayName: "Fixture Claude",
            environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_FINISH_GATE: finishGate },
            config: { cli: FAKE_CLAUDE },
          },
        },
      }),
    );
    await startServer();
  }, 30_000);

  afterAll(async () => {
    if (finishGate) writeFileSync(finishGate, "finish");
    await stopServer();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("wakes the dog once after the restart, and keeps no value on disk meanwhile", async () => {
    const created = await api("POST", "/api/bots", { name: "Ledger", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
    const bot = created.body.bot as { id: string; threadId: string };
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-laterdog-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: bot.id, threadId: bot.threadId, kind: "agents", skillAuthoring: false }),
    });
    const { token } = (await minted.json()) as { token: string };
    const asked = await fetch(`${BASE}/api/internal/vault-secret`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "ask", name: "STRIPE_SECRET_KEY", label: "Stripe secret key" }),
    });
    expect(asked.status).toBe(200);
    const card = (await messages(bot.threadId)).find((m) => m.kind === "secret");

    const other = (await api("POST", `/api/bots/${bot.id}/tasks`, {})).body.task as { threadId: string };
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: other.threadId, text: "keep working" })).status).toBeLessThan(300);
    await waitFor(() => busy(bot.id), "the other thread to be working");

    const saved = await api("POST", `/api/bots/${bot.id}/secret-cards/${card.id}/vault`, { threadId: bot.threadId, value: VALUE });
    expect(saved.body).toMatchObject({ provided: true, resumed: true });
    expect(await replies(bot.threadId)).toBe(0);

    await stopServer();
    expect(existsSync(held)).toBe(true);
    const kept = readFileSync(held, "utf8");
    expect(kept).toContain(card.id);
    expect(kept).not.toContain(VALUE);

    await startServer();
    expect(existsSync(held)).toBe(false);
    writeFileSync(finishGate, "finish");
    await waitFor(async () => (await replies(bot.threadId)) === 1, "the dog to be woken after the restart");
    await waitFor(async () => !(await busy(bot.id)), "every turn to finish");

    await stopServer();
    expect(existsSync(held)).toBe(false);
    await startServer();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await replies(bot.threadId)).toBe(1);
  }, 120_000);
});
