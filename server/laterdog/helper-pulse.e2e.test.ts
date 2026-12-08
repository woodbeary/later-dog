import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { BACKGROUND_HELPER_CHECK_IN, BACKGROUND_HELPER_LABEL, BACKGROUND_HELPER_OPENING } from "../testing/fake-claude-background-helper.ts";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const STALL_MS = 2_000;

const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
const promptText = (line: string): string => {
  const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("") : "";
};

posixOnly("a dog whose background helper goes quiet", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let output = "";
  const at = (name: string) => join(home, name);

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const waitFor = async (predicate: () => boolean | Promise<boolean>, what: string, ms = 40_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. output: ${output.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-helper-pulse-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "background-helper", FAKE_CLAUDE_PROMPTS: at("prompts.ndjson") },
          config: { cli: FAKE_CLAUDE, fullAuto: true },
        },
      },
    }));
    const env: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(port), PATH: process.env.PATH ?? "",
      LATERDOG_HELPER_PULSE_EVERY_MS: "250", LATERDOG_HELPER_PULSE_STALL_MS: String(STALL_MS),
      LATERDOG_HELPER_PULSE_SILENT_MS: "600000", LATERDOG_HELPER_PULSE_LONG_MS: "600000", LATERDOG_HELPER_PULSE_GAP_MS: "600000",
    };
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

  it("is checked in on exactly once after the helper makes no progress past the threshold, and answers in one line", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-helper-pulse-project-"));
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "claude", model: "fake-model" } })).status).toBe(200);
      const sentAt = Date.now();
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "pull every loan through LF IQ" })).status).toBe(202);
      const threadId = (created.activeTaskId ?? created.threadId) as string;
      const botTexts = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? [])
        .filter((message: { role: string; kind: string }) => message.role === "bot" && message.kind === "text")
        .map((message: { text: string }) => message.text);
      await waitFor(async () => (await botTexts()).includes(BACKGROUND_HELPER_OPENING), "the dog's opening line");
      await waitFor(() => /\[helper pulse\] \S+ checking in \(stalled: "Pull every LF IQ result"\)/.test(output), "the check-in");
      expect(Date.now() - sentAt).toBeGreaterThanOrEqual(STALL_MS);
      await waitFor(async () => (await botTexts()).includes(BACKGROUND_HELPER_CHECK_IN), "the dog's one-line check-in");
      await new Promise((r) => setTimeout(r, STALL_MS * 3));
      const prompts = lines(at("prompts.ndjson")).map(promptText);
      const checkIns = prompts.filter((text) => text.includes("later.dog note, not typed by the person") && text.includes("check_helpers"));
      expect(checkIns).toHaveLength(1);
      expect(checkIns[0]).toContain(`your helper "${BACKGROUND_HELPER_LABEL}" has done nothing for`);
      expect(prompts).toHaveLength(2);
      expect(output.match(/\[helper pulse\] \S+ checking in/g)).toHaveLength(1);
      expect((await botTexts()).filter((text: string) => text === BACKGROUND_HELPER_CHECK_IN)).toHaveLength(1);
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);
});
