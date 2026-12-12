import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { NativeRunList } from "../../shared/native-runs.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { BACKGROUND_HELPER_LABEL, BACKGROUND_HELPER_OPENING } from "../testing/fake-claude-background-helper.ts";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

type Row = { kind?: string; text?: string; tool?: { name?: string; ok?: boolean } };

posixOnly("the person stops a dog whose helper is working", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let output = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-stop-helpers-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "background-helper" },
          config: { cli: FAKE_CLAUDE, fullAuto: true },
        },
        puppies: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "puppies", FAKE_CLAUDE_PUPPIES_GATE: join(home, "never") },
          config: { cli: FAKE_CLAUDE, fullAuto: true },
        },
        hang: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_RELEASE: join(home, "release") },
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

  it("shows the stopped helper as a notice, writes no error row, and says the person stopped it", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-stop-helpers-project-"));
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "claude", model: "fake-model" } })).status).toBe(200);
      const threadId: string = created.threadId;
      const rows = async () => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages as Row[];
      const task = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === created.id).tasks.find((each: any) => each.threadId === threadId);
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "Pull every loan with a helper." })).status).toBe(202);
      await expect.poll(async () => (await rows()).some((row) => row.text === BACKGROUND_HELPER_OPENING), { timeout: 40_000, interval: 200 }).toBe(true);
      const helper = async () => ((await api("GET", `/api/threads/${threadId}/runs`)).body as NativeRunList | null)?.runs.flatMap((run) => run.actors).find((actor) => actor.label === BACKGROUND_HELPER_LABEL)?.state;
      await expect.poll(helper, { timeout: 10_000, interval: 200 }).toBe("running");
      expect((await task())?.work).toEqual({ kind: "running" });

      expect((await api("POST", `/api/bots/${created.id}/interrupt`, { threadId })).status).toBe(200);
      await expect.poll(async () => (await task())?.work, { timeout: 30_000, interval: 200 }).toEqual({ kind: "stopped", cause: "you" });
      await expect.poll(async () => (await rows()).some((row) => row.tool?.name === "notice: A helper stopped when this turn ended."), { timeout: 10_000, interval: 200 }).toBe(true);
      const names = (await rows()).flatMap((row) => row.kind === "activity" && row.tool?.name ? [row.tool.name] : []);
      expect(names.filter((name) => name.startsWith("error:")), output.slice(-3000)).toEqual([]);
      expect(names.filter((name) => name === "notice: Stopped")).toHaveLength(1);
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);

  it("ends helpers that learn their run id after they started, so the dog reads stopped and not still working", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-stop-puppies-project-"));
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "puppies", model: "fake-model" } })).status).toBe(200);
      const threadId: string = created.threadId;
      const rows = async () => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages as Row[];
      const task = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === created.id).tasks.find((each: any) => each.threadId === threadId);
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "Check these notes" })).status).toBe(202);
      await expect.poll(async () => (await rows()).some((row) => row.text?.includes("working now")), { timeout: 40_000, interval: 200 }).toBe(true);
      expect((await api("POST", `/api/bots/${created.id}/interrupt`, { threadId })).status).toBe(200);
      await expect.poll(async () => (await task())?.work, { timeout: 30_000, interval: 200 }).toEqual({ kind: "stopped", cause: "you" });
      await expect.poll(async () => (await rows()).some((row) => row.tool?.name === "notice: 2 helpers stopped when this turn ended."), { timeout: 10_000, interval: 200 }).toBe(true);
      const names = (await rows()).flatMap((row) => row.kind === "activity" && row.tool?.name ? [row.tool.name] : []);
      expect(names.filter((name) => name.startsWith("error:")), output.slice(-3000)).toEqual([]);
      expect(names.filter((name) => name === "notice: Stopped")).toHaveLength(1);
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);

  it("leaves one quiet Stopped line after the dog's last words when the person stops a turn, and none after a turn that finishes", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-stop-plain-project-"));
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "hang", model: "fake-model" } })).status).toBe(200);
      const threadId: string = created.threadId;
      const rows = async () => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages as Row[];
      const task = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === created.id).tasks.find((each: any) => each.threadId === threadId);
      const shown = async () => {
        const said = (await rows()).filter((row) => row.kind === "text" || (row.kind === "activity" && row.tool?.name?.startsWith("notice:"))).map((row) => row.text ?? row.tool?.name);
        return said.slice(said.indexOf("Run the long job."));
      };
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "Run the long job." })).status).toBe(202);
      const running = async () => ((await api("GET", `/api/threads/${threadId}/runs`)).body as NativeRunList | null)?.runs.some((run) => run.state === "running") ?? false;
      await expect.poll(running, { timeout: 30_000, interval: 200 }).toBe(true);
      expect((await api("POST", `/api/bots/${created.id}/interrupt`, { threadId })).status).toBe(200);
      await expect.poll(async () => (await task())?.work, { timeout: 30_000, interval: 200 }).toEqual({ kind: "stopped", cause: "you" });
      await expect.poll(shown, { timeout: 10_000, interval: 200 }).toEqual(["Run the long job.", "notice: Stopped"]);
      writeFileSync(join(home, "release"), "go");
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "Try it once more." })).status).toBe(202);
      await expect.poll(shown, { timeout: 30_000, interval: 200 }).toEqual(["Run the long job.", "notice: Stopped", "Try it once more.", "released"]);
      await expect.poll(async () => (await task())?.work, { timeout: 10_000, interval: 200 }).toEqual({ kind: "idle" });
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);
});
