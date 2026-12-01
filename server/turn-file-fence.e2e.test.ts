import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { leasePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const SLOW_SNAPSHOT_MS = 5_000;

interface Msg {
  role: string;
  kind: string;
  text?: string;
  digest?: { files?: { added: string[]; changed: string[]; deleted: string[] } };
}

const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];

posixOnly("a turn starts before its file snapshot lands, and its tools wait for it", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let stderr = "";
  const at = (name: string) => join(home, name);

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const getBot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);
  const waitFor = async (predicate: () => Promise<boolean>, what: string, ms = 40_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  beforeAll(async () => {
    const port = await leasePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-file-fence-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = at("bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      `if [ "$1" = "add" ] && [ ! -e '${at("slowed")}' ]; then`,
      `  : > '${at("slowed")}'`,
      `  echo "start $(node -e 'process.stdout.write(String(Date.now()))')" >> '${at("snapshot.log")}'`,
      `  sleep ${SLOW_SNAPSHOT_MS / 1000}`,
      `  '${realGit}' "$@"; code=$?`,
      `  echo "end $(node -e 'process.stdout.write(String(Date.now()))')" >> '${at("snapshot.log")}'`,
      "  exit $code",
      "fi",
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: {
            FAKE_CLAUDE_HOOKS: "1",
            FAKE_CLAUDE_ASK_BEFORE_TOOLS: "1",
            FAKE_CLAUDE_DENIALS: at("denials.ndjson"),
            FAKE_CLAUDE_WRITES: at("writes.ndjson"),
            FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Write", input: { file_path: "notes.txt", content: "kept" }, ok: true, output: "written" }]),
          },
          config: { cli: FAKE_CLAUDE, fullAuto: true },
        },
      },
    }));
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(port), PATH: `${bin}:${process.env.PATH ?? ""}` };
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdout!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("sends the message without waiting, holds the file write until the snapshot is saved, and still lists the new file", async () => {
    const project = mkdtempSync(join(tmpdir(), "laterdog-file-fence-project-"));
    writeFileSync(join(project, "README.md"), "hello");
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${created.id}`, { cwd: project, modelSelection: { instanceId: "claude", model: "fake-model" } })).status).toBe(200);
      const sent = Date.now();
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "write the notes" })).status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).messages.some((m: Msg) => m.role === "bot" && m.kind === "text" && m.text === "On it."), "the dog's first line", 30_000);
      const firstReplyMs = Date.now() - sent;
      await waitFor(async () => {
        const bot = await getBot(created.id);
        return !bot.busy && bot.messages.some((m: Msg) => m.kind === "digest" && m.digest?.files);
      }, "the turn's digest with its file list", 60_000);

      const snapshot = Object.fromEntries(lines(at("snapshot.log")).map((line) => line.split(" ")).map(([what, when]) => [what, Number(when)]));
      const denials = lines(at("denials.ndjson")).map((line) => JSON.parse(line) as { at: number });
      const writes = lines(at("writes.ndjson")).map((line) => JSON.parse(line) as { file: string; at: number });
      expect(snapshot.start).toBeGreaterThan(0);
      expect(snapshot.end).toBeGreaterThanOrEqual(snapshot.start + SLOW_SNAPSHOT_MS - 100);
      expect(denials.length).toBeGreaterThan(0);
      expect(denials[0]!.at).toBeLessThan(snapshot.end);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.at).toBeGreaterThanOrEqual(snapshot.end);
      expect(stderr).toContain("[files] held chat=");
      expect(stderr).toMatch(/\[files\] \w+ snapshot ready after \d+\.\d s, tools held meanwhile/);
      expect(firstReplyMs).toBeLessThan(SLOW_SNAPSHOT_MS);
      console.log(`[file-fence fixture] first reply ${firstReplyMs} ms after send, snapshot ${snapshot.end - snapshot.start} ms, write ${writes[0]!.at - snapshot.end} ms after the snapshot`);

      const bot = await getBot(created.id);
      const digest: Msg = bot.messages.find((m: Msg) => m.kind === "digest" && m.digest?.files);
      expect(digest.digest!.files!.added).toEqual(["notes.txt"]);
      expect(readFileSync(join(project, "notes.txt"), "utf8")).toBe("kept");
    } finally {
      await removeTempDir(project);
    }
  }, 90_000);
});
