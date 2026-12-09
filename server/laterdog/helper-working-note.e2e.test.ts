import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { leasePortBlock } from "../testing/ports.ts";
import { HELPER_WORKING_AFTER_REPLY, HELPER_WORKING_STOP } from "./turn-shape.ts";

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const RESTATED = "I've started setting up your phone line.";

type Answered = { tool: string; hook: string };

const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];

function answerFor(answers: readonly Answered[], tool: string): { continue?: boolean; stopReason?: string; hookSpecificOutput?: { additionalContext?: string } } | null {
  const hook = answers.find((answer) => answer.tool === tool)?.hook;
  return hook ? JSON.parse(hook) : null;
}

posixOnly("a dog that has told the person what it is doing and then starts a background helper", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let output = "";
  const at = (name: string) => join(home, name);

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const waitFor = async (predicate: () => boolean, what: string, ms = 40_000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. output: ${output.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-helper-note-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: {
            FAKE_CLAUDE_HOOKS: "1",
            FAKE_CLAUDE_ASK_BEFORE_TOOLS: "1",
            FAKE_CLAUDE_POST_TOOL_OUTPUT: at("post-tool.ndjson"),
            FAKE_CLAUDE_REPLIES: JSON.stringify([RESTATED]),
            FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([
              { name: "Read", input: { file_path: "README.md" }, ok: true, output: "hello" },
              { name: "Agent", input: { description: "Set up the phone line", prompt: "Set up a phone line the person can call, then report back.", run_in_background: true }, ok: true, output: "Async agent launched successfully." },
            ]),
          },
          config: { cli: FAKE_CLAUDE, fullAuto: true },
        },
      },
    }));
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(port), PATH: process.env.PATH ?? "" };
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", (c) => (output += c));
    child.stdout!.on("data", (c) => (output += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. output:\n${output}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("has its turn ended once the helper has the work, so it never restates what it said", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-helper-note-project-"));
    writeFileSync(join(project, "README.md"), "hello");
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "claude", model: "fake-model" } })).status).toBe(200);
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "set up a phone line I can call" })).status).toBe(202);
      await waitFor(() => lines(at("post-tool.ndjson")).length >= 2, "both tools' post-tool answers");
      const answers = lines(at("post-tool.ndjson")).map((line) => JSON.parse(line) as Answered);
      expect(answers.map((answer) => answer.tool)).toEqual(["Read", "Agent"]);
      expect(answerFor(answers, "Read")).toBeNull();
      expect(answerFor(answers, "Agent")).toEqual({ continue: false, stopReason: HELPER_WORKING_STOP, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: HELPER_WORKING_AFTER_REPLY } });
      expect(output).toMatch(/\[turn-shape\] ended chat=\S+ tool=Agent why=helper-working/);
      const said = async () => {
        const { bots } = (await api("GET", "/api/bots?messages=50")).body as { bots: Array<{ id: string; busy: boolean; messages: Array<{ role: string; kind: string; text?: string; turnSucceeded?: boolean }> }> };
        return bots.find((bot) => bot.id === created.id)!;
      };
      const deadline = Date.now() + 30_000;
      while ((await said()).busy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      const dog = await said();
      expect(dog.busy).toBe(false);
      const texts = dog.messages.filter((message) => message.role === "bot" && message.kind === "text" && message.turnSucceeded !== undefined).map((message) => message.text);
      expect(texts).toEqual(["On it."]);
      expect(texts).not.toContain(RESTATED);
      expect(output).not.toMatch(/promise nudge: \S+ ended on a promise/);
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);
});
