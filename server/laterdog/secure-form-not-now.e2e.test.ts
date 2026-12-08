import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SecureFormCardData } from "../../shared/secure-form.ts";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";

const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==", "base64");
const SIGN_IN = [{ id: "email", label: "Email", type: "email" }, { id: "password", label: "Password", type: "password" }];

function mcpClient(server: { command: string; args: string[]; env: Record<string, string> }) {
  const child = spawn(server.command, server.args, { env: { ...server.env, PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let nextId = 1;
  const waiting = new Map<number, (message: { result?: { content?: Array<{ text?: string }> } }) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const request = (method: string, params: unknown = {}) => new Promise<{ result?: { content?: Array<{ text?: string }> } }>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 15_000);
    waiting.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const close = () => { if (child.exitCode === null) child.kill(); };
  return { request, close };
}

it("closes a Secure Form on Not now or when the person answers in chat, and wakes the dog only for Not now", async () => {
  const rows: Array<{ id: string; name: string; state: string }> = [];
  const boat = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    let raw = "";
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader("content-type", "application/json");
    if (path === "/v1/models") return res.end(JSON.stringify({ data: [] }));
    if (path.endsWith("/prompt")) {
      res.statusCode = 409;
      return res.end(JSON.stringify({ ok: false, code: "provider_not_configured", message: "Prompting is locked." }));
    }
    if (path === "/boxes" && req.method === "POST") {
      const row = { id: `bx_${String(rows.length + 2).repeat(8)}`, name: body.name, state: "idle" };
      rows.push(row);
      return res.end(JSON.stringify({ box: row }));
    }
    if (path === "/boxes") return res.end(JSON.stringify({ boxes: rows }));
    if (path.endsWith("/commands")) return res.end(JSON.stringify({ exitCode: 0, stdout: "", stderr: "" }));
    if (path.endsWith("/artifacts")) {
      res.setHeader("content-type", "image/jpeg");
      return res.end(JPEG);
    }
    if (path.endsWith("/desktop")) return res.end(JSON.stringify({ desktopUrl: "https://desktop.fixture.invalid" }));
    const row = rows.find((entry) => path === `/boxes/${entry.id}`);
    if (row) return res.end(JSON.stringify({ box: row }));
    res.end("{}");
  });
  await new Promise<void>((ready) => boat.listen(0, "127.0.0.1", ready));
  const address = boat.address();
  if (!address || typeof address === "string") throw new Error("the cloud computer stand-in did not start");
  const stamp = `${process.pid}-${Date.now()}`;
  const gate = join(tmpdir(), `laterdog-not-now-gate-${stamp}`);
  const promptsLog = join(tmpdir(), `laterdog-not-now-prompts-${stamp}.jsonl`);
  const fixture = await launchVerificationServer(
    { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1", FAKE_CLAUDE_PROMPTS: promptsLog },
    undefined, undefined, undefined, undefined, undefined, ["openai-compat"], `http://127.0.0.1:${address.port}`,
  ).catch(async (error) => {
    boat.closeAllConnections();
    await new Promise<void>((resolve) => boat.close(() => resolve()));
    throw error;
  });
  try {
    const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(fixture.info.url + path, {
        method,
        headers: { "content-type": "application/json", origin: fixture.info.url, ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const control = (args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]) as Promise<any>;
    const dumped = async () => {
      let parsed: any = null;
      await expect.poll(() => {
        if (!existsSync(fixture.fixtureDumpPath)) return false;
        try { parsed = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); return true; } catch { return false; }
      }, { timeout: 15_000 }).toBe(true);
      return parsed;
    };
    expect((await api("GET", "/api/health")).body.capabilities).toMatchObject({ notNow: 1 });
    const { bot } = await control(["new-bot", "--name", "Signer"]);
    const thread = bot.activeTaskId as string;
    const task = async () => (await api("GET", "/api/bots?messages=0")).body.bots
      .find((entry: { id: string }) => entry.id === bot.id).tasks.find((entry: { threadId: string }) => entry.threadId === thread);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
    const opened = await api("POST", "/api/auth/pairing", { label: "Phone fixture", scopes: ["client"] });
    const phone = (await api("POST", "/api/auth/pair", { code: opened.body.code })).body.token as string;

    const dogTurn = async <T>(start: () => Promise<unknown>, work: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<T>): Promise<T> => {
      rmSync(gate, { force: true });
      rmSync(fixture.fixtureDumpPath, { force: true });
      await start();
      const client = mcpClient((await dumped()).mcpConfig.mcpServers.computer);
      try {
        await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "secure-form-not-now", version: "1" } });
        return await work(async (name, args) => String((await client.request("tools/call", { name, arguments: args })).result?.content?.[0]?.text ?? ""));
      } finally {
        client.close();
        writeFileSync(gate, "finish");
        expect(["settled", "needs-user"]).toContain((await control(["wait", "--bot", bot.id, "--task", thread, "--timeout", "30"])).status);
        await expect.poll(async () => (await task()).busy, { timeout: 30_000 }).toBe(false);
      }
    };
    const ask = () => dogTurn(() => control(["send", "--bot", bot.id, "--task", thread, "--text", "Sign in to example.com on your computer."]), async (call) => {
      const answer = await call("request_secure_form", { title: "Sign in to Example", site: "accounts.example.com", fields: SIGN_IN });
      return /form_id "([\w-]+)"/.exec(answer)?.[1] ?? "";
    });
    const card = async (formId: string): Promise<SecureFormCardData | undefined> =>
      (await api("GET", `/api/threads/${thread}/messages?limit=50`)).body.messages.find((message: { id: string }) => message.id === formId)?.secureForm;
    const wakes = () => readFileSync(promptsLog, "utf8").split("\n").filter((line) => line.includes("later.dog secure form update")).length;

    const first = await ask();
    expect(first).not.toBe("");
    expect((await card(first))?.status).toBe("open");
    const notNow = await dogTurn(async () => {
      const closed = await api("POST", `/api/bots/${bot.id}/secure-forms/${first}/dismiss`, { threadId: thread });
      expect(closed).toMatchObject({ status: 200, body: { card: { status: "dismissed" } } });
    }, async () => JSON.stringify((await dumped()).prompt));
    expect(notNow).toContain("tapped Not now on");
    expect(notNow).toContain("Don't ask for it again unless they bring it up.");
    expect((await card(first))?.status).toBe("dismissed");
    expect(wakes()).toBe(1);
    expect(await api("POST", `/api/bots/${bot.id}/secure-forms/${first}/submit`, { threadId: thread, values: { email: "kit@example.com", password: "fixture" } }))
      .toEqual({ status: 409, body: { error: "This form was closed. Ask your dog for a new one." } });
    expect(await api("POST", `/api/bots/${bot.id}/needs-you/${first}/dismiss`, { threadId: thread })).toEqual({ status: 200, body: { dismissed: true } });
    expect(wakes()).toBe(1);

    const second = await ask();
    expect((await card(second))?.status).toBe("open");
    const reply = await dogTurn(async () => {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "I'll do it later", threadId: thread }, { authorization: `Bearer ${phone}` })).status).toBe(202);
    }, async () => JSON.stringify((await dumped()).prompt));
    expect(reply).toContain("I'll do it later");
    expect((await card(second))?.status).toBe("replied");
    expect(wakes()).toBe(1);
  } finally {
    writeFileSync(gate, "finish");
    await fixture.close();
    boat.closeAllConnections();
    await new Promise<void>((resolve) => boat.close(() => resolve()));
    rmSync(gate, { force: true });
    rmSync(promptsLog, { force: true });
  }
}, 120_000);
