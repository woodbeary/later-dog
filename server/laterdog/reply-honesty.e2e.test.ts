import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { STUCK_NUDGE, STUCK_QUESTION } from "./stuck-check.ts";

const CLAUDE = { instanceId: "claude", model: "claude-sonnet-5" };
const STUCK = "I couldn't load the library's page, so I'm stuck.";
const REPLIES = [
  STUCK,
  STUCK,
  STUCK,
  "The library opens nine to five, going by its listing.",
  "I couldn't load the second page, so I'm stuck.",
  "This reply must never be asked for.",
];
const LINE = "notice: Answered without notes (did not load), mail (sign-in needed).";

it.skipIf(process.platform === "win32")("says what a reply was made without and checks a stuck dog once, only with the switches on and a decision service", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-honesty-"));
  const promptsPath = join(scratch, "prompts.jsonl");
  const asked: Array<{ path: string; auth: string; body: any }> = [];
  const service = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const decide = req.method === "POST" && req.url === "/mcp";
      if (decide) asked.push({ path: req.url!, auth: String(req.headers.authorization), body: JSON.parse(raw) });
      res.writeHead(decide ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(decide
        ? { jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: { answers: { can_proceed: { type: "noul", noul: 0.96 } } } } }
        : { error: { code: "not_found", message: "No such endpoint." } }));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const fixture = await launchVerificationServer({
    FAKE_CLAUDE_MODE: "happy",
    FAKE_CLAUDE_REPLIES: JSON.stringify(REPLIES),
    FAKE_CLAUDE_REPLY_STATE: join(scratch, "reply-state"),
    FAKE_CLAUDE_PROMPTS: promptsPath,
    FAKE_CLAUDE_MCP_SERVERS: JSON.stringify([{ name: "notes", status: "failed" }, { name: "mail", status: "needs-auth" }, { name: "agents", status: "connected" }]),
  });
  const { url, logPath, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const control = async (...args: string[]) => runControlLaterDog([...args, "--url", url]) as Promise<any>;
  const prompts = (): string[] => existsSync(promptsPath) ? readJsonLines(promptsPath).map((prompt) => JSON.stringify(prompt)) : [];
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  const replies = async (threadId: string) => (await messages(threadId))
    .filter((message) => message.role === "bot" && message.kind === "text").map((message) => message.text);
  const lines = async (threadId: string) => (await messages(threadId))
    .filter((message) => message.kind === "activity" && message.tool?.name.startsWith("notice: Answered without")).map((message) => message.tool.name);
  const busy = async (botId: string) => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === botId)?.busy === true;
  const journal = (): any[] => {
    const dir = join(dataDir, "diagnostics");
    return existsSync(dir) ? readdirSync(dir).flatMap((file) => readJsonLines(join(dir, file)) as any[]).filter((entry) => entry.kind === "stuck.check") : [];
  };
  const dog = async (name: string) => {
    const { bot } = await control("new-bot", "--name", name);
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.activeTaskId}`, { modelSelection: CLAUDE, updateBotDefault: true });
    return { id: bot.id as string, thread: bot.activeTaskId as string };
  };
  const send = async (target: { id: string; thread: string }, text: string, expected: string) => {
    await control("send", "--bot", target.id, "--task", target.thread, "--text", text);
    await expect.poll(() => replies(target.thread), { timeout: 30_000, interval: 250 }).toContain(expected);
    await expect.poll(() => busy(target.id), { timeout: 20_000 }).toBe(false);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1_500));
  const evidence: Record<string, unknown> = { url };
  try {
    await api("PATCH", "/api/config", { features: { autoReview: false, answeredWithout: true, stuckCheck: true } });
    const alone = await dog("Alone");
    await send(alone, "When is the library open?", STUCK);
    await expect.poll(() => journal().map((entry) => entry.fields.outcome), { timeout: 10_000 }).toEqual(["no-service"]);
    await settle();
    expect(prompts()).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(await lines(alone.thread)).toEqual([LINE]);

    writeFileSync(join(dataDir, "computers.json"), JSON.stringify({ api: `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1` }));
    writeFileSync(join(dataDir, "computers-key"), "ldc_fixture_key_value\n", { mode: 0o600 });

    await api("PATCH", "/api/config", { features: { answeredWithout: false, stuckCheck: false } });
    const off = await dog("Off");
    await send(off, "When is the library open?", STUCK);
    await settle();
    expect(prompts()).toHaveLength(2);
    expect(asked).toEqual([]);
    expect(await lines(off.thread)).toEqual([]);
    expect(journal()).toHaveLength(1);

    await api("PATCH", "/api/config", { features: { answeredWithout: true, stuckCheck: true } });
    const on = await dog("Scout");
    await send(on, "When is the library open?", REPLIES[3]!);
    expect(prompts()).toHaveLength(4);
    expect(prompts()[3]).toContain(JSON.stringify(STUCK_NUDGE).slice(1, -1));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.auth).toBe("Bearer ldc_fixture_key_value");
    expect(asked[0]!.body.params.arguments.questions).toEqual({ can_proceed: STUCK_QUESTION });
    expect(asked[0]!.body.params.arguments.state.last_reply).toBe(STUCK);

    await send(on, "And the second branch?", REPLIES[4]!);
    await settle();
    expect(prompts()).toHaveLength(5);
    expect(asked).toHaveLength(1);
    expect(await lines(on.thread)).toEqual([LINE]);
    const after = await messages(on.thread);
    expect(after.filter((message) => message.role === "user").map((message) => message.text)).toEqual(["When is the library open?", "And the second branch?"]);
    expect(after.findIndex((message) => message.tool?.name === LINE)).toBeGreaterThan(after.findIndex((message) => message.text === STUCK));
    expect(journal().map((entry) => entry.fields.outcome)).toEqual(["no-service", "nudged"]);
    expect(JSON.stringify(journal())).not.toContain("library");
    evidence.messages = after;
    evidence.journal = journal();
  } finally {
    const evidencePath = `${logPath}.reply-honesty.json`;
    writeFileSync(evidencePath, JSON.stringify({ ...evidence, prompts: prompts(), asked: asked.map((call) => call.body) }, null, 2));
    await fixture.close();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
    console.info(JSON.stringify({ logPath, evidencePath }));
  }
}, 120_000);
