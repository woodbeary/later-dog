import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { NativeActor, NativeRunList } from "../../shared/native-runs.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const HELPER = "Survey the notes";

posixOnly("a background helper that writes progress notes", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let output = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const waitFor = async <T>(read: () => Promise<T | undefined>, what: string, ms = 40_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. output: ${output.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-helper-progress-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "puppies", FAKE_CLAUDE_PUPPIES_NOTES: "1", FAKE_CLAUDE_PUPPIES_MS: "60000", FAKE_CLAUDE_PUPPIES_TICK_MS: "700" },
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

  it("carries the helper's latest note and when it came on the wire, and nothing of it in the chat", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-helper-progress-project-"));
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "claude", model: "fake-model" } })).status).toBe(200);
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "Survey the notes with two helpers." })).status).toBe(202);
      const threadId: string = created.threadId;
      const helper = async (): Promise<NativeActor | undefined> => {
        const list = (await api("GET", `/api/threads/${threadId}/runs`)).body as NativeRunList | null;
        return list?.runs.flatMap((run) => run.actors).find((actor) => actor.label === HELPER && actor.note !== undefined);
      };
      const first = await waitFor(helper, "the helper's first note");
      expect(first.state).toBe("running");
      expect(first.note!.text).toMatch(/^\d+ of 300 checked$/);
      expect(first.note!.at).toBeGreaterThan(Date.now() - 60_000);
      const later = await waitFor(async () => {
        const now = await helper();
        return now && now.note!.text !== first.note!.text ? now : undefined;
      }, "a newer note");
      expect(Number.parseInt(later.note!.text, 10)).toBeGreaterThan(Number.parseInt(first.note!.text, 10));
      expect(later.note!.at).toBeGreaterThanOrEqual(first.note!.at);
      expect(later.note!.text.length).toBeLessThanOrEqual(140);
      const messages = (await api("GET", `/api/threads/${threadId}/messages`)).body.messages as Array<{ text?: string }>;
      expect(messages.some((message) => message.text?.includes("of 300 checked"))).toBe(false);
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);
});
