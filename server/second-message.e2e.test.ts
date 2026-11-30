import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, VERIFICATION_COMPAT_INSTANCE, type VerificationServer } from "../scripts/control-laterdog.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";

const STOP_MS = 4_000;
const GAP_MS = 2_000;

function lingeringToolServer(dir: string): string {
  const script = join(dir, "lingering-mcp.mjs");
  writeFileSync(script, `
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    const linger = () => setTimeout(() => process.exit(0), ${STOP_MS});
    process.on("SIGTERM", linger);
    process.on("SIGINT", linger);
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\\n")) !== -1) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id === undefined) continue;
        if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"linger",version:"1"}}});
        else if (m.method === "tools/list") send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"look",description:"Fixture look",inputSchema:{type:"object",properties:{},additionalProperties:false}}]}});
        else send({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:"seen"}]}});
      }
    });
    process.stdin.on("end", () => {});
    setInterval(() => {}, 1 << 30);
  `);
  chmodSync(script, 0o755);
  return script;
}

type HeldMode = "fail" | "hold";
const dir = mkdtempSync(join(tmpdir(), "laterdog-second-message-"));
const asked: string[] = [];
const held: { mode: HeldMode; release?: () => void; pending: ServerResponse[] } = { mode: "fail", pending: [] };
let fixture: VerificationServer;
let api: ReturnType<typeof fixtureApi>;
let control: (args: string[]) => Promise<any>;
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
    const messages = (JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> }).messages;
    const last = JSON.stringify(messages.findLast((message) => message.role === "user")?.content ?? "");
    asked.push(last);
    const answer = (reply: string) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    };
    if (last.includes("plum")) return answer("answer to plum");
    if (last.includes("pear") && asked.filter((text) => text.includes("pear")).length === 1) {
      held.pending.push(res);
      held.release = () => {
        if (held.mode === "fail") res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "fixture refused this request" } }));
      };
      return;
    }
    answer(last.includes("apple") ? "answer to apple" : last.includes("pear") ? "answer to pear" : "answer");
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
  await api("POST", "/api/mcp/servers", { name: "linger", command: process.execPath, args: [lingeringToolServer(dir)] });
  await api("PATCH", "/api/mcp/servers/linger", { enabled: true });
}, 60_000);

afterAll(async () => {
  for (const res of held.pending) res.destroy();
  await fixture?.close();
  provider.closeAllConnections();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function freshDog(name: string) {
  const { bot } = await control(["new-bot", "--name", name]);
  await api("PATCH", `/api/bots/${bot.id}`, { mcpServers: ["laterdog", "linger"] });
  await control(["set-model", "--bot", bot.id, "--instance", VERIFICATION_COMPAT_INSTANCE, "--model", "fixture-model"]);
  const threadId = ((await api("GET", "/api/bots?messages=0")).bots as Array<{ id: string; threadId: string }>).find((entry) => entry.id === bot.id)!.threadId;
  const said = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as Array<{ role: string; kind: string; text?: string }>)
    .filter((message) => message.kind === "text" && !(message.role === "bot" && message.text?.startsWith("Hi, I'm")))
    .map((message) => `${message.role}: ${message.text}`);
  const send = (text: string) => api("POST", `/api/bots/${bot.id}/messages`, { text, sendId: randomUUID() });
  const until = async (what: () => Promise<boolean> | boolean, label: string, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await what())) {
      if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(await said())}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  return { bot, said, send, until };
}

const plumAsks = () => asked.filter((text) => text.includes("plum")).length;

it("a second message sent two seconds after a chat engine's first reply gets its own answer", async () => {
  const dog = await freshDog("Second message fixture");
  const before = plumAsks();
  await dog.send("first, apple");
  await dog.until(async () => (await dog.said()).includes("bot: answer to apple"), "no first reply");
  await new Promise((resolve) => setTimeout(resolve, GAP_MS));
  expect((await dog.send("second, plum")).ok).toBe(true);
  await dog.until(async () => (await dog.said()).includes("bot: answer to plum"), "second message never answered", 45_000);
  expect(await dog.said()).toEqual(["user: first, apple", "bot: answer to apple", "user: second, plum", "bot: answer to plum"]);
  expect(plumAsks() - before).toBe(1);
}, 120_000);

it("a message accepted mid-turn becomes the next turn when that turn fails before reading it", async () => {
  held.mode = "fail";
  asked.splice(0);
  const dog = await freshDog("Rescue fixture");
  await dog.send("first, pear");
  await dog.until(() => asked.some((text) => text.includes("pear")), "the turn never reached the provider");
  expect(await dog.send("second, plum")).toMatchObject({ ok: true, steered: true });
  held.release?.();
  await dog.until(async () => (await dog.said()).includes("bot: answer to plum"), "the accepted message was never answered", 45_000);
  const said = await dog.said();
  expect(said.filter((line) => line === "user: second, plum")).toHaveLength(1);
  expect(said.filter((line) => line === "bot: answer to plum")).toHaveLength(1);
  expect(said.at(-1)).toBe("bot: answer to plum");
  expect(plumAsks()).toBe(1);
}, 120_000);

it("a message steered into a turn the person then stops is withdrawn with it, not run later", async () => {
  held.mode = "hold";
  asked.splice(0);
  const dog = await freshDog("Withdraw fixture");
  await dog.send("first, pear");
  await dog.until(() => asked.some((text) => text.includes("pear")), "the turn never reached the provider");
  expect(await dog.send("second, plum")).toMatchObject({ ok: true, steered: true });
  await control(["interrupt", "--bot", dog.bot.id]);
  expect((await control(["wait", "--bot", dog.bot.id, "--timeout", "30"])).status).not.toBe("timed-out");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(plumAsks()).toBe(0);
  expect(await dog.said()).toEqual(["user: first, pear", "user: second, plum"]);
}, 120_000);
