import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, VERIFICATION_COMPAT_INSTANCE, type VerificationServer } from "../scripts/control-laterdog.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";

type ChatMessage = { role: string; content?: unknown; tool_calls?: Array<{ function: { name: string; arguments: string } }> };
type ChatRequest = { messages: ChatMessage[]; tools?: Array<{ function: { name: string } }> };

const requests: ChatRequest[] = [];
let fixture: VerificationServer;
let api: ReturnType<typeof fixtureApi>;
let control: (args: string[]) => Promise<any>;

const text = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value ?? "");
const askIndex = (request: ChatRequest) => request.messages.findLastIndex((message) => message.role === "user");
const latestAsk = (request: ChatRequest) => text(request.messages[askIndex(request)]?.content);
const toolNamed = (request: ChatRequest, ending: string) => request.tools?.find((tool) => tool.function.name.endsWith(ending))?.function.name;
const toolResult = (request: ChatRequest) => request.messages.slice(askIndex(request) + 1).find((message) => message.role === "tool");
const answered = (request: ChatRequest) => toolResult(request) !== undefined;

function stream(res: ServerResponse, chunks: object[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
}

function reply(res: ServerResponse, words: string) {
  stream(res, [{ choices: [{ index: 0, delta: { content: words } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]);
}

function callTool(res: ServerResponse, name: string, args: object) {
  stream(res, [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ]);
}

const provider = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    if (req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    const request = JSON.parse(body) as ChatRequest;
    requests.push(request);
    const ask = latestAsk(request);
    if (ask.includes("ABANDONED_REQUEST")) {
      const save = toolNamed(request, "memory_update");
      if (save && !answered(request)) return callTool(res, save, { action: "append", text: "ABANDONED_FACT the person wants an auto-player" });
      return reply(res, "ABANDONED_REPLY");
    }
    if (ask.includes("REPLACEMENT_REQUEST")) {
      const search = toolNamed(request, "session_search");
      if (search && !answered(request)) return callTool(res, search, { query: "lantern" });
      return reply(res, "Replacement accepted");
    }
    reply(res, "Noted.");
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("fixture provider has no port");
  fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, ["openai-compat"]);
  api = fixtureApi(fixture.info.url);
  control = (args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]) as Promise<any>;
  await api("PUT", "/api/config", { openaiCompat: { url: `http://127.0.0.1:${address.port}/v1`, key: "fixture-key", model: "fixture-model" } });
}, 60_000);

afterAll(async () => {
  await fixture?.close();
  provider.closeAllConnections();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
});

it("an API model's dog forgets a rewound reply: its note, its daily log line and its search hits", async () => {
  const { bot } = await control(["new-bot", "--name", "Rewind fixture"]);
  await api("PATCH", `/api/bots/${bot.id}`, { mcpServers: ["laterdog"] });
  await control(["set-model", "--bot", bot.id, "--instance", VERIFICATION_COMPAT_INSTANCE, "--model", "fixture-model"]);
  const threadId = ((await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; threadId: string }>).find((entry) => entry.id === bot.id)!.threadId;
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as Array<{ id: string; role: string; kind: string; text?: string; card?: { requestId?: string; requestType?: string; tool?: string } }>;
  const allowed = new Set<string>();
  const allowedTools: string[] = [];
  const replied = async (words: string) => {
    for (const message of await messages()) {
      const card = message.card;
      if (message.kind !== "options" || card?.requestType !== "permission" || !card.requestId || allowed.has(card.requestId)) continue;
      allowed.add(card.requestId);
      allowedTools.push(card.tool ?? "");
      await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.requestId, behavior: "allow" });
    }
    return (await messages()).some((message) => message.kind === "text" && message.role === "bot" && message.text === words);
  };
  const said = async () => (await messages()).filter((message) => message.kind === "text").map((message) => `${message.role}: ${message.text}`);
  const send = (words: string) => api("POST", `/api/bots/${bot.id}/messages`, { text: words, sendId: randomUUID() });
  const workspace = join(fixture.info.dataDir, "workspaces", bot.id);
  const notes = () => existsSync(join(workspace, "MEMORY.md")) ? readFileSync(join(workspace, "MEMORY.md"), "utf8") : "";
  const logDir = join(workspace, "memory", "log");
  const logs = () => existsSync(logDir) ? readdirSync(logDir).map((name) => readFileSync(join(logDir, name), "utf8")).join("") : "";

  await send("KEEP_CONTEXT warm up");
  await expect.poll(said, { timeout: 30_000 }).toContain("bot: Noted.");
  await send("ABANDONED_REQUEST remember the lantern code");
  await expect.poll(() => replied("ABANDONED_REPLY"), { timeout: 30_000 }).toBe(true);
  expect(allowedTools).toEqual(["agents_memory_update"]);
  const firstAsk = requests.find((request) => latestAsk(request).includes("ABANDONED_REQUEST"))!;
  expect(toolNamed(firstAsk, "memory_update"), `tools offered: ${firstAsk.tools?.map((tool) => tool.function.name).join(", ")}`).toBeTruthy();
  expect(toolNamed(firstAsk, "session_search")).toBeTruthy();
  await expect.poll(notes, { timeout: 10_000 }).toContain("ABANDONED_FACT");
  await expect.poll(logs, { timeout: 10_000 }).toContain("ABANDONED_REPLY");
  const dropped = (await messages()).findLast((message) => message.role === "user" && message.text?.includes("ABANDONED_REQUEST"))!;

  const before = requests.length;
  await control(["edit", "--bot", bot.id, "--message", dropped.id, "--task", threadId, "--text", "REPLACEMENT_REQUEST"]);
  await expect.poll(() => replied("Replacement accepted"), { timeout: 30_000 }).toBe(true);
  const replacementTurn = requests.slice(before).filter((request) => latestAsk(request).includes("REPLACEMENT_REQUEST") && request.tools?.length);
  expect(replacementTurn.length).toBeGreaterThanOrEqual(2);
  for (const request of replacementTurn) expect(JSON.stringify(request.messages)).not.toContain("ABANDONED_");
  const searched = replacementTurn.find(answered)!;
  expect(JSON.parse(text(toolResult(searched)?.content)).result).toMatch(/^Nothing of yours matches "lantern"/);
  expect(notes()).not.toContain("ABANDONED_FACT");
  await expect.poll(logs, { timeout: 10_000 }).toContain("Replacement accepted");
  expect(logs()).not.toContain("ABANDONED_REPLY");
  expect(logs()).toContain("Noted.");
}, 120_000);
