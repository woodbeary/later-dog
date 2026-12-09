import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { openMessageFile } from "../message-file.ts";
import { FILE_LINK_MS, FILE_LINK_PATH, FileLinks, sendMessageFile } from "./file-links.ts";

function capturedResponse() {
  const chunks: Buffer[] = [];
  const response = Object.assign(new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  }), {
    headers: {} as Record<string, string>,
    writeHead(_status: number, headers: Record<string, string>) {
      response.headers = headers;
      return response;
    },
  });
  return { response, body: () => Buffer.concat(chunks).toString("utf8") };
}

describe("download links for files shared in a chat", () => {
  it("hands out an unguessable link that leads to the checked file", () => {
    const links = new FileLinks(() => 1_000);
    const target = { href: "/data/.laterdog/attachments/63f102c6.zip", roots: ["/data/.laterdog/attachments"], downloadName: "Research.zip" };
    const link = links.issue(target);
    expect(link).toMatch(/^\/api\/files\/links\/[A-Za-z0-9_-]{32}$/);
    expect(links.issue(target)).not.toBe(link);
    expect(links.target(link)).toEqual(target);
  });

  it("leads nowhere from a made-up, malformed or foreign path", () => {
    const links = new FileLinks(() => 1_000);
    links.issue({ href: "/data/a.pdf", roots: ["/data"] });
    expect(links.target(`${FILE_LINK_PATH}${"a".repeat(32)}`)).toBeNull();
    expect(links.target(`${FILE_LINK_PATH}../../etc/passwd`)).toBeNull();
    expect(links.target(FILE_LINK_PATH)).toBeNull();
    expect(links.target("/api/threads/t/messages/m/file")).toBeNull();
  });

  it("ends a link two minutes after it was handed out and forgets it", () => {
    let now = 1_000;
    const links = new FileLinks(() => now);
    const link = links.issue({ href: "/data/a.pdf", roots: ["/data"] });
    now += FILE_LINK_MS - 1;
    expect(links.target(link)).not.toBeNull();
    now += 1;
    expect(links.target(link)).toBeNull();
    expect(links.size).toBe(0);
  });

  it("serves a shared web page as a plain download, whether shown or saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-file-links-"));
    try {
      const stored = join(dir, "4e8d0d3c-51d2-4f43-9a7e-0c1b2d3e4f50.html");
      writeFileSync(stored, "<script>alert(1)</script>");
      for (const shown of [{ preview: true }, { preview: false, downloadName: "page.html" }] as const) {
        const { response, body } = capturedResponse();
        await sendMessageFile(response as unknown as ServerResponse, await openMessageFile(stored, [dir]), shown);
        await once(response, "finish");
        expect(response.headers["content-type"]).toBe("application/octet-stream");
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        expect(body()).toBe("<script>alert(1)</script>");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
