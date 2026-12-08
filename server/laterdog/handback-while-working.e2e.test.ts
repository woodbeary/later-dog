import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { z } from "zod";

import { launchVerificationServer } from "../../scripts/control-laterdog.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";

type Bot = { id: string; threadId: string; name: string };
type Message = Record<string, any>;

const dumpSchema = z.object({
  mcpConfig: z.object({ mcpServers: z.object({
    agents: z.object({ command: z.string(), args: z.array(z.string()), env: z.record(z.string(), z.string()) }),
  }) }),
});

const strings = (value: unknown): string[] =>
  typeof value === "string" ? [value]
    : Array.isArray(value) ? value.flatMap(strings)
      : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

it("shows the dog waiting on the person while their step is open, and hands the step back into a turn that is still running instead of holding it until the turn ends", async () => {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-handback-"));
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
  const proxies: ChildProcess[] = [];
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(expected);
    return result;
  };
  const dog = async (bot: Bot) => ((await api("GET", "/api/bots?messages=0")).bots as Array<Record<string, any>>).find((entry) => entry.id === bot.id)!;
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages`)).messages as Message[];
  const prompts = () => existsSync(promptsLog)
    ? readJsonLines(promptsLog).map((prompt) => strings(prompt).join("\n"))
    : [];

  try {
    const pepper: Bot = (await api("POST", "/api/bots", { name: "Pepper" }, 201)).bot;
    await api("PATCH", `/api/bots/${pepper.id}`, { computer: "cloud" });
    rmSync(fixture.fixtureDumpPath, { force: true });
    const receipt = await api("POST", `/api/bots/${pepper.id}/messages`, { text: "Order my usual groceries from Tesco" }, 202);
    const threadId = String(receipt.threadId);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 15_000 }).toBe(true);
    const mounted = dumpSchema.parse(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))).mcpConfig.mcpServers.agents;
    const proxy = spawn(mounted.command, mounted.args, {
      env: { ...mounted.env, HOME: fixture.info.dataDir, USERPROFILE: fixture.info.dataDir, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    proxies.push(proxy);
    const replies = new Map<number, (reply: { result?: any; error?: unknown }) => void>();
    createInterface({ input: proxy.stdout! }).on("line", (line) => {
      const reply = JSON.parse(line) as { id: number; result?: any; error?: unknown };
      replies.get(reply.id)?.(reply);
    });
    const asked = await new Promise<{ result?: any; error?: unknown }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("request_takeover did not answer")), 10_000);
      replies.set(1, (reply) => { clearTimeout(timer); resolve(reply); });
      proxy.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_takeover", arguments: { step: "Sign in to Tesco", reason: "sign-in" } } }) + "\n");
    });
    expect(asked.error).toBeUndefined();
    const card = (await messages(threadId)).find((message) => message.card?.takeoverRequest)!;
    expect(card.card.takeoverRequest.status).toBe("waiting");

    const waiting = await dog(pepper);
    expect(waiting.busy).toBe(true);
    expect(waiting.activity).toBe("waiting-on-you");
    expect(waiting.work).toEqual({ kind: "needs-you", what: "Sign in to Tesco" });

    expect(await api("POST", `/api/bots/${pepper.id}/takeover-cards/${card.id}/take`, { threadId })).toEqual({ status: "in-control" });
    expect((await dog(pepper)).work).toEqual({ kind: "needs-you", what: "Sign in to Tesco" });
    expect(await api("POST", `/api/bots/${pepper.id}/takeover-cards/${card.id}/done`, { threadId })).toEqual({ status: "done" });
    const working = await dog(pepper);
    expect(working.busy).toBe(true);
    expect(working.activity).not.toBe("waiting-on-you");
    expect(working.work.kind).toBe("running");

    writeFileSync(gate, "finish");
    await expect.poll(async () => (await messages(threadId)).some((message) =>
      message.role === "bot" && message.kind === "text"
        && String(message.text ?? "").includes("+ steered: later.dog computer update: the person handed the screen back after \"Sign in to Tesco\"")), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await dog(pepper)).busy, { timeout: 20_000 }).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(prompts().filter((prompt) => prompt.includes("handed the screen back"))).toEqual([]);
    expect((await dog(pepper)).busy).toBe(false);
    expect((await dog(pepper)).work.kind).toBe("idle");
  } finally {
    writeFileSync(gate, "finish");
    for (const proxy of proxies) await waitForExit(proxy, { signal: "SIGTERM" });
    await fixture.close();
    boat.closeAllConnections();
    await new Promise<void>((resolve) => boat.close(() => resolve()));
    await removeTempDir(temp);
  }
}, 120_000);
