import { createServer } from "node:http";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, VERIFICATION_COMPAT_INSTANCE } from "../scripts/control-laterdog.ts";
import { fixtureApi } from "../scripts/testing/preview-fixture.ts";

const STOP_MS = 4_000;
const GAP_MS = 2_000;

function lingeringToolServer(dir: string): string {
  const script = join(dir, "lingering-mcp.mjs");
  writeFileSync(script, `#!/usr/bin/env node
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

it("a second message sent two seconds after a chat engine's first reply gets its own answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-second-message-"));
  const asked: string[] = [];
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
      const reply = last.includes("plum") ? "answer to plum" : last.includes("apple") ? "answer to apple" : "answer";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("fixture provider has no port");
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, ["openai-compat"]);
  const api = fixtureApi(fixture.info.url);
  const control = (args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]) as Promise<any>;
  try {
    await api("PUT", "/api/config", { openaiCompat: { url: `http://127.0.0.1:${address.port}/v1`, key: "fixture-key", model: "fixture-model" } });
    await api("POST", "/api/mcp/servers", { name: "linger", command: lingeringToolServer(dir), args: [] });
    const { bot } = await control(["new-bot", "--name", "Second message fixture"]);
    await control(["set-model", "--bot", bot.id, "--instance", VERIFICATION_COMPAT_INSTANCE, "--model", "fixture-model"]);
    const texts = async () => ((await api("GET", `/api/bots/${bot.id}/messages?limit=50`)).messages as Array<{ role: string; kind: string; text?: string }>)
      .filter((message) => message.kind === "text").map((message) => `${message.role}: ${message.text}`);

    await api("POST", `/api/bots/${bot.id}/messages`, { text: "first, apple", sendId: "send-apple" });
    const replied = Date.now();
    for (;;) {
      if ((await texts()).includes("bot: answer to apple")) break;
      if (Date.now() - replied > 30_000) throw new Error(`no first reply: ${JSON.stringify(await texts())}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, GAP_MS));
    const second = await api("POST", `/api/bots/${bot.id}/messages`, { text: "second, plum", sendId: "send-plum" });
    expect(second.ok).toBe(true);

    const settled = await control(["wait", "--bot", bot.id, "--timeout", "60"]);
    expect(settled.status).toBe("settled");
    const deadline = Date.now() + 30_000;
    while (!(await texts()).includes("bot: answer to plum") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await texts()).toEqual(["user: first, apple", "bot: answer to apple", "user: second, plum", "bot: answer to plum"]);
    expect(asked.filter((text) => text.includes("plum"))).toHaveLength(1);
  } finally {
    await fixture.close();
    provider.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
