import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { launchVerificationServer } from "../../scripts/control-laterdog.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";

type Bot = { id: string; threadId: string; name: string };

const dumpSchema = z.object({
  mcpConfig: z.object({ mcpServers: z.object({
    computer: z.object({ env: z.object({ LATERDOG_MCP_TOKEN_FILE: z.string() }) }),
  }) }),
});

const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value]
    : Array.isArray(value) ? value.flatMap(strings)
      : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

it("wakes a dog that was turned away from its screen once the person lets go, with when they used it, and leaves an idle dog alone", async () => {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-screen-note-"));
  const gate = join(temp, "finish");
  const promptsLog = join(temp, "prompts.jsonl");
  const boat = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.method === "GET" && path === "/boxes" ? { boxes: [] } : {}));
  });
  await new Promise<void>((resolve) => boat.listen(0, "127.0.0.1", resolve));
  const address = boat.address();
  if (!address || typeof address === "string") throw new Error("the cloud computer fixture did not bind");
  const fixture = await launchVerificationServer(
    { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_PROMPTS: promptsLog },
    undefined, undefined, undefined, undefined, undefined, [], `http://127.0.0.1:${address.port}`,
  ).catch(async (error) => {
    boat.closeAllConnections();
    await new Promise<void>((resolve) => boat.close(() => resolve()));
    throw error;
  });
  const api = async (method: string, path: string, body?: unknown, expected = 200, headers: Record<string, string> = {}) => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json", ...(headers.authorization ? {} : { origin: fixture.info.url }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(expected);
    return result;
  };
  const dog = async (bot: Bot) => ((await api("GET", "/api/bots?messages=0")).bots as Array<Record<string, any>>).find((entry) => entry.id === bot.id)!;
  const prompts = () => existsSync(promptsLog)
    ? readJsonLines(promptsLog).map((prompt) => strings(prompt).join("\n"))
    : [];
  const noted = () => prompts().filter((prompt) => prompt.includes("the person used your screen from"));

  try {
    const pepper: Bot = (await api("POST", "/api/bots", { name: "Pepper" }, 201)).bot;
    await api("PATCH", `/api/bots/${pepper.id}`, { computer: "cloud" });
    rmSync(fixture.fixtureDumpPath, { force: true });
    await api("POST", `/api/bots/${pepper.id}/messages`, { text: "Order my usual groceries from Tesco" }, 202);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 15_000 }).toBe(true);
    const mounted = dumpSchema.parse(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))).mcpConfig.mcpServers.computer;
    const asDog = { authorization: `Bearer ${readFileSync(mounted.env.LATERDOG_MCP_TOKEN_FILE, "utf8").trim()}` };

    const held = await api("POST", `/api/bots/${pepper.id}/computer/control`, { action: "take" });
    expect(held.held).toBe(true);
    expect(await api("GET", `/api/internal/computer-control?botId=${pepper.id}`, undefined, 200, asDog)).toMatchObject({ held: true });
    writeFileSync(gate, "finish");
    await expect.poll(async () => (await dog(pepper)).busy, { timeout: 20_000 }).toBe(false);
    expect(prompts()).toHaveLength(1);

    await api("POST", `/api/bots/${pepper.id}/computer/control`, { action: "release" });
    await expect.poll(() => noted().length, { timeout: 20_000 }).toBe(1);
    const [note] = noted();
    expect(note).toMatch(/the person used your screen from \d{4}-\d\d-\d\dT[\d:]+Z to \d{4}-\d\d-\d\dT[\d:]+Z \(about 1 minute\) and has let go of it/);
    await expect.poll(async () => (await dog(pepper)).busy, { timeout: 20_000 }).toBe(false);

    await api("POST", `/api/bots/${pepper.id}/computer/control`, { action: "release" });
    await api("POST", `/api/bots/${pepper.id}/computer/control`, { action: "take" });
    await api("POST", `/api/bots/${pepper.id}/computer/control`, { action: "release" });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(noted()).toHaveLength(1);
    expect(prompts()).toHaveLength(2);
    expect((await dog(pepper)).busy).toBe(false);
  } finally {
    writeFileSync(gate, "finish");
    await fixture.close();
    boat.closeAllConnections();
    await new Promise<void>((resolve) => boat.close(() => resolve()));
    await removeTempDir(temp);
  }
}, 120_000);
