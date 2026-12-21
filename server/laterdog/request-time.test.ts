import { readFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { FILE_MAX_BYTES } from "../attachments.ts";
import { createHomeServer, LARGEST_UPLOAD_BYTES, SLOWEST_UPLOAD_BYTES_A_SECOND, WHOLE_REQUEST_LIMIT_MS } from "./request-time.ts";

const open: Server[] = [];
afterEach(() => {
  for (const server of open.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function counting(wholeRequestMs: number): Promise<number> {
  const server = createHomeServer((req, res) => {
    let bytes = 0;
    req.on("data", (chunk: Buffer) => { bytes += chunk.length; });
    req.on("end", () => res.end(String(bytes)));
  }, { wholeRequestMs, checkEveryMs: 100 });
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function slowUpload(port: number, pieces: number, everyMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const upload = request({ host: "127.0.0.1", port, method: "POST", path: "/api/files", headers: { "content-length": pieces * 1024 } }, (answer) => {
      let body = "";
      answer.on("data", (chunk) => { body += String(chunk); });
      answer.on("end", () => resolve({ status: answer.statusCode ?? 0, body }));
    });
    upload.on("error", reject);
    let sent = 0;
    const timer = setInterval(() => {
      if (upload.destroyed) return clearInterval(timer);
      upload.write(Buffer.alloc(1024));
      sent += 1;
      if (sent < pieces) return;
      clearInterval(timer);
      upload.end();
    }, everyMs);
  });
}

describe("how long a request may take to arrive", () => {
  it("is what refuses an upload that takes longer", async () => {
    const answer = await slowUpload(await counting(600), 12, 150).catch((error: NodeJS.ErrnoException) => ({ status: 408, body: error.code ?? "" }));
    expect(answer.status).toBe(408);
  }, 20_000);

  it("lets the same upload through when the limit covers it", async () => {
    expect(await slowUpload(await counting(20_000), 12, 150)).toEqual({ status: 200, body: String(12 * 1024) });
  }, 20_000);

  it("gives the largest file a person can send time to arrive at 32 KB a second, on the home's own server", () => {
    expect(LARGEST_UPLOAD_BYTES).toBe(FILE_MAX_BYTES);
    expect(WHOLE_REQUEST_LIMIT_MS).toBe(Math.ceil(FILE_MAX_BYTES / SLOWEST_UPLOAD_BYTES_A_SECOND) * 1000);
    expect(WHOLE_REQUEST_LIMIT_MS).toBeGreaterThan(50 * 60_000);
    const server = createHomeServer(() => {});
    expect(server.requestTimeout).toBe(WHOLE_REQUEST_LIMIT_MS);
    expect(server.headersTimeout).toBeLessThanOrEqual(60_000);
    expect(server.timeout).toBe(0);
    const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(indexSource).toContain("createHomeServer(handleRequest)");
  });
});
