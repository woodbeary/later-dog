import { createServer, globalAgent, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, callWaitMs, type ToolCallContext } from "./agents-call.ts";
import { createHarnessClient, postAndWait } from "./agents-client.ts";

const servers: Server[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function home(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; port: number }> {
  const server = createServer(answer);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

function clientSocketTimeouts(port: number): number[] {
  const seen: number[] = [];
  for (const sockets of Object.values(globalAgent.sockets)) {
    for (const socket of sockets ?? []) {
      if (socket.remotePort === port && typeof socket.timeout === "number") seen.push(socket.timeout);
    }
  }
  return seen;
}

const context = (url: string, signal?: AbortSignal): ToolCallContext => ({ botId: "dog", threadId: "t1", sharedComputers: false, client: createHarnessClient(url, "token"), ...(signal ? { signal } : {}) });

describe("a run_on_computer call that waits a long time", () => {
  it("bypasses fetch's five-minute headers timeout and arms the real client socket for the full wait", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let seenTimeouts: number[] = [];
    const { url, port } = await home((req, res) => {
      req.resume();
      seenTimeouts = clientSocketTimeouts(port);
      setTimeout(() => res.end(JSON.stringify({ text: "Finished on your cloud computer with exit code 0 (run_id abcd1234)." })), 150);
    });
    const result = await callTool("run_on_computer", { run_id: "abcd1234", wait_minutes: 10 }, context(url));
    expect(result).toEqual({ text: "Finished on your cloud computer with exit code 0 (run_id abcd1234).", isError: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(seenTimeouts).toContain(callWaitMs(10));
    expect(callWaitMs(10)).toBeGreaterThan(5 * 60_000);
  });

  it("enforces the configured socket wait limit when the home stays silent, and succeeds within it", async () => {
    const { url } = await home((req, res) => {
      req.resume();
      const delay = Number(new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("ms") ?? "100");
      setTimeout(() => { if (!res.destroyed) res.end(JSON.stringify({ text: "ok" })); }, delay);
    });
    await expect(postAndWait(`${url}/api/internal/computer-run?ms=1500`, "token", "{}", 250)).rejects.toThrow(/No answer within/);
    expect(await postAndWait(`${url}/api/internal/computer-run?ms=100`, "token", "{}", 2_000)).toEqual({ ok: true, status: 200, body: { text: "ok" } });
  });

  it("hangs up on the home when the engine cancels the call, so the home stops waiting", async () => {
    let closed = false;
    const { url } = await home((req, res) => { req.resume(); res.on("close", () => { closed = !res.writableEnded; }); });
    const cancel = new AbortController();
    const pending = callTool("run_on_computer", { run_id: "abcd1234", wait_minutes: 30 }, context(url, cancel.signal));
    await new Promise((done) => setTimeout(done, 200));
    cancel.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    await new Promise((done) => setTimeout(done, 200));
    expect(closed).toBe(true);
  });

  it("gives the call two minutes more than the wait it asked for, and the old window when it asked for none", () => {
    expect(callWaitMs(60)).toBe(62 * 60_000);
    expect(callWaitMs(undefined)).toBe(6 * 60_000);
    expect(callWaitMs("60")).toBe(6 * 60_000);
  });
});
