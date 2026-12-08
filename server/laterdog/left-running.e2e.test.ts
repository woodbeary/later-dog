import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { leasePortBlock } from "../testing/ports.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FAKE_CLAUDE = join(ROOT, "server/testing/fake-claude-cli.ts");
const INCLUDED = `box_laterdog_${randomUUID()}`;
const READS_PROCESSES = existsSync("/proc/self/environ");
const MARK = /LATERDOG_EXEC_MARK=([0-9a-f]+)/;
const sleep = (ms: number) => new Promise((settle) => setTimeout(settle, ms));

describe("a dog's exec command that leaves a server running", () => {
  let home = "";
  let data = "";
  let base = "";
  let dumpFile = "";
  let finishFile = "";
  let output = "";
  let server: ChildProcess | null = null;
  let relay: Server;
  const boxes: Array<{ id: string; state: string; name?: string }> = [];
  const commands: string[] = [];
  const leftover: number[] = [];

  async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, ms = 20_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() >= end) return value;
      await sleep(100);
    }
  }
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const parsed = await response.json().catch(() => null) as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(parsed)}`).toBeLessThan(400);
    return parsed;
  };

  const runOnStandIn = (command: string, computerHome: string) => new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((settle) => {
    const child = spawn("bash", ["-c", command], { env: { HOME: computerHome, PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => settle({ exitCode: code, stdout, stderr }));
  });
  const withoutProcessTable = (command: string, ran: { exitCode: number | null; stdout: string; stderr: string }) => {
    const mark = MARK.exec(command)?.[1];
    if (!mark || !command.includes("python3 arena.py up")) return ran;
    return { ...ran, stderr: `${ran.stderr}\n@@laterdog-left-running ${mark}@@\n4242\tpython3 arena.py serve --port 8000\n4250\tcloudflared tunnel --url http://localhost:8000\n@@laterdog-left-running-end ${mark}@@\n` };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "laterdog-left-running-"));
    data = join(home, "data");
    const computerHome = join(home, "computer");
    const arena = join(computerHome, "designarena");
    for (const dir of [data, arena]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(arena, "arena.py"), READS_PROCESSES ? [
      "import os, sys",
      "if sys.argv[1:] == ['up'] and os.fork() == 0:",
      "    os.setsid()",
      "    if os.fork() == 0:",
      "        quiet = os.open(os.devnull, os.O_RDWR)",
      "        for stream in (0, 1, 2): os.dup2(quiet, stream)",
      "        os.execvp('sleep', ['sleep', '311'])",
      "    os._exit(0)",
      "import time; time.sleep(0.5)",
      "print('The new quiz is up')",
    ].join("\n") : "print('The new quiz is up')\n");
    dumpFile = join(home, "dump.json");
    finishFile = join(home, "finish");

    relay = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://relay.test");
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", async () => {
        const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
        const path = url.pathname.replace(/^\/relay\/api\/box\/v1/, "");
        if (req.headers.authorization !== `Bearer ${INCLUDED}`) return send(401, { ok: false, code: "unauthorized" });
        if (path === "/boxes" && req.method === "GET") return send(200, { ok: true, boxes, pageInfo: { nextCursor: null } });
        if (path === "/boxes" && req.method === "POST") {
          const asked = raw ? JSON.parse(raw) as { name?: string } : {};
          const row = { id: `bx_${"23456789abcdefgh"[boxes.length]}3456789`, state: "ready", ...(asked.name ? { name: asked.name } : {}) };
          boxes.push(row);
          return send(201, { ok: true, box: row });
        }
        const [, id = "", verb = ""] = /^\/boxes\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
        const row = boxes.find((candidate) => candidate.id === id);
        if (!row) return send(404, { ok: false, code: "not_found" });
        if (!verb && req.method === "PATCH") {
          row.name = (raw ? JSON.parse(raw) as { name?: string } : {}).name;
          return send(200, { ok: true, box: row });
        }
        if (!verb && req.method === "GET") return send(200, { ok: true, box: row });
        if (verb === "resume" && req.method === "POST") return send(200, { ok: true, box: row });
        if (verb === "desktop" && req.method === "POST") return send(200, { desktopUrl: `https://desktop.invalid/${row.id}` });
        if (verb === "commands" && req.method === "POST") {
          const command = String((raw ? JSON.parse(raw) : {}).command ?? "");
          if (!MARK.test(command)) return send(200, { exitCode: 0, stdout: "", stderr: "" });
          commands.push(command);
          const ran = await runOnStandIn(command, computerHome);
          return send(200, READS_PROCESSES ? ran : withoutProcessTable(command, ran));
        }
        send(404, { ok: false, code: "not_found" });
      });
    });
    await new Promise<void>((settle) => relay.listen(0, "127.0.0.1", settle));
    const relayBase = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;

    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP: dumpFile, FAKE_CLAUDE_SLOW_FINISH_GATE: finishFile } } },
    }));
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [join(ROOT, "server/index.ts")], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, LATERDOG_HOME: data, TEMP: home, TMP: home, TMPDIR: home,
        LATERDOG_SERVER_PORT: String(port), LATERDOG_WEBHOOK_PORT: String(port + 1),
        LATERDOG_BOX_API: `${relayBase}/own-key-must-not-be-used`,
        LATERDOG_CLOUD_BOAT_URL: `${relayBase}/relay/api/box/v1`,
        LATERDOG_CLOUD_BOAT_TOKEN: INCLUDED,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (chunk) => { output += chunk; });
    server.stderr?.on("data", (chunk) => { output += chunk; });
    const up = await until(async () => {
      if (server!.exitCode !== null) throw new Error(`the server exited:\n${output}`);
      try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
    }, Boolean, 30_000);
    if (!up) throw new Error(`the server did not answer:\n${output.slice(-3000)}`);
  }, 90_000);

  afterAll(async () => {
    for (const pid of leftover) try { process.kill(pid, "SIGKILL"); } catch {}
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    if (relay) await new Promise<void>((settle) => { relay.closeAllConnections(); relay.close(() => settle()); });
    await sleep(300);
    if (home) await removeTempDir(home);
  });

  it("gets a note naming what it left running, keeps its own output and exit code, and the home records why the link may die", async () => {
    const { bot } = await api("POST", "/api/bots", { name: "heloc" });
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, browser: false, computer: "cloud" });
    rmSync(dumpFile, { force: true });
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "put the new quiz up and send me the link" });
    const sent = await until<any>(() => {
      if (!existsSync(dumpFile)) return null;
      try { return JSON.parse(readFileSync(dumpFile, "utf8")); } catch { return null; }
    }, Boolean);
    expect(sent, output.slice(-3000)).toBeTruthy();
    const env = sent.mcpConfig.mcpServers.computer.env;
    const exec = async (command: string) => {
      const response = await fetch(new URL("/api/internal/computer/mcp", env.LATERDOG_HARNESS_URL), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.LATERDOG_MCP_TOKEN ?? readFileSync(env.LATERDOG_MCP_TOKEN_FILE, "utf8").trim()}` },
        body: JSON.stringify({ method: "tools/call", params: { name: "exec", arguments: { command } } }),
      });
      const body = await response.json() as any;
      expect(body.result, `${response.status} ${JSON.stringify(body)}\n${output.slice(-3000)}`).toBeDefined();
      return { isError: body.result.isError as boolean | undefined, shown: JSON.parse(body.result.content[0].text) };
    };

    const up = await exec("cd ~/designarena && python3 arena.py up");
    const pids = [...String(up.shown.left_running ?? "").matchAll(/\(pid (\d+)\)/g)].map((match) => Number(match[1]));
    if (READS_PROCESSES) leftover.push(...pids);
    expect(up.isError).toBe(false);
    expect(up.shown).toMatchObject({ ok: true, exitCode: 0, stdout: "The new quiz is up\n", stderr: "" });
    expect(up.shown.left_running).toMatch(READS_PROCESSES ? /^This command returned but left this running in the background: sleep 311 \(pid \d+\)\./ : /^This command returned but left these running in the background: python3 arena\.py serve --port 8000 \(pid 4242\); cloudflared tunnel/);
    expect(up.shown.left_running).toContain("it goes to sleep, and they stop, along with any link they serve");
    expect(up.shown.left_running).toContain("start it with run_on_computer instead, in the foreground");

    const quiet = await exec("echo checked; exit 4");
    expect(quiet.isError).toBe(true);
    expect(quiet.shown).toEqual({ ok: false, exitCode: 4, stdout: "checked\n", stderr: "" });
    expect(commands).toHaveLength(2);

    const recorded = await until(() => {
      const folder = join(data, "diagnostics");
      if (!existsSync(folder)) return [];
      return readdirSync(folder).flatMap((file) => readFileSync(join(folder, file), "utf8").trim().split("\n").filter(Boolean)).map((line) => JSON.parse(line)).filter((entry) => entry.kind === "computer.left-running");
    }, (entries) => entries.length > 0, 10_000);
    const thread = Object.values(sent.mcpConfig.mcpServers as Record<string, { env?: Record<string, string> }>).map((entry) => entry.env?.LATERDOG_THREAD_ID).find(Boolean);
    expect(thread).toEqual(expect.any(String));
    expect(recorded).toEqual([expect.objectContaining({
      source: "home", kind: "computer.left-running", botId: bot.id, threadId: thread,
      fields: expect.objectContaining({ via: "exec", count: READS_PROCESSES ? 1 : 2, names: READS_PROCESSES ? "sleep 311" : "python3 arena.py, cloudflared tunnel", command: "cd ~/designarena && python3 arena.py up" }),
    })]);
    writeFileSync(finishFile, "finish");
  }, 120_000);
});
