import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";

import { launchVerificationServer } from "../../scripts/control-laterdog.ts";
import { createComputerSharing } from "../../electron/computer-sharing.mjs";
import { readJsonLines } from "../testing/json-lines.ts";

const ASKED = "things you started are still running";

it.skipIf(process.platform === "win32").each([
  { when: "as its turn ends", card: false },
  { when: "not while a take-over card waits on the person", card: true },
])("asks a dog once, $when, about a command it left running on a lent Mac", async ({ card }) => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-still-running-"));
  const promptsPath = join(scratch, "prompts.jsonl");
  const gate = join(scratch, "finish");
  const boat = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.method === "GET" && req.url?.split("?")[0] === "/boxes" ? { boxes: [] } : {}));
  });
  await new Promise<void>((resolve) => boat.listen(0, "127.0.0.1", resolve));
  const fixture = await launchVerificationServer(
    { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_PROMPTS: promptsPath },
    undefined, undefined, undefined, undefined, undefined, [], `http://127.0.0.1:${(boat.address() as { port: number }).port}`,
  );
  const { url, dataDir } = fixture.info;
  let connector: ReturnType<typeof createComputerSharing> | undefined;
  let proxy: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const asks = (): string[] => existsSync(promptsPath)
    ? readJsonLines(promptsPath).map((prompt) => JSON.stringify(prompt)).filter((prompt) => prompt.includes(ASKED))
    : [];
  try {
    await api("PATCH", "/api/config", { features: { sharedComputers: true, autoReview: false } });
    const env = { id: "hosted-fixture", name: "Hosted fixture", origin: url };
    const shared = join(dataDir, "shared-folder");
    mkdirSync(shared);
    const folder = { id: randomUUID(), name: "Shared fixture", path: realpathSync(shared), write: true };
    const grantFile = join(dataDir, "desktop-profile", "computer-sharing.json");
    const opened = await api("POST", "/api/auth/pairing", { label: "Desktop fixture", scopes: ["client"] });
    const pairing = await api("POST", "/api/auth/pair", { code: opened.code });
    const auth = { authorization: `Bearer ${pairing.token}` };
    connector = createComputerSharing({
      file: grantFile, environments: () => [env], cuaConnection: async () => null, enabled: async () => true,
      fetch: (target: string, init: RequestInit) => fetch(target, { ...init, headers: { ...init.headers, ...auth } }),
    });
    await connector.observe(env);
    await connector.save(env, { folders: [folder], terminal: true, computer: false }, await connector.identity(env));
    await expect.poll(() => connector!.state(env.id).connected, { timeout: 8000 }).toBe(true);
    const computerId = JSON.parse(readFileSync(grantFile, "utf8")).records[env.id].id;

    const { bot } = await api("POST", "/api/bots", { name: "Tidy" });
    if (card) await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" });
    const dump = join(dataDir, "fake-claude-dump.json");
    rmSync(dump, { force: true });
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Start the dev server on my Mac." }, auth);
    await vi.waitFor(() => expect(existsSync(dump)).toBe(true), { timeout: 15_000 });
    const agents = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents;
    proxy = spawn(agents.command, agents.args, { env: { PATH: process.env.PATH, HOME: dataDir, ...agents.env }, stdio: ["pipe", "pipe", "pipe"] });
    const replies = new Map<number, (value: any) => void>();
    createInterface({ input: proxy.stdout! }).on("line", (line) => { const message = JSON.parse(line); replies.get(message.id)?.(message.result); });
    let next = 0;
    const rpc = (method: string, params: unknown): Promise<any> => new Promise((resolve) => {
      const id = ++next;
      replies.set(id, resolve);
      proxy!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    await rpc("initialize", { protocolVersion: "2024-11-05" });
    const ran = await rpc("tools/call", { name: "shared_computer", arguments: { computer_id: computerId, folder_id: folder.id, action: "run_command", command: "sleep 60", wait_seconds: 0 } });
    const started = JSON.parse(ran.content[0].text);
    expect(started).toMatchObject({ running: true });
    expect(asks()).toEqual([]);

    const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    if (card) expect((await rpc("tools/call", { name: "request_takeover", arguments: { step: "Sign in to the shop", reason: "sign-in" } })).isError).not.toBe(true);
    writeFileSync(gate, "");
    if (card) {
      await expect.poll(busy, { timeout: 20_000 }).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(asks()).toEqual([]);
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Never mind the sign-in." }, auth);
    }
    await expect.poll(() => asks().length, { timeout: 30_000, interval: 250 }).toBe(1);
    expect(asks()[0]).toContain(started.command_id);
    await expect.poll(busy, { timeout: 20_000 }).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(asks()).toHaveLength(1);
  } finally {
    proxy?.kill();
    connector?.close();
    await fixture.close();
    boat.closeAllConnections();
    await new Promise<void>((resolve) => boat.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
