import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;

interface Launch { command: string; args: string[]; env: Record<string, string> }

describe.skipIf(process.platform === "win32")("the code map on a running server", () => {
  let child: ChildProcess;
  let home: string;
  let repository: string;
  let stderr = "";
  let dump: string;
  let finishGate: string;

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 20_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const busy = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy === true;

  const turn = async (bot: { id: string; threadId: string }, during: (tools: Awaited<ReturnType<typeof toolServer>>, launch: Launch) => Promise<void>) => {
    rmSync(dump, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "look at the code", threadId: bot.threadId })).status).toBeLessThan(300);
    const mounted = await waitFor(async () => {
      try { return JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents as Launch; } catch { return null; }
    }, "the engine to take the turn");
    const launch = mounted.env.LATERDOG_GATE_UPSTREAM ? JSON.parse(mounted.env.LATERDOG_GATE_UPSTREAM) as Launch : mounted;
    const tools = await toolServer(launch);
    try {
      await during(tools, launch);
    } finally {
      tools.stop();
      writeFileSync(finishGate, "finish");
      await waitFor(async () => !(await busy(bot.id)), "the turn to settle");
      rmSync(finishGate, { force: true });
    }
  };

  const toolServer = async (launch: Launch) => {
    const mcp = spawn(launch.command, launch.args, { env: { PATH: process.env.PATH, HOME: home, ...launch.env }, stdio: ["pipe", "pipe", "pipe"] });
    const waiting = new Map<number, (result: any) => void>();
    let next = 0;
    createInterface({ input: mcp.stdout! }).on("line", (line) => {
      const message = JSON.parse(line) as { id: number; result: unknown };
      waiting.get(message.id)?.(message.result);
      waiting.delete(message.id);
    });
    const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => reject(new Error(`${method} did not answer`)), 40_000);
      waiting.set(id, (result) => { clearTimeout(timer); resolve(result); });
      mcp.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    return {
      names: async () => ((await request("tools/list", {})).tools as Array<{ name: string }>).map((tool) => tool.name),
      call: (name: string, args: unknown) => request("tools/call", { name, arguments: args }),
      stop: () => mcp.kill("SIGKILL"),
    };
  };

  const writeConfig = (features: Record<string, boolean>) => writeFileSync(
    join(home, ".laterdog", "config.json"),
    JSON.stringify({
      profile: { name: "Robin" },
      features: { autoReview: false, ...features },
      instances: {
        claude: {
          driver: "claudeAgent",
          displayName: "Fixture Claude",
          environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_FINISH_GATE: finishGate },
          config: { cli: FAKE_CLAUDE },
        },
      },
    }),
  );

  const startServer = async () => {
    stderr = "";
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        LATERDOG_SERVER_PORT: String(PORT),
        LATERDOG_WEBHOOK_PORT: String(PORT + 1),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 30_000;
    while (!(await fetch(`${BASE}/api/health`).then((res) => res.ok, () => false))) {
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const stopServer = async () => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => running.once("close", () => resolve()));
    running.kill("SIGTERM");
    const hard = setTimeout(() => running.kill("SIGKILL"), 5_000);
    await closed;
    clearTimeout(hard);
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-code-map-server-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    repository = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-code-map-server-repo-")));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repository });
    git("init", "-q");
    writeFileSync(join(repository, "bark.ts"), "export function bark() {\n  return \"woof\";\n}\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    dump = join(home, "fake-claude-dump.json");
    finishGate = join(home, "finish-turn.gate");
    writeConfig({ codeMap: true });
    await startServer();
  }, 40_000);

  afterAll(async () => {
    if (finishGate) writeFileSync(finishGate, "finish");
    await stopServer();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(repository, { recursive: true, force: true });
  });

  it("answers a turn from the repository in the dog's folder, and lists nothing when switched off", async () => {
    const created = await api("POST", "/api/bots", { name: "Scout", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: repository })).status).toBe(200);

    await turn(bot, async (tools, launch) => {
      expect(launch.env.LATERDOG_CODE_MAP).toBe("1");
      expect((await tools.names()).filter((name) => name.startsWith("cg_"))).toEqual(["cg_symbol", "cg_callers", "cg_impact"]);
      const answer = await tools.call("cg_symbol", { name: "bark" });
      expect(answer.isError, answer.content[0].text).toBeFalsy();
      expect(answer.content[0].text).toContain("bark.ts:1-3 function exported bark");
    });

    await stopServer();
    writeConfig({});
    await startServer();

    await turn(bot, async (tools, launch) => {
      expect(launch.env.LATERDOG_CODE_MAP).toBeUndefined();
      expect((await tools.names()).filter((name) => name.startsWith("cg_"))).toEqual([]);
    });
  }, 150_000);
});
