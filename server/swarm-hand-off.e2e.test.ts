import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HAND_OFF_NOW_SWARM_AFTER_REPLY } from "./laterdog/turn-shape.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { leasePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

const CALLS = [
  { name: "Read", input: { file_path: "first.txt" }, ok: true, output: "one" },
  { name: "Read", input: { file_path: "second.txt" }, ok: true, output: "two" },
  { name: "Edit", input: { file_path: "first.txt", old_string: "one", new_string: "1" }, ok: true, output: "edited" },
  { name: "mcp__agents__start_swarm", input: {}, ok: true, output: "Started a swarm of 2 parts." },
  { name: "Write", input: { file_path: "after.txt" }, ok: true, output: "written" },
];

posixOnly("the forced hand-off of a dog that has swarm", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let stderr = "";

  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return res.json().catch(() => null);
  };
  const denials = () => {
    const file = join(home, "denials.ndjson");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { tool: string; answer: string }) : [];
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-swarm-hand-off-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: {
            FAKE_CLAUDE_HOOKS: "1",
            FAKE_CLAUDE_ASK_BEFORE_TOOLS: "1",
            FAKE_CLAUDE_PACE: JSON.stringify({ thinkMs: 300 }),
            FAKE_CLAUDE_DENIALS: join(home, "denials.ndjson"),
            FAKE_CLAUDE_TOOL_CALLS: JSON.stringify(CALLS),
          },
          config: { cli: FAKE_CLAUDE, fullAuto: true },
        },
      },
    }));
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(port), PATH: process.env.PATH ?? "" };
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.stdout!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("holds the third round with a refusal that names start_swarm, and lets the dog carry on once the swarm has started", async () => {
    expect((await api("PUT", "/api/swarm", { enabled: true })).enabled).toBe(true);
    const dog = (await api("POST", "/api/bots")).bot;
    await api("PATCH", `/api/bots/${dog.id}`, { modelSelection: { instanceId: "claude", model: "fake-model" } });
    await api("POST", `/api/bots/${dog.id}/messages`, { text: "check both pages" });

    await expect.poll(() => stderr.includes("tool=Edit why=hand-off"), { timeout: 40_000, interval: 250 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === dog.id).busy, { timeout: 40_000, interval: 250 }).toBeFalsy();

    const held = denials().filter((entry) => entry.answer.includes("third round of tool calls"));
    expect([...new Set(held.map((entry) => entry.tool))]).toEqual(["Edit"]);
    expect(JSON.parse(held[0]!.answer).hookSpecificOutput.permissionDecisionReason).toBe(HAND_OFF_NOW_SWARM_AFTER_REPLY);
  }, 90_000);
});
