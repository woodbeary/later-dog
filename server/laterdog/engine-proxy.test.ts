import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const PROXY = fileURLToPath(new URL("./engine-proxy.ts", import.meta.url));
const posixOnly = process.platform === "win32" ? describe.skip : describe;
const opened: Array<{ server: Server; dir: string }> = [];

afterEach(() => {
  for (const { server, dir } of opened.splice(0)) {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function relay(): Promise<{ socket: string; frames: unknown[] }> {
  const dir = mkdtempSync(join(tmpdir(), "ldp-"));
  const socket = join(dir, "s");
  const frames: unknown[] = [];
  const server = createServer((connection) => {
    let text = "";
    connection.setEncoding("utf8");
    connection.on("data", (chunk: string) => {
      text += chunk;
      while (text.includes("\n")) {
        const line = text.slice(0, text.indexOf("\n"));
        text = text.slice(line.length + 1);
        frames.push(JSON.parse(line));
        connection.write(`${JSON.stringify({ type: "hook_result", body: { stdout: "answered", code: 0 } })}\n`);
      }
    });
    connection.on("error", () => {});
  });
  opened.push({ server, dir });
  return new Promise((resolve) => server.listen(socket, () => resolve({ socket, frames })));
}

function runHook(socket: string, payload: unknown): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROXY, "hook", "3"], { env: { ...process.env, LATERDOG_ENGINE_SOCKET: socket }, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(payload));
  });
}

posixOnly("a hook an engine on another machine sends to its home", () => {
  it("goes whole when it fits one frame, and brings the home's answer back", async () => {
    const { socket, frames } = await relay();
    const hook = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };
    expect(await runHook(socket, hook)).toEqual({ code: 0, stdout: "answered" });
    expect(frames).toEqual([{ type: "hook", index: 3, payload: hook }]);
  }, 30_000);

  it("carries a write too large for one frame as its size, so the home's guards still see it", async () => {
    const { socket, frames } = await relay();
    const content = "x".repeat(3 * 1024 * 1024);
    const hook = { hook_event_name: "PreToolUse", tool_name: "Write", agent_id: "a1", tool_input: { file_path: "/data/work/big.txt", content } };
    expect(await runHook(socket, hook)).toEqual({ code: 0, stdout: "answered" });
    expect(frames).toEqual([{ type: "hook", index: 3, payload: { ...hook, tool_input: { file_path: "/data/work/big.txt", content: { laterdogBytes: content.length } } } }]);
  }, 30_000);

  it("leaves out a report too large for one frame that no guard reads", async () => {
    const { socket, frames } = await relay();
    const hook = { hook_event_name: "PostToolUse", tool_name: "Read", tool_response: "y".repeat(3 * 1024 * 1024) };
    expect(await runHook(socket, hook)).toEqual({ code: 0, stdout: "" });
    expect(frames).toEqual([]);
  }, 30_000);
});
