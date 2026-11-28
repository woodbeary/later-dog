import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = 18800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;

describe.skipIf(process.platform === "win32")("two dogs that need the same key", () => {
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
    rmSync(dump, { force: true });
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string; name: string };
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Set up the image step." })).status).toBe(202);
    await waitFor(() => busy(bot.id), `${name} to start working`);
    const launch = await waitFor(async () => {
      if (!existsSync(dump)) return null;
      try {
        return JSON.parse(readFileSync(dump, "utf8")) as { mcpConfig: { mcpServers: { agents: { env: { LATERDOG_COMMS_TOKEN: string } } } } };
      } catch {
        return null;
      }
    }, `${name}'s launch files`);
    return { ...bot, token: launch.mcpConfig.mcpServers.agents.env.LATERDOG_COMMS_TOKEN };
  };
  const requestKey = (dog: { id: string; threadId: string; token: string }) => fetch(`${BASE}/api/internal/request-credential`, {
    method: "POST",
    headers: { authorization: `Bearer ${dog.token}`, "content-type": "application/json" },
    body: JSON.stringify({ fromBotId: dog.id, fromThreadId: dog.threadId, credentialId: "openaiImageApiKey", reason: "needed for the image step" }),
  });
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
    home = mkdtempSync(join(tmpdir(), "laterdog-shared-credential-"));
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

  it("shows the person one card, tells the second dog it is already asked for, and wakes both when the card is answered", async () => {
    const first = await working("Painter");
    const second = await working("Framer");

    const asked = await requestKey(first);
    expect(asked.status).toBe(201);
    const { messageId } = (await asked.json()) as { messageId: string };

    const again = await requestKey(second);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ sharedWith: "Painter", label: "OpenAI API key" });

    expect((await messages(first.threadId)).filter((m) => m.kind === "secret")).toHaveLength(1);
    const secondChat = await messages(second.threadId);
    expect(secondChat.filter((m) => m.kind === "secret")).toEqual([]);
    expect(secondChat.find((m) => m.kind === "activity" && m.tool?.name === "Waiting on the OpenAI API key card in Painter's chat")).toBeTruthy();

    await settle(first.id, second.id);
    expect(await busy(second.id)).toBe(false);

    const dismissed = await api("POST", `/api/bots/${first.id}/secret-cards/${messageId}/dismiss`, { threadId: first.threadId });
    expect(dismissed.status).toBe(200);
    await waitFor(() => busy(second.id), "the second dog to be woken by the answer on the shared card");
    await waitFor(() => busy(first.id), "the first dog to be woken too");
    await settle(first.id, second.id);
  }, 90_000);

  it("gives a dog its own card again once the shared one is answered", async () => {
    const third = await working("Mounter");
    const asked = await requestKey(third);
    expect(asked.status).toBe(201);
    expect((await messages(third.threadId)).filter((m) => m.kind === "secret")).toHaveLength(1);
    await settle(third.id);
  }, 60_000);
});
