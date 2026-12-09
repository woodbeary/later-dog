import { describe, expect, it } from "vitest";
import { FILE_LINK_MS, FILE_LINK_PATH, FileLinks } from "./file-links.ts";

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
});
