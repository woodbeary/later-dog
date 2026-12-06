import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { SiteIcon } from "../laterdog/site-icon.ts";
import { createSiteIconRoutes, SITE_ICON_PATH, type SiteIconApp } from "./site-icon.ts";
import { PASS, type RouteContext } from "./table.ts";

const ICON: SiteIcon = { src: "data:image/png;base64,AAAA", kind: "full", size: 180 };
const LOGO: SiteIcon = { src: "data:image/svg+xml;base64,AAAA", kind: "mark", size: 512 };

const APPS: Record<string, SiteIconApp> = {
  mail: { logo: "https://logos.vendor.com/api/mail", domain: null },
  notes: { logo: null, domain: "notes.com" },
  broken: { logo: "https://logos.vendor.com/api/broken", domain: "www.broken.com" },
};

function call(path: string, method = "GET") {
  const asked: string[] = [];
  const headers: Record<string, string> = {};
  const answer: { status?: number; body?: unknown } = {};
  const route = createSiteIconRoutes({
    icons: {
      async forHost(host) {
        asked.push(`host ${host}`);
        return host === "missing.com" ? null : ICON;
      },
      async forImage(url) {
        asked.push(`image ${url}`);
        return url.endsWith("/mail") ? LOGO : null;
      },
    },
    async app(slug) {
      asked.push(`app ${slug}`);
      if (slug === "down") throw new Error("catalog unavailable");
      return APPS[slug] ?? null;
    },
  });
  const url = new URL(path, "http://home.test");
  const ctx = {
    req: {} as IncomingMessage,
    res: { setHeader: (name: string, value: string) => { headers[name] = value; } } as unknown as ServerResponse,
    url,
    path: url.pathname,
    method,
    auth: { kind: "loopback", scopes: ["admin", "client"] },
    json: (_res: ServerResponse, status: number, body: unknown) => {
      answer.status = status;
      answer.body = body;
    },
    readBody: async () => ({}),
  } as unknown as RouteContext;
  return { run: () => route(ctx), asked, headers, answer };
}

describe("site icon route", () => {
  it("answers with the icon of the host it is asked about and lets the client keep it a day", async () => {
    const request = call(`${SITE_ICON_PATH}?host=${encodeURIComponent("https://www.GitHub.com/login")}`);
    await request.run();
    expect(request.asked).toEqual(["host github.com"]);
    expect(request.answer).toEqual({ status: 200, body: { icon: ICON } });
    expect(request.headers["cache-control"]).toBe("private, max-age=86400");
  });

  it("keeps a missing icon only briefly", async () => {
    const request = call(`${SITE_ICON_PATH}?host=missing.com`);
    await request.run();
    expect(request.answer.body).toEqual({ icon: null });
    expect(request.headers["cache-control"]).toBe("private, max-age=600");
  });

  it("shows an app by its logo, then by its site", async () => {
    const mail = call(`${SITE_ICON_PATH}?app=Mail`);
    await mail.run();
    expect(mail.asked).toEqual(["app mail", "image https://logos.vendor.com/api/mail"]);
    expect(mail.answer.body).toEqual({ icon: LOGO });
    const notes = call(`${SITE_ICON_PATH}?app=notes`);
    await notes.run();
    expect(notes.asked).toEqual(["app notes", "host notes.com"]);
    const broken = call(`${SITE_ICON_PATH}?app=broken`);
    await broken.run();
    expect(broken.asked).toEqual(["app broken", "image https://logos.vendor.com/api/broken", "host broken.com"]);
    expect(broken.answer.body).toEqual({ icon: ICON });
  });

  it("answers no icon for an unknown app, an unreadable catalog or a malformed name", async () => {
    for (const slug of ["unknown", "down", "../etc", "a b"]) {
      const request = call(`${SITE_ICON_PATH}?app=${encodeURIComponent(slug)}`);
      await request.run();
      expect(request.answer).toEqual({ status: 200, body: { icon: null } });
    }
  });

  it("asks nobody about a local or malformed host", async () => {
    const request = call(`${SITE_ICON_PATH}?host=localhost`);
    await request.run();
    expect(request.asked).toEqual([]);
    expect(request.answer.body).toEqual({ icon: null });
  });

  it("leaves other paths and methods alone", async () => {
    expect(await call("/api/other").run()).toBe(PASS);
    const post = call(SITE_ICON_PATH, "POST");
    await post.run();
    expect(post.answer.status).toBe(405);
  });
});
