import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function slowStoppingToolServer(stopMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-late-steer-"));
  dirs.push(dir);
  const script = join(dir, "slow-stop-mcp.mjs");
  writeFileSync(script, `#!/usr/bin/env node
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    const linger = () => setTimeout(() => process.exit(0), ${stopMs});
    process.on("SIGTERM", linger);
    process.on("SIGINT", linger);
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\\n")) !== -1) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        const m = JSON.parse(line);
        if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}}}});
        else if (m.method === "tools/list") send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"look",description:"Fixture look",inputSchema:{type:"object",properties:{},additionalProperties:false}}]}});
        else if (m.method === "tools/call") send({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:"seen"}]}});
      }
    });
    process.stdin.on("end", () => {});
    setInterval(() => {}, 1 << 30);
  `);
  chmodSync(script, 0o755);
  return { command: script, args: [], env: {} };
}

const answer = (text: string) => new Response(
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  { status: 200, headers: { "content-type": "text/event-stream" } },
);

async function chatEngine(): Promise<{ instance: ProviderInstance; events: RuntimeEvent[]; requests: string[] }> {
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    requests.push(String(init?.body));
    return answer(`reply ${requests.length}`);
  }));
  const instance = await OpenAICompatDriver.create({
    instanceId: "compat", displayName: "Compat", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.com/v1", apiKeyEnv: "K", model: "m" }),
    environment: { K: "secret" },
  });
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event) => events.push(event));
  return { instance, events, requests };
}

describe("a message sent just after a chat engine's reply", () => {
  it("is refused for the next turn while the finished turn is still closing its tools, never parked unread", async () => {
    const { instance, events, requests } = await chatEngine();
    try {
      await instance.adapter.sendTurn({
        threadId: "t", text: "first", approvalMode: "full",
        integrations: { custom: { fx: slowStoppingToolServer(1_500) } },
      });
      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")) throw new Error("no reply yet");
      }, { timeout: 10_000 });
      expect(events.some((event) => event.type === "turn.completed")).toBe(false);

      const onRead = vi.fn();
      const outcome = await instance.adapter.steer!("t", "second", undefined, onRead);

      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still closing");
      }, { timeout: 10_000 });
      expect(events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(requests).toHaveLength(1);
      if (outcome === "steered") expect(onRead).toHaveBeenCalledTimes(1);
      expect(outcome).toBe("refused");
      expect(instance.adapter.hasSession?.("t")).toBe(false);
    } finally {
      await instance.dispose();
    }
  }, 20_000);

  it("still reads a message steered while the last answer streams, before the turn ends", async () => {
    const { instance, events, requests } = await chatEngine();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith("/chat/completions")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      requests.push(String(init?.body));
      if (requests.length === 1) await held;
      return answer(`reply ${requests.length}`);
    }));
    try {
      await instance.adapter.sendTurn({ threadId: "t", text: "first", approvalMode: "full" });
      await vi.waitFor(() => { if (requests.length < 1) throw new Error("not asked yet"); }, { timeout: 10_000 });
      const onRead = vi.fn();
      await expect(instance.adapter.steer!("t", "second", undefined, onRead)).resolves.toBe("steered");
      release();
      await vi.waitFor(() => {
        if (!events.some((event) => event.type === "turn.completed")) throw new Error("turn still running");
      }, { timeout: 10_000 });
      expect(requests).toHaveLength(2);
      expect(requests[1]).toContain("second");
      expect(onRead).toHaveBeenCalledTimes(1);
      expect(events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    } finally {
      await instance.dispose();
    }
  }, 20_000);
});
