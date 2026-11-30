import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineWorkFolder } from "../laterdog/engine-folder-sync.ts";

export const FOLDER_TOOL_TEST_BIN = "LATERDOG_FOLDER_TOOL_TEST_BIN";
export const FOLDER_STORE_ORIGIN = "http://127.0.0.1:7490";

let relay: Promise<Server> | undefined;

export function relayFolderStore(origin = FOLDER_STORE_ORIGIN): Promise<Server> {
  relay ??= new Promise((ready, refuse) => {
    const server = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const method = request.method ?? "GET";
        const headers: Record<string, string> = {};
        for (const name of ["authorization", "content-type"]) {
          const value = request.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        const raw = Buffer.concat(chunks);
        const body = method === "GET" || method === "HEAD" ? undefined : headers["content-type"] === "application/json" ? raw.toString() : new Uint8Array(raw);
        const answer = await globalThis.fetch(origin + request.url, { method, headers, ...(body === undefined ? {} : { body }), redirect: "error" });
        const replyHeaders: Record<string, string> = {};
        for (const name of ["content-type", "retry-after"]) {
          const value = answer.headers.get(name);
          if (value !== null) replyHeaders[name] = value;
        }
        const bytes = method === "HEAD" ? undefined : Buffer.from(await answer.arrayBuffer());
        response.writeHead(answer.status, replyHeaders);
        response.end(bytes);
      } catch {
        response.destroy();
      }
    });
    server.once("error", refuse);
    server.listen(Number(new URL(origin).port), "127.0.0.1", () => {
      server.unref();
      ready(server);
    });
  });
  return relay;
}

export interface ToolRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runFolderTool(command: string, args: string[], input: string, env: NodeJS.ProcessEnv = {}): Promise<ToolRun> {
  return new Promise((done, failed) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (bytes) => (stdout += bytes.toString()));
    child.stderr.on("data", (bytes) => (stderr += bytes.toString()));
    child.once("error", failed);
    child.stdin.on("error", () => {});
    child.once("close", (code) => done({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

function failure(run: ToolRun): Error {
  return new Error(run.stderr.replaceAll("folder-progress\n", "").trim() || "Working folder synchronization did not complete");
}

function closedCheck(closed: (path: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "folder-closed-"));
  const script = join(dir, "closed.sh");
  let refusal: string | undefined;
  try {
    closed(dir);
  } catch (error) {
    refusal = (error as Error).message;
  }
  writeFileSync(script, refusal === undefined ? "#!/bin/sh\nexit 0\n" : `#!/bin/sh\nprintf '%s\\n' '${refusal.replace(/'/g, "'\\''")}' >&2\nexit 1\n`);
  chmodSync(script, 0o700);
  return script;
}

export function nativeFolderTool(bin = process.env[FOLDER_TOOL_TEST_BIN]) {
  if (!bin) return undefined;
  const tool = bin;
  return {
    async syncFolder(binding: EngineWorkFolder, state: string, _signal?: AbortSignal, _progress?: () => void, dataRoot = "/data", purpose: "checkout" | "save" = "checkout") {
      await relayFolderStore();
      const input = JSON.stringify({ grant: binding.grant, aliases: binding.aliases, linkProjects: binding.linkProjects });
      const run = await runFolderTool(tool, [purpose === "save" ? "save-locked" : "locked", binding.path, state], input, { LATERDOG_FOLDER_DATA_ROOT: dataRoot });
      if (run.code !== 0) throw failure(run);
      return JSON.parse(run.stdout) as { revision: string; manifest: string; changed: boolean };
    },
    async retireEmptyGuestFolder(path: string, state: string) {
      await relayFolderStore();
      const run = await runFolderTool(tool, ["retire-empty", path, state], "");
      if (run.code !== 0) throw failure(run);
      const receipt = JSON.parse(run.stdout) as { ok: boolean; errno?: string };
      if (receipt.ok) return true;
      throw Object.assign(new Error(receipt.errno), { code: receipt.errno });
    },
    async releaseGuestProject(path: string, state: string, uri: string, guest: string, closed: (path: string) => void = () => {}, dataRoot = "/data") {
      await relayFolderStore();
      const run = await runFolderTool(tool, ["locked", path, state], JSON.stringify({ release: { uri, guest } }), {
        LATERDOG_FOLDER_DATA_ROOT: dataRoot,
        LATERDOG_FOLDER_TEST_CLOSED_CHECK: closedCheck(closed),
      });
      if (run.code !== 0) throw failure(run);
      if (!run.stdout.includes('{"released":true}')) throw new Error("The project was not released");
    },
  };
}
