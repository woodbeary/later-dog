import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createSiteIconResolver,
  declaredIcons,
  iconPicture,
  isPublicAddress,
  lightSvg,
  siteIconHost,
  siteNamedIn,
  type SiteIconDeps,
} from "./site-icon.ts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fakePng(size: number): Buffer {
  const header = Buffer.alloc(25);
  header.writeUInt32BE(13, 0);
  header.write("IHDR", 4, "ascii");
  header.writeUInt32BE(size, 8);
  header.writeUInt32BE(size, 12);
  return Buffer.concat([PNG_SIGNATURE, header]);
}

function bitmapIco(size: number): Buffer {
  const maskStride = Math.ceil(size / 32) * 4;
  const dib = Buffer.alloc(40 + size * size * 4 + maskStride * size);
  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(size, 4);
  dib.writeInt32LE(size * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  for (let at = 40; at < 40 + size * size * 4; at += 4) {
    dib[at] = 0x20;
    dib[at + 1] = 0x40;
    dib[at + 2] = 0x80;
    dib[at + 3] = 0xff;
  }
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head[6] = size;
  head[7] = size;
  head.writeUInt16LE(32, 12);
  head.writeUInt32LE(dib.length, 14);
  head.writeUInt32LE(22, 18);
  return Buffer.concat([head, dib]);
}

type Page = { status?: number; type?: string; body?: string | Buffer; location?: string };

function web(pages: Record<string, Page>, addresses: Record<string, string[]> = {}, dir?: string) {
  const asked: string[] = [];
  const deps: SiteIconDeps = {
    async fetch(url) {
      asked.push(url.href);
      const page = pages[url.href];
      if (!page) return new Response("missing", { status: 404, headers: { "content-type": "text/html" } });
      const headers: Record<string, string> = { "content-type": page.type ?? "text/html" };
      if (page.location) headers.location = page.location;
      return new Response(page.body === undefined ? null : new Uint8Array(Buffer.from(page.body)), { status: page.status ?? 200, headers });
    },
    async addresses(host) {
      return addresses[host] ?? ["93.184.215.14"];
    },
    now: () => Date.UTC(2026, 11, 6, 12),
    ...(dir ? { cacheDir: dir } : {}),
  };
  return { deps, asked };
}

describe("site icon hosts", () => {
  it("reads a host from a host, an address or a link", () => {
    expect(siteIconHost("GitHub.com")).toBe("github.com");
    expect(siteIconHost("https://www.github.com/login/device")).toBe("github.com");
    expect(siteIconHost("console.x.ai/team/keys")).toBe("console.x.ai");
  });

  it("refuses addresses, local names and reserved names", () => {
    for (const bad of ["127.0.0.1", "http://[::1]/", "localhost", "printer.local", "login.errands.example", "intranet", "", "a b.com", "foo.test"]) {
      expect(siteIconHost(bad)).toBeNull();
    }
  });

  it("finds the site a step names, never one inside an email address or a file name", () => {
    expect(siteNamedIn("Solve the puzzle on example.com")).toBe("example.com");
    expect(siteNamedIn("Sign in to https://dash.cloudflare.com/login, then hand it back")).toBe("dash.cloudflare.com");
    expect(siteNamedIn("Sign in to Cloudflare (owner@example.com), then hand it back")).toBeNull();
    expect(siteNamedIn("Open README.md and node.js")).toBeNull();
    expect(siteNamedIn("Sign in to the trailer booking site")).toBeNull();
  });
});

describe("public addresses", () => {
  it("lets only public internet addresses through", () => {
    for (const open of ["93.184.215.14", "8.8.8.8", "2606:4700::6810:84e5"]) expect(isPublicAddress(open)).toBe(true);
    for (const closed of ["10.1.2.3", "172.20.0.1", "192.168.1.208", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "2001:db8::1", "not-an-ip"]) {
      expect(isPublicAddress(closed)).toBe(false);
    }
  });
});

describe("icon pictures", () => {
  it("reads sizes from the picture itself and turns a bitmap favicon into a PNG", () => {
    expect(iconPicture(fakePng(180))).toMatchObject({ mime: "image/png", size: 180 });
    const converted = iconPicture(bitmapIco(32));
    expect(converted).toMatchObject({ mime: "image/png", size: 32 });
    expect(converted!.body.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(iconPicture(Buffer.from("<html>not an icon</html>"))).toBeNull();
  });

  it("keeps a vector icon's light look and refuses scripted ones", () => {
    const svg = "<?xml version=\"1.0\"?><svg xmlns=\"http://www.w3.org/2000/svg\"><style>path{fill:#000}@media (prefers-color-scheme: dark){path{fill:#fff}}</style><path d=\"M0 0h1v1z\"/></svg>";
    expect(lightSvg(svg)).not.toContain("prefers-color-scheme");
    expect(lightSvg(svg)!.startsWith("<svg")).toBe(true);
    expect(lightSvg("<svg><script>alert(1)</script></svg>")).toBeNull();
  });

  it("ranks a large touch icon ahead of small favicons", () => {
    const found = declaredIcons(
      "<link rel=\"icon\" href=\"/favicon-32.png\" sizes=\"32x32\"><link rel=\"apple-touch-icon\" href=\"/touch.png\"><link rel=\"icon\" href=\"/mark.svg\" type=\"image/svg+xml\">",
      new URL("https://site.com/"),
    );
    expect(found.map((candidate) => [candidate.url.pathname, candidate.kind])).toEqual([
      ["/touch.png", "full"],
      ["/mark.svg", "mark"],
      ["/favicon-32.png", "mark"],
    ]);
  });
});

describe("site icon resolver", () => {
  it("uses the site's own touch icon", async () => {
    const { deps } = web({
      "https://site.com/": { body: "<head><link rel=\"apple-touch-icon\" href=\"/touch.png\"></head>" },
      "https://site.com/touch.png": { type: "image/png", body: fakePng(180) },
    });
    const icon = await createSiteIconResolver(deps).forHost("https://www.site.com/login");
    expect(icon).toMatchObject({ kind: "full", size: 180 });
    expect(icon!.src.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("falls back to the favicon, converted to a PNG", async () => {
    const { deps } = web({
      "https://plain.com/": { body: "<head><title>Plain</title></head>" },
      "https://plain.com/favicon.ico": { type: "image/x-icon", body: bitmapIco(32) },
    });
    expect(await createSiteIconResolver(deps).forHost("plain.com")).toMatchObject({ kind: "mark", size: 32 });
  });

  it("takes the icon of a site the page passed through on its way to a sign-in page", async () => {
    const { deps } = web({
      "https://mail.com/": { status: 301, location: "https://inbox.mail-host.com/" },
      "https://inbox.mail-host.com/": { status: 302, location: "https://accounts.sign-in.com/" },
      "https://accounts.sign-in.com/": { body: "<link rel=\"icon\" href=\"/other.png\" sizes=\"192x192\">" },
      "https://inbox.mail-host.com/favicon.ico": { type: "image/x-icon", body: fakePng(256) },
    });
    expect(await createSiteIconResolver(deps).forHost("mail.com")).toMatchObject({ kind: "mark", size: 256 });
  });

  it("never reaches a host on a private network, directly or through a redirect", async () => {
    const direct = web({ "https://inside.com/": { body: "" } }, { "inside.com": ["10.0.0.5"] });
    expect(await createSiteIconResolver(direct.deps).forHost("inside.com")).toBeNull();
    expect(direct.asked.filter((url) => url.includes("inside.com"))).toEqual([]);
    const bounced = web(
      { "https://outside.com/": { status: 302, location: "https://metadata.cloud.com/" } },
      { "metadata.cloud.com": ["169.254.169.254"] },
    );
    await createSiteIconResolver(bounced.deps).forHost("outside.com");
    expect(bounced.asked.some((url) => url.includes("metadata.cloud.com"))).toBe(false);
  });

  it("asks the web once and keeps the answer, found or not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "site-icons-"));
    const first = web({
      "https://kept.com/": { body: "<link rel=\"apple-touch-icon\" href=\"/t.png\">" },
      "https://kept.com/t.png": { type: "image/png", body: fakePng(180) },
    }, {}, dir);
    const resolver = createSiteIconResolver(first.deps);
    await resolver.forHost("kept.com");
    await resolver.forHost("kept.com");
    await resolver.forHost("nothing-here.com");
    const asked = first.asked.length;
    await resolver.forHost("nothing-here.com");
    expect(first.asked.length).toBe(asked);
    const later = web({}, {}, dir);
    expect(await createSiteIconResolver(later.deps).forHost("kept.com")).toMatchObject({ kind: "full", size: 180 });
    expect(later.asked).toEqual([]);
  });

  it("reads a logo address as a mark", async () => {
    const { deps } = web({
      "https://logos.vendor.com/api/mail": { type: "image/svg+xml", body: "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><path d=\"M0 0h10v10z\"/></svg>" },
    });
    const icon = await createSiteIconResolver(deps).forImage("https://logos.vendor.com/api/mail");
    expect(icon).toMatchObject({ kind: "mark", size: 512 });
    expect(icon!.src.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(await createSiteIconResolver(deps).forImage("http://logos.vendor.com/api/mail")).toBeNull();
  });
});
