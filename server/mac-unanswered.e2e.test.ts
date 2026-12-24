import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cloudPairingSignature } from "./cloud-home.ts";
import { UNANSWERED_MAC_INPUT_TEXT, UNANSWERED_MAC_TYPED_TEXT } from "./laterdog/mac-exact.ts";
import { MAC_MESSAGES_WORDS } from "./laterdog/mac-messages.ts";
import { UNANSWERED_MAC_COMMAND_TEXT } from "./laterdog/mac-unanswered.ts";
import { SHARED_ACTIONS } from "./shared-computers.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { leasePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const HOST = "laterdog-t-0123456789ab.fly.dev";
const bootstrapSecret = randomBytes(32).toString("base64url");
const macSecret = randomBytes(32).toString("hex");
const macId = randomUUID();
let home = "";
let base = "";
let log = "";
let owner = "";
let environmentId = "";
let dump = "";
let child: ChildProcess | undefined;
let proxy: ChildProcess | undefined;
let dog: { id: string };
let sequence = 0;
const waiting = new Map<number, (value: any) => void>();

const forwarded = { host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", origin: `https://${HOST}` };

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...forwarded, ...(owner ? { authorization: `Bearer ${owner}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

async function mac(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
  const answered = await api("POST", `/api/shared-computers/${path}`, body, { "x-laterdog-computer-secret": macSecret, ...headers });
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  return answered.body;
}

let lendsScreen = false;
const connect = () => mac("connect", { id: macId, name: "Jo's MacBook Air", environmentId, folders: [], terminal: true, computer: lendsScreen },
  { "x-laterdog-computer-actions": SHARED_ACTIONS.join(","), "x-laterdog-computer-confirms": "1" });

async function take(action: string): Promise<string> {
  let job: { id: string; operation: { action: string } } | null = null;
  while (!job) ({ job } = await mac(`${macId}/poll`));
  expect(job.operation.action).toBe(action);
  expect(await mac(`${macId}/lease`, { jobId: job.id })).toEqual({ active: true });
  return job.id;
}

async function answer(action: string, report: Record<string, unknown>) {
  const jobId = await take(action);
  await mac(`${macId}/result`, { jobId, result: { content: [{ type: "text", text: JSON.stringify(report) }] } });
}

async function dropTheLine(action: string) {
  await take(action);
  await mac(`${macId}/disconnect`);
  await connect();
}

const rpc = (method: string, params?: unknown): Promise<any> => new Promise((resolve, reject) => {
  const id = ++sequence;
  const timeout = setTimeout(() => { waiting.delete(id); reject(new Error(`MCP ${method} ${JSON.stringify(params)} timed out`)); }, 40_000);
  waiting.set(id, (value) => { clearTimeout(timeout); resolve(value); });
  proxy!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
const tool = async (name: string, args: unknown) => (await rpc("tools/call", { name, arguments: args })).result;

async function openCards() {
  const listed = (await api("GET", "/api/bots?messages=80")).body.bots.find((candidate: any) => candidate.id === dog.id);
  return (listed.messages as any[]).filter((message) => message.card?.requestId && !message.card.answered && !message.card.dismissed);
}

async function allowTheCard() {
  await vi.waitFor(async () => expect(await openCards()).toHaveLength(1), { timeout: 15_000 });
  const [asked] = await openCards();
  expect((await api("POST", `/api/bots/${dog.id}/respond`, { requestId: asked.card.requestId, behavior: "allow" })).status).toBe(200);
}

async function startDog(name: string, approvalMode?: "ask") {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  dog = created.body.bot;
  if (approvalMode) {
    const listed = (await api("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === dog.id);
    const mode = await api("PATCH", `/api/bots/${dog.id}/tasks/${listed.threadId}`, { approvalMode });
    expect(mode.status, JSON.stringify(mode.body)).toBe(200);
  }
  rmSync(dump, { force: true });
  expect((await api("POST", `/api/bots/${dog.id}/messages`, { text: "Tell Sam I am running late." })).status).toBe(202);
  await vi.waitFor(() => expect(existsSync(dump), log).toBe(true), { timeout: 20_000 });
  const agents = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents;
  proxy?.kill();
  proxy = spawn(agents.command, agents.args, { env: { PATH: process.env.PATH, HOME: home, ...agents.env }, stdio: ["pipe", "pipe", "pipe"] });
  createInterface({ input: proxy.stdout! }).on("line", (line) => { const message = JSON.parse(line); waiting.get(message.id)?.(message); waiting.delete(message.id); });
  await rpc("initialize", { protocolVersion: "2024-11-05" });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "laterdog-mac-unanswered-home-"));
  const dataDir = join(home, ".laterdog");
  mkdirSync(dataDir, { recursive: true });
  dump = join(home, "fake-claude-dump.json");
  const cli = join(home, "fixture-claude.mjs");
  writeFileSync(cli, `#!/usr/bin/env node
if (process.argv[2] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, email: "person@example.test" }));
  process.exit(0);
}
process.env.FAKE_CLAUDE_MODE = "hang";
process.env.FAKE_CLAUDE_DUMP = ${JSON.stringify(dump)};
await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-claude-cli.ts")).href)});
`, { mode: 0o755 });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: {
    ...Object.fromEntries(["codex", "cursor", "openaiCompat", "qwen", "hermes", "pi"].map((id) => [id, { driver: "not-a-real-driver" }])),
    claude: { driver: "claudeAgent", displayName: "Claude", config: { cli } },
  } }));
  const port = await leasePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const offlinePrelude = `data:text/javascript,${encodeURIComponent('const real = globalThis.fetch; globalThis.fetch = async (url, init) => String(url).startsWith("http://127.0.0.1:") ? real(url, init) : new Response("offline fixture", { status: 503 });')}`;
  child = spawn(process.execPath, ["--import", offlinePrelude, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, LATERDOG_HOME: dataDir, LATERDOG_SERVER_PORT: String(port), LATERDOG_WEBHOOK_PORT: String(port + 1),
      LATERDOG_CLOUD_ROLE: "home", LATERDOG_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", LATERDOG_CLOUD_ADMIN_URL: "https://cloud.example.test",
      LATERDOG_CLOUD_BOOTSTRAP_SECRET: bootstrapSecret, LATERDOG_PUBLIC_URL: `https://${HOST}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { log += chunk; });
  child.stderr?.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 25_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the Cloud home exited:\n${log}`);
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error(`the Cloud home did not start:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const body = JSON.stringify({ label: "later.dog app (Cloud)", ttlSeconds: 300 });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const granted = await api("POST", "/api/cloud/pairing", JSON.parse(body), {
    "x-laterdog-cloud-timestamp": timestamp, "x-laterdog-cloud-nonce": nonce,
    "x-laterdog-cloud-signature": `v1=${cloudPairingSignature(bootstrapSecret, timestamp, nonce, body)}`,
  });
  expect(granted.status, JSON.stringify(granted.body)).toBe(200);
  owner = (await api("POST", "/api/auth/pair", { code: granted.body.code })).body.token;
  environmentId = (await api("GET", "/.well-known/laterdog/environment")).body.environmentId;
  await connect();
  await startDog("Mac sender");
}, 60_000);

afterAll(async () => {
  proxy?.kill();
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it("a Cloud home holds an identical command back once after the line to the Mac dropped", async () => {
  const run = () => tool("shared_computer", { action: "run_command", command: "date >> sent.log" });
  const lost = run();
  await dropTheLine("run_command");
  expect((await lost).isError).toBe(true);
  expect(await run()).toMatchObject({ isError: true, content: [{ type: "text", text: UNANSWERED_MAC_COMMAND_TEXT }] });
  for (let time = 0; time < 2; time++) {
    const through = run();
    await answer("run_command", { command_id: randomUUID(), running: true, output: "" });
    expect((await through).isError).toBeFalsy();
  }
}, 60_000);

it("a Cloud home holds an identical text back once after the Mac took it and the answer was lost", async () => {
  const send = () => tool("send_text", { to: "+15551234567", text: "Running late" });
  const command_id = randomUUID();
  const reachesTheScript = async () => {
    await allowTheCard();
    await answer("run_command", { command_id, running: true, output: "" });
    await answer("command_input", { command_id, running: true, sent: 1 });
  };
  const lost = send();
  await reachesTheScript();
  await dropTheLine("command_output");
  expect(await lost).toMatchObject({ isError: true, content: [{ type: "text", text: MAC_MESSAGES_WORDS.mayHaveSent("Messages") }] });
  expect(await send()).toMatchObject({ isError: true, content: [{ type: "text", text: MAC_MESSAGES_WORDS.held("Messages") }] });
  expect(await openCards()).toHaveLength(0);
  const through = send();
  await reachesTheScript();
  await answer("command_output", { command_id, running: false, exitCode: 0, output: "iMessage" });
  expect((await through).isError).toBeFalsy();
}, 60_000);

it("a Cloud home holds a command that always asks back once without asking the person again", async () => {
  await startDog("Careful pusher", "ask");
  const run = () => tool("shared_computer", { action: "run_command", command: "git push --no-verify" });
  const goesThrough = async (during: () => Promise<void>) => {
    const through = run();
    await allowTheCard();
    await during();
    return await through;
  };
  expect((await goesThrough(() => dropTheLine("run_command"))).isError).toBe(true);
  expect(await run()).toMatchObject({ isError: true, content: [{ type: "text", text: UNANSWERED_MAC_COMMAND_TEXT }] });
  expect(await openCards()).toHaveLength(0);
  expect((await goesThrough(() => answer("run_command", { command_id: randomUUID(), running: true, output: "" }))).isError).toBeFalsy();
}, 60_000);

async function turnOnExactApprovals() {
  const patched = await api("PATCH", "/api/config", { features: { exactApprovals: true } });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
}

it("with exact approvals on, an Allow covers the command it showed and no other", async () => {
  await turnOnExactApprovals();
  expect((await api("PUT", "/api/mac-access", { computers: { [macId]: "ask" } })).status).toBe(200);
  await startDog("Exact runner", "ask");
  const run = (command: string) => tool("shared_computer", { action: "run_command", command });
  const goesThrough = async (command: string) => {
    const through = run(command);
    await allowTheCard();
    await answer("run_command", { command_id: randomUUID(), running: true, output: "" });
    expect((await through).isError).toBeFalsy();
  };
  await goesThrough("ls ~/Downloads");
  const again = run("ls ~/Downloads");
  await answer("run_command", { command_id: randomUUID(), running: true, output: "" });
  expect((await again).isError).toBeFalsy();
  await goesThrough("ls ~/Desktop");
}, 60_000);

it("with exact approvals on, input to a command and a click are each held back once after a lost answer", async () => {
  lendsScreen = true;
  await connect();
  expect((await api("PUT", "/api/mac-access", { computers: { [macId]: "always" } })).status).toBe(200);
  await startDog("Exact clicker");
  const command_id = randomUUID();
  for (const [args, action, refusal] of [
    [{ action: "command_input", command_id, input: "yes\n" }, "command_input", UNANSWERED_MAC_TYPED_TEXT],
    [{ action: "computer_call", tool_name: "click", arguments: { x: 10, y: 20 } }, "computer_call", UNANSWERED_MAC_INPUT_TEXT],
  ] as const) {
    const send = () => tool("shared_computer", args);
    const lost = send();
    await dropTheLine(action);
    expect((await lost).isError).toBe(true);
    expect(await send()).toMatchObject({ isError: true, content: [{ type: "text", text: refusal }] });
    const through = send();
    await answer(action, { running: true, output: "" });
    expect((await through).isError).toBeFalsy();
  }
}, 60_000);
