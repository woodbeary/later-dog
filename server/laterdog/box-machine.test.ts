import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { boxDogHome, boxGuestId, boxMachine } from "./box-machine.ts";
import { screenOnBox, setBoxScreen, setBoxWork, useBoxScreens, workOnBox } from "./box-screen.ts";
import { useMachineHome } from "./engine-opener.ts";
import { processStreamLink } from "./engine-computer.ts";

const DOG = "2192242b-9c83-4833-88a8-29e8a872015c";
const seen: Array<{ method: string; url: string; body: string; authorization?: string }> = [];
let server: Server;
let dir: string;
let streamed: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-box-machine-"));
  server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    seen.push({ method: req.method ?? "", url: req.url ?? "", body, authorization: req.headers.authorization });
    const url = new URL(req.url ?? "/", "http://box");
    const refusal = /"command":"refuse (\d{3}) (\w+)"/.exec(body);
    if (url.pathname.endsWith("/exec") && refusal) { res.writeHead(Number(refusal[1]), { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: refusal[2], message: `The box said ${refusal[2]}.` } })); return; }
    if (url.pathname.endsWith("/exec")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ exitCode: 3, stdout: "out", stderr: "err", timedOut: false })); return; }
    if (url.pathname.endsWith("/files") && req.method === "GET") { res.end("file-bytes"); return; }
    if (url.pathname.endsWith("/codex-guard") && req.method === "PUT") { res.setHeader("content-type", "application/json"); res.end("{\"installed\":true}"); return; }
    if (url.pathname.endsWith("/files") && req.method === "PUT") { res.setHeader("content-type", "application/json"); res.end("{\"ok\":true}"); return; }
    res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "computer_not_found", message: "No such computer." } }));
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    seen.push({ method: "UPGRADE", url: request.url ?? "", body: "", authorization: request.headers.authorization });
    sockets.handleUpgrade(request, socket, head, (ws) => {
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw));
        streamed.push(frame.channel === "start" ? `start ${frame.input.command}` : frame.channel);
        if (frame.channel === "start") ws.send(JSON.stringify({ channel: "stdout", data: Buffer.from("{\"ready\":true}\n").toString("base64") }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind");
  process.env.LATERDOG_COMPUTERS_API = `http://127.0.0.1:${address.port}/v1`;
  process.env.LATERDOG_COMPUTERS_KEY_FILE = join(dir, "key");
  writeFileSync(join(dir, "key"), "ldc_stand_in_key_for_tests_only_000000000000000");
});
beforeEach(() => { seen.length = 0; streamed = []; useBoxScreens(undefined); });
afterAll(async () => {
  useBoxScreens(undefined);
  delete process.env.LATERDOG_COMPUTERS_API;
  delete process.env.LATERDOG_COMPUTERS_KEY_FILE;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe("a switched dog's machine on the personal box", () => {
  it("names the box machine with an id the folder store accepts, one per dog", () => {
    expect(boxGuestId(DOG)).toMatch(/^cmp_[a-z0-9]{1,64}$/);
    expect(boxGuestId(DOG)).not.toBe(boxGuestId("other-dog"));
    expect(boxDogHome(DOG)).toBe(`/home/dog/box/${DOG}/home`);
  });

  it("says when the box refused a command before running anything", async () => {
    const machine = boxMachine(DOG);
    expect(await machine.box.exec("refuse 503 box_starting", 5_000)).toEqual({ exitCode: null, stdout: "", stderr: "The box said box_starting.", refused: true });
    expect(await machine.box.exec("refuse 409 dog_moving", 5_000)).toMatchObject({ refused: true });
    expect(await machine.box.exec("refuse 502 container_error", 5_000)).toEqual({ exitCode: null, stdout: "", stderr: "The box said container_error." });
  });

  it("runs commands, reads and writes files and opens a process stream on the box, never on a computer", async () => {
    const machine = boxMachine(DOG);
    expect(await machine.box.exec("echo hi", 5_000)).toEqual({ exitCode: 3, stdout: "out", stderr: "err" });
    await machine.box.write("/data/a b", new Uint8Array([1, 2, 3]));
    expect((await machine.box.read("/data/x")).toString()).toBe("file-bytes");
    const link = processStreamLink(await machine.stream(), "exec helper");
    const line = await new Promise<string>((resolve) => link.once("line", resolve));
    link.close();
    expect(line).toBe("{\"ready\":true}");
    expect(streamed[0]).toBe("start exec helper");
    expect(seen.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST /v1/box/desktops/${DOG}/exec`,
      `PUT /v1/box/desktops/${DOG}/files?path=%2Fdata%2Fa%20b`,
      `GET /v1/box/desktops/${DOG}/files?path=%2Fdata%2Fx`,
      `UPGRADE /v1/box/desktops/${DOG}/process`,
    ]);
    expect(seen.every((call) => call.authorization === "Bearer ldc_stand_in_key_for_tests_only_000000000000000")).toBe(true);
    expect(JSON.parse(seen[0]!.body)).toEqual({ command: "echo hi", timeoutMs: 5_000 });
  });

  it("sends a dog's commands and engine to the box only when they were put there, never for a browser alone", async () => {
    const file = join(dir, "laterdog", "box-screens.json");
    const computers = await import("../computers.ts");
    useBoxScreens(file);
    expect(workOnBox(DOG)).toBe(false);
    setBoxScreen(file, DOG, true);
    expect(screenOnBox(DOG)).toBe(true);
    expect(workOnBox(DOG)).toBe(false);
    setBoxWork(file, DOG, true);
    expect(workOnBox(DOG)).toBe(true);
    const engine = await computers.engineComputer(DOG);
    expect(engine.box.computerId).toBe(boxGuestId(DOG));
    expect(engine.home).toBe(boxDogHome(DOG));
    const job = await computers.jobComputer(DOG);
    expect(job.state === "running" && job.box.computerId).toBe(boxGuestId(DOG));
    expect((await computers.heavyRunBox(DOG)).box.computerId).toBe(boxGuestId(DOG));
    await expect(computers.heavyRunBox(DOG, { expectedId: "cmp_oldcomputer1" })).rejects.toThrow("no longer assigned");
    expect(seen.filter((call) => call.url.includes("/computers"))).toEqual([]);
    setBoxScreen(file, DOG, false);
    expect(screenOnBox(DOG)).toBe(false);
    expect(workOnBox(DOG)).toBe(false);
  });

  it("gives an engine on the box the dog's own home instead of the shared one", () => {
    const env: Record<string, string | undefined> = { HOME: "/home/dog", PATH: "/bin" };
    useMachineHome(env, boxDogHome(DOG));
    expect(env).toEqual({ HOME: boxDogHome(DOG), PATH: "/bin" });
    const pool: Record<string, string | undefined> = { HOME: "/pool/slot-1/home" };
    useMachineHome(pool, boxDogHome(DOG));
    expect(pool.HOME).toBe("/pool/slot-1/home");
  });

  it("installs a dog's Codex guard through the box's root-only route, never as the dog with a write it could undo", async () => {
    seen.length = 0;
    const machine = boxMachine(DOG);
    const guard = new TextEncoder().encode("guard");
    expect(await machine.box.installCodexGuard?.([{ path: "/etc/codex/requirements.toml", bytes: guard }])).toBe(true);
    expect(seen.map((call) => `${call.method} ${call.url}`)).toEqual([`PUT /v1/box/desktops/${DOG}/codex-guard`]);
    expect(JSON.parse(seen[0]!.body)).toEqual({ files: [{ path: "/etc/codex/requirements.toml", base64: Buffer.from("guard").toString("base64") }] });
  });
});

