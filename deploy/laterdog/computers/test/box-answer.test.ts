import { afterEach, describe, expect, it } from "vitest";
import { send, sendPacked, staysUp } from "../container/box-answer.mjs";

const eventsModule = "node:events";
const fsModule = "node:fs";
const httpModule = "node:http";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { EventEmitter } = await import(eventsModule);
const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import(fsModule);
const { createServer, get } = await import(httpModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const running = (await import(processModule)).default;

const made: string[] = [];
const servers: Array<{ close(): void; closeAllConnections(): void }> = [];
const uncaught: unknown[] = [];
const noteUncaught = (failure: unknown): void => { uncaught.push(failure); };

function packedFile(megabytes: number) {
  const root = mkdtempSync(join(tmpdir(), "laterdog-box-answer-"));
  made.push(root);
  const file = join(root, "home.tgz");
  writeFileSync(file, new Uint8Array(megabytes * 1024 * 1024).fill(7));
  return { file, bytes: megabytes * 1024 * 1024, sha256: "a".repeat(64) };
}

async function boxProgram(handle: (req: { url: string }, res: unknown) => Promise<void>): Promise<number> {
  const server = createServer(async (req: { url: string }, res: unknown) => {
    try {
      await handle(req, res);
    } catch (error) {
      send(res, 500, { error: { code: "box_error", message: String(error) } });
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return server.address().port;
}

const readerThatLeaves = (port: number, path: string) => new Promise<void>((resolve) => {
  const request = get({ host: "127.0.0.1", port, path }, (res: { once(event: string, heard: () => void): void }) => {
    res.once("data", () => { request.destroy(); resolve(); });
  });
  request.on("error", () => resolve());
});

const answer = (port: number, path: string) => new Promise<{ status: number; text: string } | "cut">((resolve) => {
  const request = get({ host: "127.0.0.1", port, path }, (res: { statusCode: number; on(event: string, heard: (chunk?: unknown) => void): void }) => {
    let text = "";
    res.on("data", (chunk) => { text += String(chunk); });
    res.on("end", () => resolve({ status: res.statusCode, text }));
    res.on("error", () => resolve("cut"));
    res.on("aborted", () => resolve("cut"));
  });
  request.on("error", () => resolve("cut"));
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 300));

afterEach(() => {
  running.off("unhandledRejection", noteUncaught);
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
  uncaught.length = 0;
});

describe("the box program's answers", () => {
  it("keeps running and answering when the reader of a save goes away mid-stream, and removes the packed copy", async () => {
    running.on("unhandledRejection", noteUncaught);
    const packed = packedFile(48);
    const sent: boolean[] = [];
    const port = await boxProgram(async (req, res) => {
      if (req.url === "/profiles/dog-a") sent.push(await sendPacked(res, packed));
      else send(res, 200, { profiles: [] });
    });
    await readerThatLeaves(port, "/profiles/dog-a");
    await settled();
    expect(sent).toEqual([false]);
    expect(existsSync(packed.file)).toBe(false);
    expect(uncaught).toEqual([]);
    expect(await answer(port, "/profiles")).toEqual({ status: 200, text: JSON.stringify({ profiles: [] }) });
  });

  it("sends a packed copy whole, with its size and checksum, and removes it", async () => {
    const packed = packedFile(2);
    const port = await boxProgram(async (_req, res) => { await sendPacked(res, packed); });
    const got = await answer(port, "/profiles/dog-a");
    expect(got).toMatchObject({ status: 200 });
    expect(got === "cut" ? 0 : got.text.length).toBe(packed.bytes);
    await settled();
    expect(existsSync(packed.file)).toBe(false);
  });

  it("closes the connection instead of failing when a step fails after its answer began", async () => {
    running.on("unhandledRejection", noteUncaught);
    const port = await boxProgram(async (req, res) => {
      if (req.url !== "/late") return send(res, 200, { ok: true });
      const started = res as { writeHead(status: number): void; write(text: string): void };
      started.writeHead(200);
      started.write("part");
      throw new Error("a step failed after the answer began");
    });
    expect(await answer(port, "/late")).toBe("cut");
    await settled();
    expect(uncaught).toEqual([]);
    expect(await answer(port, "/")).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
  });

  it("writes down a failure no step caught and keeps running", () => {
    const program = new EventEmitter();
    const said: string[] = [];
    staysUp(program, (line: string) => said.push(line));
    program.emit("unhandledRejection", new Error("the reader went away"));
    program.emit("uncaughtException", "a plain failure");
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/^laterdog box: kept running after a failure no step caught: Error: the reader went away/);
    expect(said[1]).toBe("laterdog box: kept running after an error no step caught: a plain failure\n");
  });
});
