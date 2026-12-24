import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const CAPABILITY_KEY = "pack-table-fixture-capability";
const TABLE_TOOLS = ["table_create", "table_claim", "table_finish", "table_show"];

interface Launch { command: string; args: string[]; env: Record<string, string> }
interface Dog { id: string; threadId: string }

describe.skipIf(process.platform === "win32")("a task table on a running server", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let dump: string;
  let finishGate: string;

  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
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
  const rows = async (dog: Dog): Promise<any[]> => ((await api("GET", `/api/threads/${dog.threadId}/messages`)).body.messages as any[])
    .filter((message) => message.tool?.name?.startsWith("notice: Task table"));

  const create = async (name: string): Promise<Dog> => {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true });
    expect(created.status).toBe(201);
    return created.body.bot as Dog;
  };
  const table = async (dog: Dog, action: string, input: Record<string, unknown> = {}) => {
    const minted = await api("POST", "/api/testing/internal-capability", { botId: dog.id, threadId: dog.threadId, kind: "agents", skillAuthoring: false },
      { "x-laterdog-test-capability": CAPABILITY_KEY });
    expect(minted.status).toBe(201);
    return api("POST", "/api/internal/pack-table", { action, input }, { authorization: `Bearer ${minted.body.token}` });
  };

  const agentsOfTurn = async (dog: Dog): Promise<Launch> => {
    rmSync(dump, { force: true });
    const sent = await api("POST", `/api/bots/${dog.id}/messages`, { text: "look at the table", threadId: dog.threadId });
    expect(sent.status).toBeLessThan(300);
    const mounted = await waitFor(async () => {
      try { return JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents as Launch; } catch { return null; }
    }, "the engine to take the turn");
    return mounted.env.LATERDOG_GATE_UPSTREAM ? JSON.parse(mounted.env.LATERDOG_GATE_UPSTREAM) as Launch : mounted;
  };
  const settle = async (dog: Dog) => {
    writeFileSync(finishGate, "finish");
    await waitFor(async () => !(await busy(dog.id)), "the turn to settle");
    rmSync(finishGate, { force: true });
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
      const timer = setTimeout(() => reject(new Error(`${method} did not answer`)), 20_000);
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
        LATERDOG_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY,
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
    home = mkdtempSync(join(tmpdir(), "laterdog-pack-table-server-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    dump = join(home, "fake-claude-dump.json");
    finishGate = join(home, "finish-turn.gate");
    writeConfig({ taskTable: true });
    await startServer();
  }, 40_000);

  afterAll(async () => {
    if (finishGate) writeFileSync(finishGate, "finish");
    await stopServer();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("hands the tools to a turn, keeps the table across a restart, and takes them away when switched off", async () => {
    const lead = await create("Scout");
    const helper = await create("Marzipan");

    const launch = await agentsOfTurn(lead);
    expect(launch.env.LATERDOG_TASK_TABLE).toBe("1");
    const tools = await toolServer(launch);
    try {
      expect((await tools.names()).filter((name) => name.startsWith("table_"))).toEqual(TABLE_TOOLS);
      const made = await tools.call("table_create", { goal: "Ship the fixture", tasks: [{ title: "One" }, { title: "Two" }], helpers: ["Marzipan"] });
      expect(made.isError, made.content[0].text).toBeFalsy();
      expect(made.content[0].text).toContain("with 2 tasks (t1 to t2) and a final check.");
    } finally {
      tools.stop();
    }
    await settle(lead);

    const claim = await table(helper, "table_claim");
    expect(claim.status, claim.body.error).toBe(200);
    const claimId = /claim_id: ([\w-]+)/.exec(claim.body.text)![1]!;
    const [row] = await rows(lead);
    expect(row.tool).toEqual({ name: "notice: Task table, Ship the fixture: 0 of 2 done, 1 being worked on.", ok: true });
    expect(await rows(helper)).toEqual([]);

    await stopServer();
    await startServer();

    expect((await table(lead, "table_claim", { task_id: "t1" })).body.error).toBe("t1 is held by Marzipan; a task has one holder at a time. Claim another.");
    expect((await table(helper, "table_finish", { claim_id: claimId, result: "done", evidence: "seen" })).status).toBe(200);
    const after = await rows(lead);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: row.id, tool: { name: "notice: Task table, Ship the fixture: 1 of 2 done." } });

    await stopServer();
    writeConfig({});
    await startServer();

    expect(await table(helper, "table_claim")).toEqual({ status: 403, body: { error: "The task table is turned off in this workspace." } });
    const off = await agentsOfTurn(lead);
    expect(off.env.LATERDOG_TASK_TABLE).toBeUndefined();
    const without = await toolServer(off);
    try {
      expect((await without.names()).filter((name) => name.startsWith("table_"))).toEqual([]);
    } finally {
      without.stop();
    }
    await settle(lead);
  }, 120_000);
});
