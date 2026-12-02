import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;
const CAPABILITY_KEY = "vault-card-fixture-capability";
const VAULT_KEY = Buffer.alloc(32, 7).toString("base64");

describe.skipIf(process.platform === "win32")("a dog asking the person for a key it does not have", () => {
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
  const vault = async (dog: { token: string }, body: unknown) => {
    const res = await fetch(`${BASE}/api/internal/vault-secret`, {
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
    home = mkdtempSync(join(tmpdir(), "laterdog-vault-card-"));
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

  it("shows a sealed card, saves what the person types into the vault under the dog's name for it, and wakes the dog without the value", async () => {
    const dog = await working("Ledger");
    const asked = await vault(dog, { action: "ask", name: "STRIPE_SECRET_KEY", label: "Stripe secret key", reason: "Ledger needs it to list last week's charges." });
    expect(asked.status).toBe(200);
    expect(asked.body.text).toMatch(/saves as STRIPE_SECRET_KEY\. End your turn now/);

    const card = (await messages(dog.threadId)).find((m) => m.kind === "secret");
    expect(card.secret).toMatchObject({ target: "vaultItem", vaultName: "STRIPE_SECRET_KEY", label: "Stripe secret key", helpUrl: "" });
    expect(card.secret.description).toMatch(/It is saved in your vault as STRIPE_SECRET_KEY; Ledger can use it but never read it back\./);
    expect(card.text).toBe("Securely provide the Stripe secret key from later.dog on your phone or computer. It goes to your vault and is never added to chat.");

    const empty = await api("POST", `/api/bots/${dog.id}/secret-cards/${card.id}/vault`, { threadId: dog.threadId, value: "  " });
    expect(empty.status).toBe(400);

    const saved = await api("POST", `/api/bots/${dog.id}/secret-cards/${card.id}/vault`, { threadId: dog.threadId, value: "sk_live_fixture_value" });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ provided: true, resumed: true });
    await waitFor(() => busy(dog.id), "the dog to be woken by the saved card");

    const view = JSON.stringify((await api("GET", "/api/vault")).body);
    expect(view).toContain("STRIPE_SECRET_KEY");
    expect(view).toContain("Made by Ledger");
    expect(view).not.toContain("sk_live_fixture_value");
    const chat = JSON.stringify(await messages(dog.threadId));
    expect(chat).not.toContain("sk_live_fixture_value");
    await settle(dog.id);
  }, 90_000);

  it("replaces an open card for the same item and refuses a save on the old one", async () => {
    const dog = await working("Keeper");
    expect((await vault(dog, { action: "ask", name: "VERCEL_TOKEN", label: "Vercel token" })).status).toBe(200);
    const first = (await messages(dog.threadId)).find((m) => m.kind === "secret");
    expect((await vault(dog, { action: "ask", name: "VERCEL_TOKEN", label: "Vercel token" })).status).toBe(200);
    const cards = (await messages(dog.threadId)).filter((m) => m.kind === "secret");
    expect(cards).toHaveLength(2);
    expect(cards.find((m) => m.id === first.id).secret.superseded).toBe(true);
    const stale = await api("POST", `/api/bots/${dog.id}/secret-cards/${first.id}/vault`, { threadId: dog.threadId, value: "old" });
    expect(stale.status).toBe(409);
  }, 60_000);

  it("does not take a vault card's value through the key-only save", async () => {
    const dog = await working("Clerk");
    expect((await vault(dog, { action: "ask", name: "LINEAR_API_KEY", label: "Linear API key" })).status).toBe(200);
    const card = (await messages(dog.threadId)).find((m) => m.kind === "secret");
    const early = await api("POST", `/api/bots/${dog.id}/secret-cards/${card.id}/provided`, { threadId: dog.threadId });
    expect(early.status).toBe(409);
    expect(early.body.error).toBe("Linear API key was not saved yet");
  }, 60_000);
});
