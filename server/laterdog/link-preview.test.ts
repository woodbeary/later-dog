import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { LookupAddress } from "node:dns";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILED_FRESH_MS, FOUND_FRESH_MS, KEPT_MAX, LinkPreviews, MISSED_FRESH_MS, pageMeta, type FetchedPage } from "./link-preview.ts";

const PAGE = `<!doctype html><html><head>
<title>Fallback title</title>
<meta property="og:title" content="Blue Bottle &amp; Friends">
<meta name="description" content="Coffee in Oakland">
<meta property="og:image" content="/images/cup.jpg">
<meta property="og:site_name" content='Blue Bottle'>
</head><body>ignored</body></html>`;

const publicHost = async (): Promise<LookupAddress[]> => [{ address: "93.184.216.34", family: 4 }];

describe("page metadata", () => {
  it("reads the title, description, picture and site from the page head", () => {
    expect(pageMeta(PAGE, new URL("https://bluebottlecoffee.com/cafes"))).toEqual({
      title: "Blue Bottle & Friends", description: "Coffee in Oakland", image: "https://bluebottlecoffee.com/images/cup.jpg", site: "Blue Bottle",
    });
  });

  it("falls back to the page title, drops pictures that aren't https, and needs a title", () => {
    expect(pageMeta('<head><title> Plain &#8212; page </title><meta property="og:image" content="http://x.example/a.png"></head>', new URL("https://x.example/")))
      .toEqual({ title: "Plain — page" });
    expect(pageMeta("<head><meta name=description content=nothing></head>", new URL("https://x.example/"))).toBeNull();
  });
});

describe("LinkPreviews", () => {
  const html = (body: string): FetchedPage => ({ status: 200, contentType: "text/html; charset=utf-8", body });

  it("fetches a public page once, and asks again only once its answer is old: a preview after a month, a miss after a day, a failure after two minutes", async () => {
    const pages: Record<string, FetchedPage> = {
      "https://bluebottlecoffee.com/cafes": html(PAGE),
      "https://plain.example/notes": html("<head><meta name=description content=nothing></head>"),
      "https://busy.example/": { status: 503, body: "" },
    };
    const fetchPage = vi.fn(async (url: URL) => pages[url.toString()]!);
    let now = 0;
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage, now: () => now });
    const asks = (url: string) => fetchPage.mock.calls.filter(([asked]) => String(asked) === url).length;
    expect(await previews.preview("https://bluebottlecoffee.com/cafes")).toMatchObject({ url: "https://bluebottlecoffee.com/cafes", title: "Blue Bottle & Friends" });
    expect(await previews.preview("https://bluebottlecoffee.com/cafes#again")).toMatchObject({ title: "Blue Bottle & Friends" });
    expect(await previews.preview("https://plain.example/notes")).toBeNull();
    expect(await previews.preview("https://busy.example/")).toBeNull();
    expect([asks("https://bluebottlecoffee.com/cafes"), asks("https://plain.example/notes"), asks("https://busy.example/")]).toEqual([1, 1, 1]);
    now = FAILED_FRESH_MS + 1;
    await Promise.all(["https://bluebottlecoffee.com/cafes", "https://plain.example/notes", "https://busy.example/"].map((url) => previews.preview(url)));
    expect([asks("https://bluebottlecoffee.com/cafes"), asks("https://plain.example/notes"), asks("https://busy.example/")]).toEqual([1, 1, 2]);
    now = MISSED_FRESH_MS + 1;
    await previews.preview("https://plain.example/notes");
    await previews.preview("https://bluebottlecoffee.com/cafes");
    expect([asks("https://bluebottlecoffee.com/cafes"), asks("https://plain.example/notes")]).toEqual([1, 2]);
    now = FOUND_FRESH_MS + 1;
    await previews.preview("https://bluebottlecoffee.com/cafes");
    expect(asks("https://bluebottlecoffee.com/cafes")).toBe(2);
  });

  it("reads a page once however many ask at the same time", async () => {
    let finish: (page: FetchedPage) => void = () => undefined;
    const fetchPage = vi.fn(() => new Promise<FetchedPage>((done) => { finish = done; }));
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage });
    const both = Promise.all([previews.preview("https://bluebottlecoffee.com/cafes"), previews.warm("See https://bluebottlecoffee.com/cafes")]);
    await vi.waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    finish(html(PAGE));
    expect(await both).toEqual([expect.objectContaining({ title: "Blue Bottle & Friends" }), true]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("never connects to a name that resolves to a private address", async () => {
    const fetchPage = vi.fn(async () => html(PAGE));
    const lookup = async (): Promise<LookupAddress[]> => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }];
    expect(await new LinkPreviews({ lookup, fetchPage }).preview("https://rebinding.example/")).toBeNull();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("follows https redirects, checking each new address, and stops at anything else", async () => {
    const pages: Record<string, FetchedPage> = {
      "https://short.example/a": { status: 301, location: "https://long.example/article", body: "" },
      "https://long.example/article": html(PAGE),
      "https://short.example/b": { status: 302, location: "http://long.example/article", body: "" },
      "https://short.example/c": { status: 302, location: "https://inside.example/", body: "" },
    };
    const fetchPage = vi.fn(async (url: URL) => pages[url.toString()] ?? { status: 404, body: "" });
    const lookup = async (host: string): Promise<LookupAddress[]> => [{ address: host === "inside.example" ? "192.168.1.2" : "93.184.216.34", family: 4 }];
    const previews = new LinkPreviews({ lookup, fetchPage });
    expect(await previews.preview("https://short.example/a")).toMatchObject({ url: "https://short.example/a", title: "Blue Bottle & Friends" });
    expect(await previews.preview("https://short.example/b")).toBeNull();
    expect(await previews.preview("https://short.example/c")).toBeNull();
    expect(fetchPage.mock.calls.map(([url]) => String(url))).not.toContain("https://inside.example/");
  });

  it("answers nothing for pages that fail or aren't web pages", async () => {
    const fetchPage = vi.fn(async (url: URL) => url.pathname === "/pdf" ? { status: 200, contentType: "application/pdf", body: "" } : { status: 500, body: "" });
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage });
    expect(await previews.preview("https://files.example/pdf")).toBeNull();
    expect(await previews.preview("https://files.example/broken")).toBeNull();
  });
});

describe("what the home says a reply's links show", () => {
  const html = (body: string): FetchedPage => ({ status: 200, contentType: "text/html; charset=utf-8", body });
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const keptFile = () => {
    const dir = mkdtempSync(join(tmpdir(), "link-previews-"));
    dirs.push(dir);
    return join(dir, "link-previews.json");
  };
  const pages: Record<string, FetchedPage> = {
    "https://bluebottlecoffee.com/cafes": html(PAGE),
    "https://plain.example/notes": html("<head></head>"),
    "https://busy.example/": { status: 503, body: "" },
  };

  it("answers from what it already knows, keyed as the reply writes each link, and says nothing of links it has not read or could not reach", async () => {
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage: async (url) => pages[url.toString()]! });
    const text = "Coffee at https://bluebottlecoffee.com/cafes#oakland, notes at https://plain.example/notes.";
    expect(previews.answers(text)).toBeUndefined();
    expect(previews.answers("no links here")).toBeUndefined();
    await previews.preview("https://bluebottlecoffee.com/cafes");
    expect(previews.answers(text)).toEqual({ "https://bluebottlecoffee.com/cafes#oakland": expect.objectContaining({ title: "Blue Bottle & Friends" }) });
    await previews.preview("https://plain.example/notes");
    expect(previews.answers(text)).toEqual({ "https://bluebottlecoffee.com/cafes#oakland": expect.objectContaining({ title: "Blue Bottle & Friends" }), "https://plain.example/notes": null });
    await previews.preview("https://busy.example/");
    expect(previews.answers("Try https://busy.example/")).toBeUndefined();
  });

  it("reads a reply's links ahead of anyone asking, says when an answer landed, and reads nothing twice", async () => {
    const fetchPage = vi.fn(async (url: URL) => pages[url.toString()]!);
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage });
    expect(await previews.warm("https://bluebottlecoffee.com/cafes and https://plain.example/notes")).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(await previews.warm("again https://bluebottlecoffee.com/cafes and https://plain.example/notes")).toBe(false);
    expect(await previews.warm("https://busy.example/ is down")).toBe(false);
    expect(await previews.warm("no links")).toBe(false);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it("keeps what it learned past a restart, and starts over from a file it cannot read", async () => {
    const file = keptFile();
    const first = new LinkPreviews({ lookup: publicHost, fetchPage: async (url) => pages[url.toString()]!, file, saveDelayMs: 0 });
    await first.warm("https://bluebottlecoffee.com/cafes https://plain.example/notes");
    await first.warm("https://busy.example/");
    await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8")).answers).toHaveLength(2));
    const fetchPage = vi.fn(async (url: URL) => pages[url.toString()]!);
    const restarted = new LinkPreviews({ lookup: publicHost, fetchPage, file });
    expect(restarted.answers("https://bluebottlecoffee.com/cafes https://plain.example/notes")).toEqual({
      "https://bluebottlecoffee.com/cafes": expect.objectContaining({ title: "Blue Bottle & Friends", site: "Blue Bottle" }),
      "https://plain.example/notes": null,
    });
    expect(restarted.answers("https://busy.example/")).toBeUndefined();
    expect(fetchPage).not.toHaveBeenCalled();
    writeFileSync(file, "{not json");
    expect(new LinkPreviews({ lookup: publicHost, fetchPage, file }).answers("https://bluebottlecoffee.com/cafes")).toBeUndefined();
  });

  it("keeps a page's old preview when looking it up again fails, and tries again two minutes later", async () => {
    let now = 0;
    let down = false;
    const fetchPage = vi.fn(async (url: URL) => down ? { status: 502, body: "" } : pages[url.toString()]!);
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage, now: () => now });
    await previews.preview("https://bluebottlecoffee.com/cafes");
    now = FOUND_FRESH_MS + 1;
    down = true;
    expect(await previews.preview("https://bluebottlecoffee.com/cafes")).toMatchObject({ title: "Blue Bottle & Friends" });
    expect(previews.answers("https://bluebottlecoffee.com/cafes")).toEqual({ "https://bluebottlecoffee.com/cafes": expect.objectContaining({ title: "Blue Bottle & Friends" }) });
    await previews.preview("https://bluebottlecoffee.com/cafes");
    expect(fetchPage).toHaveBeenCalledTimes(2);
    now += FAILED_FRESH_MS + 1;
    await previews.preview("https://bluebottlecoffee.com/cafes");
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it("keeps at most a set number of pages, letting go of the one used longest ago", async () => {
    let now = 0;
    const previews = new LinkPreviews({ lookup: publicHost, fetchPage: async (url) => html(`<head><title>${url.pathname}</title></head>`), now: () => now });
    for (let index = 0; index < KEPT_MAX; index++) {
      now += 1;
      await previews.preview(`https://many.example/${index}`);
    }
    now += 1;
    expect(previews.answers("https://many.example/0")).toEqual({ "https://many.example/0": expect.objectContaining({ title: "/0" }) });
    now += 1;
    await previews.preview("https://many.example/one-more");
    expect(previews.answers("https://many.example/0")).toBeDefined();
    expect(previews.answers("https://many.example/1")).toBeUndefined();
  });
});
