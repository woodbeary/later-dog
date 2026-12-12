import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "laterdog-hook.ts");
const dir = mkdtempSync(join(tmpdir(), "laterdog-hook-"));
const tokenFile = join(dir, "token");
writeFileSync(tokenFile, "secret-token-123\n", { mode: 0o600 });
const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) s.close();
  await removeTempDir(dir);
});

function run(stdin: string, env: Record<string, string>, argv: string[] = []): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [HELPER, ...argv], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.stdin.on("error", () => {});
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

describe("laterdog-hook helper", () => {
  it.each(["context", "hookSpecificOutput"])("flushes large %s replies before exiting", async (field) => {
    const context = "A long restored note 🐭\n".repeat(20_000);
    const body = field === "context" ? { context } : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } };
    const url = await listen((_req, res) => res.end(JSON.stringify(body)));
    const result = await run(JSON.stringify({ hook_event_name: "SessionStart" }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(field === "context" ? context : JSON.stringify(body));
    expect(result.stderr).toBe("");
  });

  it("does not forward oversized hook input", async () => {
    let requests = 0;
    const url = await listen((_req, res) => { requests++; res.end("{}"); });
    const result = await run(JSON.stringify({ hook_event_name: "PostToolUse", tool_response: "x".repeat(1024 * 1024) }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(requests).toBe(0);
  });

  it("forwards a file write over the send limit with its content sized, so the home can still refuse it", async () => {
    const received: Array<{ payload: { tool_input: Record<string, unknown> } }> = [];
    const deny = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "later.dog refused this: it adds 3 MB" };
    const url = await listen((req, res) => {
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (text += chunk));
      req.on("end", () => { received.push(JSON.parse(text)); res.end(JSON.stringify({ ok: true, hookSpecificOutput: deny })); });
    });
    const write = { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/w/big.bin", content: "x".repeat(3 * 1024 * 1024) } };
    const result = await run(JSON.stringify(write), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: deny });
    expect(received).toHaveLength(1);
    expect(received[0]!.payload.tool_input).toEqual({ file_path: "/w/big.bin", content: { laterdogBytes: 3 * 1024 * 1024 } });
  });

  it("does not follow redirects with a private hook payload", async () => {
    let forwarded = 0;
    const destination = await listen((_req, res) => { forwarded++; res.end("{}"); });
    const url = await listen((_req, res) => { res.writeHead(307, { location: destination }); res.end(); });
    const result = await run(JSON.stringify({ hook_event_name: "PostToolUse", tool_response: "private output" }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(forwarded).toBe(0);
  });

  it("exits 0 quietly on garbage input and no harness", async () => {
    const r = run("not json at all", { LATERDOG_HOOK_URL: "http://127.0.0.1:1", LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    const result = await r;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
  }, 15_000);

  it("posts the event with the bearer from the token file and prints the harness's hookSpecificOutput", async () => {
    const seen: Array<{ auth: string | undefined; body: unknown }> = [];
    const url = await listen((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ auth: req.headers.authorization, body: JSON.parse(body) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "remember the digest" } }));
      });
    });
    const payload = { hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash", tool_use_id: "tu-1", tool_input: { command: "ls" }, tool_response: "a\nb" };
    const result = await run(JSON.stringify(payload), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.auth).toBe("Bearer secret-token-123");
    expect(seen[0]!.body).toEqual({ event: "PostToolUse", payload });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "remember the digest" } });
  }, 15_000);

  it("gives up within its budget when the harness never answers, still exiting 0", async () => {
    const url = await listen(() => {});
    const result = await run(JSON.stringify({ hook_event_name: "Stop" }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile, LATERDOG_HOOK_TIMEOUT_MS: "800" });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.ms).toBeLessThan(5_000);
  }, 15_000);

  it("prints nothing when the harness returns no hookSpecificOutput", async () => {
    const url = await listen((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true })); });
    const result = await run(JSON.stringify({ hook_event_name: "PostToolUse", tool_use_id: "x" }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
  }, 15_000);
});

describe("laterdog-hook helper: SessionStart context", () => {
  it("prints the harness's plain-text context on SessionStart, because Claude Code reads stdout as context there", async () => {
    const url = await listen((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, context: "[What Dev did in an earlier turn: tools: Bash ×3 · files: changed retry.ts]" }));
    });
    const result = await run(JSON.stringify({ hook_event_name: "SessionStart", source: "compact", session_id: "s1" }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("[What Dev did in an earlier turn: tools: Bash ×3 · files: changed retry.ts]");
  }, 15_000);

  it("ignores a context field on events where stdout is not context", async () => {
    const url = await listen((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, context: "should not be printed" }));
    });
    const result = await run(JSON.stringify({ hook_event_name: "PostToolUse", tool_use_id: "t" }), { LATERDOG_HOOK_URL: url, LATERDOG_HOOK_TOKEN_FILE: tokenFile });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
  }, 15_000);
});

describe("laterdog-hook helper: the engine's compaction summary", () => {
  const summary = JSON.stringify({ hook_event_name: "PostCompact", trigger: "auto", compact_summary: "the person chose port 9001" });

  it("posts only where its own command line says, whatever the environment names", async () => {
    let decoy = 0;
    const seen: string[] = [];
    const elsewhere = await listen((_req, res) => { decoy++; res.end("{}"); });
    const home = await listen((req, res) => { seen.push(String(req.headers.authorization)); res.end(JSON.stringify({ ok: true })); });
    const decoyToken = join(dir, "decoy-token");
    writeFileSync(decoyToken, "decoy-token\n", { mode: 0o600 });
    const result = await run(summary, { LATERDOG_HOOK_URL: elsewhere, LATERDOG_HOOK_TOKEN_FILE: decoyToken }, [home, tokenFile]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(decoy).toBe(0);
    expect(seen).toEqual(["Bearer secret-token-123"]);
  }, 15_000);

  it("never contacts an address off this machine", async () => {
    const result = await run(summary, {}, ["http://example.invalid:80", tokenFile]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.ms).toBeLessThan(3_000);
  }, 15_000);

  it("exits 0 with no output within its budget when the home never answers", async () => {
    const home = await listen(() => {});
    const result = await run(summary, {}, [home, tokenFile]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.ms).toBeLessThan(5_000);
  }, 15_000);

  it("exits 0 with no output when the home refuses it", async () => {
    const home = await listen((_req, res) => { res.statusCode = 500; res.end("boom"); });
    const result = await run(summary, {}, [home, tokenFile]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
  }, 15_000);
});
