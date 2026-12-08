import { describe, expect, it } from "vitest";
import { newPreviewId, newPreviewSecret } from "../src/ids";
import {
  LOOPBACK_REASON,
  PREVIEW_SCRIPT,
  downstreamHeaders,
  downstreamLocation,
  hostOnlyCookie,
  isNavigation,
  loopbackOnly,
  parsePreviewInput,
  parsePreviewProcess,
  previewCwd,
  previewDomain,
  previewScriptArgs,
  previewScriptEnv,
  previewTarget,
  previewUrl,
  sameOriginCall,
  upstreamHeaders,
  visitorState,
} from "../src/preview-links";

const DOMAIN = "laterdog.page";
const SECRET = "abcdefghijklmnopqrstuvwxyz";
const COMPUTER = "cmp_234567abcdef";

describe("preview hostnames", () => {
  it("reads the secret and the computer from one label under the preview domain", () => {
    expect(previewTarget(`${SECRET}234567abcdef.${DOMAIN}`, DOMAIN)).toEqual({ kind: "link", secret: SECRET, computerId: COMPUTER });
    expect(previewTarget(`${SECRET.toUpperCase()}234567ABCDEF.${DOMAIN.toUpperCase()}.`, DOMAIN)).toEqual({ kind: "link", secret: SECRET, computerId: COMPUTER });
  });

  it("builds the link from the same parts, so a link always reads back to its computer", () => {
    const url = new URL(previewUrl(DOMAIN, SECRET, COMPUTER));
    expect(url.protocol).toBe("https:");
    expect(url.pathname).toBe("/");
    expect(previewTarget(url.hostname, DOMAIN)).toEqual({ kind: "link", secret: SECRET, computerId: COMPUTER });
    expect(url.hostname.split(".")[0]).toHaveLength(38);
  });

  it("treats other names under the preview domain as ended links and leaves every other host alone", () => {
    expect(previewTarget(DOMAIN, DOMAIN)).toEqual({ kind: "unknown" });
    expect(previewTarget(`www.${DOMAIN}`, DOMAIN)).toEqual({ kind: "unknown" });
    expect(previewTarget(`x.${SECRET}234567abcdef.${DOMAIN}`, DOMAIN)).toEqual({ kind: "unknown" });
    expect(previewTarget(`${SECRET}234567abcde1.${DOMAIN}`, DOMAIN)).toEqual({ kind: "unknown" });
    expect(previewTarget(`${SECRET}234567abcdef.evil-${DOMAIN}`, DOMAIN)).toEqual({ kind: "outside" });
    expect(previewTarget("cloud.later.dog", DOMAIN)).toEqual({ kind: "outside" });
    expect(previewTarget(`${SECRET}234567abcdef.${DOMAIN}`, undefined)).toEqual({ kind: "outside" });
  });

  it("is off unless the domain is a plain registrable name", () => {
    expect(previewDomain(undefined)).toBeUndefined();
    expect(previewDomain("")).toBeUndefined();
    expect(previewDomain("localhost")).toBeUndefined();
    expect(previewDomain("*.laterdog.page")).toBeUndefined();
    expect(previewDomain(" LaterDog.Page. ")).toBe(DOMAIN);
  });

  it("mints 130-bit secrets and short ids from the base32 alphabet", () => {
    const secrets = new Set(Array.from({ length: 200 }, () => newPreviewSecret()));
    expect(secrets.size).toBe(200);
    for (const secret of secrets) expect(secret).toMatch(/^[a-z2-7]{26}$/);
    expect(newPreviewId()).toMatch(/^pv_[a-z2-7]{12}$/);
  });
});

describe("what a dog may register", () => {
  it("takes a port, the command that serves it, a folder and a name", () => {
    expect(parsePreviewInput({ port: 5173, command: " npm run dev -- --host 0.0.0.0 ", cwd: "~/arena", name: "Email Arena" })).toEqual({
      ok: true,
      value: { port: 5173, command: "npm run dev -- --host 0.0.0.0", cwd: "/home/dog/arena", name: "Email Arena", start: true },
    });
    expect(parsePreviewInput({ port: 8080, command: "python3 -m http.server 8080", start: false })).toEqual({
      ok: true,
      value: { port: 8080, command: "python3 -m http.server 8080", cwd: "/home/dog", start: false },
    });
  });

  it("refuses the desktop's own ports, privileged and ephemeral ports", () => {
    for (const port of [80, 1023, 5900, 5999, 6080, 9222, 9339, 9399, 32768, 65535, 5173.5, "5173"]) {
      const parsed = parsePreviewInput({ port, command: "x" });
      expect([port, parsed.ok ? "allowed" : parsed.refusal.code]).toEqual([port, "invalid_port"]);
    }
    for (const port of [1024, 3000, 5173, 5899, 6000, 8080, 9221, 9400, 32767]) expect(parsePreviewInput({ port, command: "x" }).ok).toBe(true);
  });

  it("refuses a missing command, a control character in the folder or name, and a non-boolean start", () => {
    expect(parsePreviewInput({ port: 3000 })).toMatchObject({ ok: false, refusal: { code: "invalid_command" } });
    expect(parsePreviewInput({ port: 3000, command: "x".repeat(2001) })).toMatchObject({ ok: false, refusal: { code: "invalid_command" } });
    expect(parsePreviewInput({ port: 3000, command: "x", cwd: "/tmp/\n" })).toMatchObject({ ok: false, refusal: { code: "invalid_cwd" } });
    expect(parsePreviewInput({ port: 3000, command: "x", name: "a\u0007b" })).toMatchObject({ ok: false, refusal: { code: "invalid_name" } });
    expect(parsePreviewInput({ port: 3000, command: "x", start: "yes" })).toMatchObject({ ok: false, refusal: { code: "invalid_start" } });
    expect(parsePreviewInput([])).toMatchObject({ ok: false, refusal: { code: "invalid_body" } });
  });

  it("reads folders relative to the dog's home", () => {
    expect(previewCwd("")).toBe("/home/dog");
    expect(previewCwd("~")).toBe("/home/dog");
    expect(previewCwd("site/dist")).toBe("/home/dog/site/dist");
    expect(previewCwd("/srv/app")).toBe("/srv/app");
  });
});

describe("headers on the way to the page's server", () => {
  const origins = { preview: `https://${SECRET}234567abcdef.${DOMAIN}`, port: 5173 };

  it("look like a visit to localhost on the registered port", () => {
    const headers = upstreamHeaders(new Headers({
      host: `${SECRET}234567abcdef.${DOMAIN}`,
      origin: origins.preview,
      referer: `${origins.preview}/quiz?round=2`,
      accept: "text/html",
    }), origins);
    expect(headers.get("host")).toBeNull();
    expect(headers.get("origin")).toBe("http://localhost:5173");
    expect(headers.get("referer")).toBe("http://localhost:5173/quiz?round=2");
    expect(headers.get("accept")).toBe("text/html");
  });

  it("drop the visitor's address, Cloudflare's own headers and cookies, and hop-by-hop headers", () => {
    const headers = upstreamHeaders(new Headers({
      "cf-connecting-ip": "203.0.113.7",
      "cf-ray": "abc",
      "x-forwarded-for": "203.0.113.7",
      "x-real-ip": "203.0.113.7",
      "true-client-ip": "203.0.113.7",
      forwarded: "for=203.0.113.7",
      connection: "keep-alive",
      cookie: "__cf_bm=x; session=kept; cf_clearance=y; _cfuvid=z",
    }), origins);
    expect([...headers.keys()]).toEqual(["cookie"]);
    expect(headers.get("cookie")).toBe("session=kept");
    expect(upstreamHeaders(new Headers({ cookie: "__cf_bm=x" }), origins).has("cookie")).toBe(false);
  });

  it("keep another site's origin as it was, so the page's server can refuse it", () => {
    expect(upstreamHeaders(new Headers({ origin: "https://elsewhere.example", referer: "https://elsewhere.example/" }), origins).get("origin")).toBe("https://elsewhere.example");
  });

  it("let the runtime make its own WebSocket handshake but keep the page's subprotocol", () => {
    const headers = upstreamHeaders(new Headers({ upgrade: "websocket", "sec-websocket-key": "k", "sec-websocket-version": "13", "sec-websocket-protocol": "vite-hmr", "sec-websocket-extensions": "permessage-deflate" }), origins, { socket: true });
    expect([...headers.entries()]).toEqual([["sec-websocket-protocol", "vite-hmr"], ["upgrade", "websocket"]]);
  });
});

describe("headers on the way back", () => {
  const origins = { preview: `https://${SECRET}234567abcdef.${DOMAIN}`, port: 3000 };

  it("send redirects to localhost back to the link", () => {
    expect(downstreamLocation("http://localhost:3000/login?next=%2F#top", origins)).toBe(`${origins.preview}/login?next=%2F#top`);
    expect(downstreamLocation("http://127.0.0.1:3000/", origins)).toBe(`${origins.preview}/`);
    expect(downstreamLocation("http://[::1]:3000/a", origins)).toBe(`${origins.preview}/a`);
    expect(downstreamLocation("/relative", origins)).toBe("/relative");
    expect(downstreamLocation("http://localhost:4000/", origins)).toBe("http://localhost:4000/");
    expect(downstreamLocation("https://accounts.example/", origins)).toBe("https://accounts.example/");
  });

  it("keep cookies on the link's own host", () => {
    expect(hostOnlyCookie("sid=1; Domain=laterdog.page; Path=/; HttpOnly")).toBe("sid=1; Path=/; HttpOnly");
    expect(hostOnlyCookie("sid=1;domain=.laterdog.page;Secure")).toBe("sid=1;Secure");
    expect(hostOnlyCookie("sid=1; Path=/")).toBe("sid=1; Path=/");
  });

  it("never let a page clear or reach past its own host, never leak the link in a Referer, and keep it out of search", () => {
    const incoming = new Headers({
      location: "http://localhost:3000/next",
      "clear-site-data": '"cookies"',
      "referrer-policy": "unsafe-url",
      "x-robots-tag": "all",
      "content-length": "10",
      "content-type": "text/html",
    });
    incoming.append("set-cookie", "a=1; Domain=laterdog.page");
    incoming.append("set-cookie", "b=2; Path=/");
    const headers = downstreamHeaders(incoming, origins);
    expect(headers.get("location")).toBe(`${origins.preview}/next`);
    expect(headers.has("clear-site-data")).toBe(false);
    expect(headers.has("content-length")).toBe(false);
    expect(headers.get("referrer-policy")).toBe("same-origin");
    expect(headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(headers.getSetCookie()).toEqual(["a=1", "b=2; Path=/"]);
    expect(headers.get("content-type")).toBe("text/html");
  });
});

describe("requests", () => {
  it("know a page visit from a script's request", () => {
    expect(isNavigation(new Request("https://x.example/", { headers: { "sec-fetch-mode": "navigate" } }))).toBe(true);
    expect(isNavigation(new Request("https://x.example/", { headers: { "sec-fetch-mode": "cors", accept: "text/html" } }))).toBe(false);
    expect(isNavigation(new Request("https://x.example/", { headers: { accept: "text/html,application/xhtml+xml" } }))).toBe(true);
    expect(isNavigation(new Request("https://x.example/app.js", { headers: { accept: "*/*" } }))).toBe(false);
    expect(isNavigation(new Request("https://x.example/", { method: "POST", headers: { "sec-fetch-mode": "navigate" } }))).toBe(false);
  });

  it("let only the link's own page ask it to start", () => {
    const origin = "https://a.laterdog.page";
    expect(sameOriginCall(new Request(origin, { method: "POST", headers: { origin, "sec-fetch-site": "same-origin" } }), origin)).toBe(true);
    expect(sameOriginCall(new Request(origin, { method: "POST" }), origin)).toBe(true);
    expect(sameOriginCall(new Request(origin, { method: "POST", headers: { origin: "https://b.laterdog.page" } }), origin)).toBe(false);
    expect(sameOriginCall(new Request(origin, { method: "POST", headers: { "sec-fetch-site": "same-site" } }), origin)).toBe(false);
  });
});

describe("the start script", () => {
  it("is passed its values as arguments and the command in the environment, never spliced into the script", () => {
    const link = { id: "pv_abcdefghijkl", port: 5173, cwd: "/home/dog/my app", command: "npm run dev -- --host 0.0.0.0 '$(rm -rf ~)'" };
    const argv = previewScriptArgs("start", link, 7);
    expect(argv).toEqual(["bash", "-c", PREVIEW_SCRIPT, "laterdog-preview", "start", "pv_abcdefghijkl", "7", "5173", "/home/dog/my app"]);
    expect(PREVIEW_SCRIPT).not.toContain(link.command);
    expect(previewScriptEnv({ HOME: "/home/dog" }, link)).toEqual({ HOME: "/home/dog", PORT: "5173", HOST: "0.0.0.0", LATERDOG_PREVIEW_COMMAND: link.command });
  });

  it("starts the server in its own session, outside the runs that keep a computer awake", () => {
    expect(PREVIEW_SCRIPT).toContain("setsid bash -c");
    expect(PREVIEW_SCRIPT).not.toContain("exec 9>");
    expect(PREVIEW_SCRIPT).not.toContain("runs/.logs");
    expect(PREVIEW_SCRIPT).toContain('kill -TERM -- "-$p"');
  });

  it("reads back what it saw", () => {
    expect(parsePreviewProcess("state started 41\nlisten 00000000:1F90\n")).toEqual({ state: "started", listening: ["00000000:1F90"], log: "" });
    expect(parsePreviewProcess("state exited 1\nlog\nError: Cannot find module 'vite'\n")).toEqual({ state: "exited", exitCode: 1, listening: [], log: "Error: Cannot find module 'vite'\n" });
    expect(parsePreviewProcess("state running 9\nlisten 0100007F:1435\nlog\nVITE ready\nlog\n").log).toBe("VITE ready\nlog\n");
    expect(parsePreviewProcess("").state).toBe("unknown");
  });

  it("tells a server bound to 127.0.0.1 from one the link can reach", () => {
    expect(loopbackOnly(["0100007F:1435"])).toBe(true);
    expect(loopbackOnly(["0100007F:1435", "00000000000000000000000001000000:1435"])).toBe(true);
    expect(loopbackOnly(["0000000000000000FFFF00000100007F:1435"])).toBe(true);
    expect(loopbackOnly(["00000000:1435"])).toBe(false);
    expect(loopbackOnly(["0100007F:1435", "00000000000000000000000000000000:1435"])).toBe(false);
    expect(loopbackOnly([])).toBe(false);
    expect(LOOPBACK_REASON(5173)).toContain("--host 0.0.0.0");
  });
});

describe("what a visitor's page is told", () => {
  it("never shows a visitor the server's log or the dog's reasons", () => {
    expect(visitorState({ state: "failed", reason: "The command stopped with exit code 1.", log: "API_KEY=secret" })).toEqual({ state: "failed" });
    expect(visitorState({ state: "unavailable", reason: "This plan has no hours left." })).toEqual({ state: "unavailable", message: "This plan has no hours left." });
    expect(visitorState({ state: "answering" })).toEqual({ state: "answering" });
  });
});
