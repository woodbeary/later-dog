import { createHash } from "node:crypto";
import WebSocket from "ws";
import { computersConnection, computersKey, type ComputersConnection } from "./cloud-computers.ts";
import { refusedBeforeRunning, type RunBox } from "./computer-runs.ts";
import type { EngineBox } from "./engine-computer.ts";

const DOG = /^[\w-]{1,64}$/;
const FILE_LIMIT = 16 * 1024 * 1024;
export const BOX_PROFILES = "/home/dog/box";

export const boxGuestId = (dog: string): string => `cmp_box${createHash("sha256").update(dog).digest("hex").slice(0, 24)}`;
export const boxDogHome = (dog: string): string => `${BOX_PROFILES}/${dog}/home`;

export interface BoxMachine {
  box: RunBox & Pick<EngineBox, "installCodexGuard">;
  stream: () => Promise<WebSocket>;
  home: string;
}

class BoxMachineError extends Error {}

function connected(): { connection: ComputersConnection; key: string } {
  const connection = computersConnection();
  if (!connection) throw new BoxMachineError("later.dog's own cloud computers are not set up on this installation.");
  return { connection, key: computersKey(connection) };
}

async function failed(response: Response): Promise<{ message: string; code?: string }> {
  const text = await response.text().catch(() => "");
  try {
    const error = (JSON.parse(text) as { error?: { message?: unknown; code?: unknown } }).error;
    if (typeof error?.message === "string") return { message: error.message, ...(typeof error.code === "string" ? { code: error.code } : {}) };
  } catch {}
  return { message: `The personal box answered ${response.status}.` };
}

const failure = async (response: Response): Promise<string> => (await failed(response)).message;

export function boxMachine(dog: string, signal?: AbortSignal, send: typeof fetch = fetch): BoxMachine {
  if (!DOG.test(dog)) throw new BoxMachineError("invalid dog id");
  const base = () => {
    const { connection, key } = connected();
    return { url: `${connection.api}/box/desktops/${encodeURIComponent(dog)}`, headers: { authorization: `Bearer ${key}` } };
  };
  const timed = (ms: number) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  const box: BoxMachine["box"] = {
    computerId: boxGuestId(dog),
    async installCodexGuard(files) {
      const { url, headers } = base();
      const response = await send(`${url}/codex-guard`, {
        method: "PUT", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ files: files.map((file) => ({ path: file.path, base64: Buffer.from(file.bytes).toString("base64") })) }), signal: timed(120_000),
      });
      await response.body?.cancel();
      return response.ok;
    },
    async exec(command, timeoutMs) {
      const { url, headers } = base();
      const response = await send(`${url}/exec`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ command, timeoutMs }), signal: timed(timeoutMs + 60_000),
      });
      if (!response.ok) {
        const { message, code } = await failed(response);
        return { exitCode: null, stdout: "", stderr: message, ...(refusedBeforeRunning(response.status, code) ? { refused: true } : {}) };
      }
      const body = await response.json() as { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
      return {
        exitCode: typeof body.exitCode === "number" ? body.exitCode : null,
        stdout: typeof body.stdout === "string" ? body.stdout : "",
        stderr: typeof body.stderr === "string" ? body.stderr : "",
      };
    },
    async write(path, bytes) {
      const { url, headers } = base();
      const response = await send(`${url}/files?path=${encodeURIComponent(path)}`, {
        method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: Uint8Array.from(bytes), signal: timed(120_000),
      });
      if (!response.ok) throw new BoxMachineError(await failure(response));
      await response.body?.cancel().catch(() => {});
    },
    async read(path) {
      const { url, headers } = base();
      const response = await send(`${url}/files?path=${encodeURIComponent(path)}`, { headers: { ...headers, accept: "application/octet-stream" }, signal: timed(120_000) });
      if (!response.ok) throw Object.assign(new BoxMachineError(await failure(response)), { status: response.status });
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > FILE_LIMIT) throw new BoxMachineError(`that file is larger than ${FILE_LIMIT} bytes`);
      return bytes;
    },
  };
  const stream = () => {
    signal?.throwIfAborted();
    const { url, headers } = base();
    const address = new URL(`${url}/process`);
    address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
    return new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(address, { headers, handshakeTimeout: 120_000, followRedirects: false, maxPayload: 2 * 1024 * 1024 });
      let settled = false;
      const failed = () => {
        if (settled) return;
        settled = true;
        socket.terminate();
        reject(new BoxMachineError("The personal box could not open a process stream."));
      };
      socket.on("error", failed);
      socket.once("unexpected-response", (_request, response) => { response.destroy(); failed(); });
      socket.once("close", failed);
      socket.once("open", () => {
        if (settled) return;
        settled = true;
        resolve(socket);
      });
    });
  };
  box.stream = stream;
  return { box, stream, home: boxDogHome(dog) };
}
