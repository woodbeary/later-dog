import { afterEach, describe, expect, it, vi } from "vitest";
import { MINUTE } from "../src/idle";
import { PREVIEW_SCRIPT, PREVIEW_START_GRACE_MS, PREVIEW_START_PATH, previewTarget } from "../src/preview-links";
import { route } from "../src/routes";
import { FakeSocket } from "./fake-socket";
import { IP, OWNER_KEY, type World, apiRequest, body, siteverify, startTrial, trialKey, world } from "./fakes";

class QuietSocket extends FakeSocket {
  override accept(): void {}
}

const withoutNonces = (html: string) => html.replace(/[0-9a-f]{32}/g, "");

const visitors = vi.hoisted(() => [] as Array<{ socket: unknown; protocol: string | null }>);

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

vi.mock("../src/preview-socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/preview-socket")>();
  const { FakeSocket: Socket } = await import("./fake-socket");
  return {
    ...actual,
    acceptVisitorSocket: (protocol: string | null) => {
      const socket = new Socket(undefined);
      visitors.push({ socket, protocol });
      return { browser: socket, response: new Response(null, { status: 200, headers: { "x-upgraded": protocol ?? "" } }) };
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  visitors.length = 0;
});

const DOMAIN = "laterdog.page";
const PORT = 5173;
const isPreviewScript = (cmd: string[]) => cmd.includes(PREVIEW_SCRIPT);
const modeOf = (cmd: string[]) => cmd[cmd.indexOf("laterdog-preview") + 1];

async function running(w: World): Promise<string> {
  const id = (await body(await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: {} })))).computer.id;
  await w.advance(MINUTE);
  expect((await state(w, id)).state).toBe("running");
  return id;
}

async function state(w: World, id: string) {
  return (await body(await w.fetch(apiRequest("GET", `/v1/computers/${id}`, OWNER_KEY)))).computer;
}

async function open(w: World, id: string, input: Record<string, unknown> = {}) {
  return w.fetch(apiRequest("POST", `/v1/computers/${id}/previews`, OWNER_KEY, { body: { port: PORT, command: "npm run dev -- --host 0.0.0.0", cwd: "~/arena", name: "Email Arena", ...input } }));
}

function visit(url: string, init: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Request {
  const target = new URL(init.path ?? "/", url);
  return new Request(target, {
    method: init.method ?? "GET",
    headers: { "sec-fetch-mode": "navigate", accept: "text/html", "cf-connecting-ip": IP, ...init.headers },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

function startCall(url: string, asked: Record<string, unknown> = {}, headers: Record<string, string> = {}): Request {
  const origin = new URL(url).origin;
  return visit(url, { method: "POST", path: PREVIEW_START_PATH, headers: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin", origin, "content-type": "application/json", ...headers }, body: JSON.stringify(asked) });
}

function serve(w: World, id: string, handler: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response("<h1>Email Arena</h1>", { headers: { "content-type": "text/html" } })) {
  w.containers.get(id)!.servers.set(PORT, handler);
}

function scriptSays(w: World, id: string, answer: (mode: string, cmd: string[]) => string) {
  const calls: string[] = [];
  w.containers.get(id)!.reply = (cmd) => {
    if (!isPreviewScript(cmd)) return undefined;
    calls.push(modeOf(cmd)!);
    return { stdout: answer(modeOf(cmd)!, cmd) };
  };
  return calls;
}

describe("preview link routes", () => {
  it("list and open on the computer, and close one link by its id", () => {
    expect(route("GET", "/v1/computers/cmp_abcdefghjkmn/previews")).toEqual({ kind: "computer", op: "listPreviews", id: "cmp_abcdefghjkmn" });
    expect(route("POST", "/v1/computers/cmp_abcdefghjkmn/previews")).toEqual({ kind: "computer", op: "openPreview", id: "cmp_abcdefghjkmn" });
    expect(route("DELETE", "/v1/computers/cmp_abcdefghjkmn/previews/pv_abcdefghjkmn")).toEqual({ kind: "computer", op: "closePreview", id: "cmp_abcdefghjkmn", preview: "pv_abcdefghjkmn" });
    expect(route("GET", "/v1/computers/cmp_abcdefghjkmn/previews/pv_abcdefghjkmn")).toEqual({ kind: "method_not_allowed", allow: ["DELETE"] });
    expect(route("DELETE", "/v1/computers/cmp_abcdefghjkmn/previews/nope")).toEqual({ kind: "not_found", api: true });
  });
});

describe("opening a fixed link", () => {
  it("is off until the service has a preview domain", async () => {
    const w = await world();
    const id = await running(w);
    const response = await open(w, id);
    expect(response.status).toBe(503);
    expect((await body(response)).error.code).toBe("previews_off");
  });

  it("gives the same link for the same port, starting nothing when the server already answers", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    serve(w, id);
    const calls = scriptSays(w, id, () => "state none\n");
    const first = await open(w, id);
    expect(first.status).toBe(201);
    const { preview } = await body(first);
    expect(preview).toMatchObject({ port: PORT, name: "Email Arena", cwd: "/home/dog/arena", serving: { state: "answering" } });
    const target = previewTarget(new URL(preview.url).hostname, DOMAIN);
    expect(target).toMatchObject({ kind: "link", computerId: id });
    const again = await open(w, id, { name: "Email Arena 2" });
    expect(again.status).toBe(200);
    expect((await body(again)).preview).toMatchObject({ id: preview.id, url: preview.url, name: "Email Arena 2" });
    expect(calls).toEqual([]);
    const listed = (await body(await w.fetch(apiRequest("GET", `/v1/computers/${id}/previews`, OWNER_KEY)))).previews;
    expect(listed).toEqual([expect.objectContaining({ id: preview.id, url: preview.url, serving: { state: "answering" } })]);
  });

  it("starts the registered command, without the lock that keeps a computer awake, and says when it answers", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    const calls = scriptSays(w, id, () => {
      serve(w, id);
      return "state started 41\n";
    });
    const { preview } = await body(await open(w, id));
    expect(preview.serving).toEqual({ state: "answering" });
    expect(calls).toEqual(["retry"]);
    const ran = w.containers.get(id)!.execs.find((exec) => isPreviewScript(exec.cmd))!;
    expect(ran.options?.env).toMatchObject({ PORT: String(PORT), HOST: "0.0.0.0", LATERDOG_PREVIEW_COMMAND: "npm run dev -- --host 0.0.0.0" });
    expect(ran.options?.user).toBe("1000:1000");
    expect(ran.cmd.at(-1)).toBe("/home/dog/arena");
    expect(preview.lastStart).toMatchObject({ outcome: "answering" });
  });

  it("tells the dog why the server did not start, with the end of its output", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    scriptSays(w, id, () => "state exited 1\nlog\nError: Cannot find module 'vite'\n");
    const { preview } = await body(await open(w, id));
    expect(preview.serving).toEqual({ state: "failed", reason: "The command stopped with exit code 1.", log: "Error: Cannot find module 'vite'" });
    expect(preview.lastStart).toMatchObject({ outcome: "failed", reason: "The command stopped with exit code 1." });
  });

  it("says plainly when the server listens on 127.0.0.1 only", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    scriptSays(w, id, () => "state running 41\nlisten 0100007F:1435\n");
    const { preview } = await body(await open(w, id));
    expect(preview.serving.state).toBe("failed");
    expect(preview.serving.reason).toContain("listens on 127.0.0.1 only");
  });

  it("restarts its own server when the dog changes the command", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    serve(w, id);
    await open(w, id);
    const calls = scriptSays(w, id, () => "state started 52\n");
    await open(w, id, { command: "npm run dev -- --host 0.0.0.0 --port 5173" });
    expect(calls[0]).toBe("restart");
  });

  it("registers without starting anything when asked not to start", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    const calls = scriptSays(w, id, () => "state none\n");
    const { preview } = await body(await open(w, id, { start: false }));
    expect(preview.serving).toEqual({ state: "stopped" });
    expect(calls).toEqual(["check"]);
  });

  it("is refused on a free trial and keeps at most ten links per computer", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    siteverify();
    const key = trialKey("p");
    await startTrial(w, key);
    const trialComputer = (await body(await w.fetch(apiRequest("POST", "/v1/computers", key, { body: {} })))).computer.id;
    const refused = await w.fetch(apiRequest("POST", `/v1/computers/${trialComputer}/previews`, key, { body: { port: PORT, command: "x" } }));
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.code).toBe("previews_not_in_trial");

    const id = await running(w);
    serve(w, id);
    for (let port = 3000; port < 3010; port++) {
      w.containers.get(id)!.servers.set(port, () => new Response("ok"));
      expect((await open(w, id, { port })).status).toBe(201);
    }
    const eleventh = await open(w, id, { port: 3010 });
    expect(eleventh.status).toBe(409);
    expect((await body(eleventh)).error.code).toBe("too_many_previews");
  });
});

describe("visiting a fixed link", () => {
  async function linked(w: World): Promise<{ id: string; url: string; previewId: string }> {
    const id = await running(w);
    serve(w, id);
    const { preview } = await body(await open(w, id));
    return { id, url: preview.url, previewId: preview.id };
  }

  it("shows the page, as if visited on localhost, with cookies kept to the link and redirects sent back to it", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { id, url } = await linked(w);
    const seen: Array<{ url: string; headers: Headers }> = [];
    serve(w, id, (target, init) => {
      seen.push({ url: target, headers: new Headers(init.headers) });
      const headers = new Headers({ location: `http://localhost:${PORT}/round/2`, "clear-site-data": '"cookies"' });
      headers.append("set-cookie", `seat=7; Domain=${DOMAIN}; Path=/`);
      return new Response(null, { status: 302, headers });
    });
    const response = await w.fetch(visit(url, { path: "/quiz?x=1", headers: { cookie: "__cf_bm=a; seat=6", referer: `${new URL(url).origin}/` } }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${new URL(url).origin}/round/2`);
    expect(response.headers.getSetCookie()).toEqual(["seat=7; Path=/"]);
    expect(response.headers.has("clear-site-data")).toBe(false);
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(seen[0]!.url).toBe(`http://localhost:${PORT}/quiz?x=1`);
    expect(seen[0]!.headers.get("cookie")).toBe("seat=6");
    expect(seen[0]!.headers.get("referer")).toBe(`http://localhost:${PORT}/`);
    expect(seen[0]!.headers.has("cf-connecting-ip")).toBe(false);
  });

  it("sends a page's own /v1 paths to the page, never to the computers API", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { id, url } = await linked(w);
    const paths: string[] = [];
    serve(w, id, (target) => {
      paths.push(new URL(target).pathname);
      return Response.json({ mine: true });
    });
    const response = await w.fetch(visit(url, { path: "/v1/computers", headers: { "sec-fetch-mode": "cors", accept: "application/json", authorization: `Bearer ${OWNER_KEY}` } }));
    expect(await body(response)).toEqual({ mine: true });
    expect(paths).toEqual(["/v1/computers"]);
  });

  it("answers an unknown link and a closed link the same way, and stops the server the link started", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { id, url, previewId } = await linked(w);
    const target = previewTarget(new URL(url).hostname, DOMAIN) as { secret: string };
    const guessed = url.replace(target.secret, "a".repeat(26));
    const unknown = await w.fetch(visit(guessed));
    expect(unknown.status).toBe(404);
    const unknownText = await unknown.text();
    expect(unknownText).toContain("This link has ended");
    const calls = scriptSays(w, id, () => "state none\n");
    const closed = await w.fetch(apiRequest("DELETE", `/v1/computers/${id}/previews/${previewId}`, OWNER_KEY));
    expect(await body(closed)).toEqual({ closed: true });
    expect(calls).toEqual(["stop"]);
    const after = await w.fetch(visit(url));
    expect(after.status).toBe(404);
    expect(withoutNonces(await after.text())).toBe(withoutNonces(unknownText));
    const script = await w.fetch(visit(url, { path: "/app.js", headers: { "sec-fetch-mode": "no-cors", accept: "*/*" } }));
    expect(script.status).toBe(404);
    expect(await body(script)).toMatchObject({ state: "ended" });
  });

  it("shows a calm Starting page while the computer sleeps, and its page wakes the computer and starts the server", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { id, url } = await linked(w);
    await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY));
    expect((await state(w, id)).state).toBe("sleeping");
    w.containers.get(id)!.servers.delete(PORT);

    const page = await w.fetch(visit(url, { path: "/quiz" }));
    expect(page.status).toBe(503);
    expect(page.headers.get("retry-after")).toBe("5");
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    const html = await page.text();
    expect(html).toContain("Email Arena");
    expect(html).toContain(PREVIEW_START_PATH);
    expect((await state(w, id)).state).toBe("sleeping");

    const asset = await w.fetch(visit(url, { path: "/app.js", headers: { "sec-fetch-mode": "no-cors", accept: "*/*" } }));
    expect(asset.status).toBe(503);
    expect((await state(w, id)).state).toBe("sleeping");

    const polled = await w.fetch(startCall(url, { wake: false }));
    expect(await body(polled)).toMatchObject({ state: "asleep" });
    expect((await state(w, id)).state).toBe("sleeping");

    const woke = await w.fetch(startCall(url, { wake: true }));
    expect(await body(woke)).toEqual({ state: "waking" });
    expect((await state(w, id)).state).toBe("starting");
    await w.advance(MINUTE);
    expect((await state(w, id)).state).toBe("running");

    scriptSays(w, id, () => "state started 77\n");
    expect(await body(await w.fetch(startCall(url)))).toEqual({ state: "starting" });
    serve(w, id);
    expect(await body(await w.fetch(startCall(url)))).toEqual({ state: "answering" });
    const shown = await w.fetch(visit(url, { path: "/quiz" }));
    expect(shown.status).toBe(200);
    expect(await shown.text()).toBe("<h1>Email Arena</h1>");
  });

  it("lets only the link's own page ask it to start", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { url } = await linked(w);
    const crossSite = await w.fetch(startCall(url, { wake: true }, { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" }));
    expect(crossSite.status).toBe(403);
    const garbage = await w.fetch(visit(url, { method: "POST", path: PREVIEW_START_PATH, headers: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" }, body: "{" }));
    expect(garbage.status).toBe(400);
    const other = await w.fetch(visit(url, { path: "/.well-known/laterdog-preview/status" }));
    expect(other.status).toBe(404);
  });

  it("keeps a visitor's page free of the server's log and reasons, and says when the server never answered", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const id = await running(w);
    scriptSays(w, id, () => "state none\n");
    const { preview } = await body(await open(w, id, { start: false }));
    scriptSays(w, id, () => "state started 41\n");
    expect(await body(await w.fetch(startCall(preview.url)))).toEqual({ state: "starting" });
    scriptSays(w, id, () => "state running 41\nlog\nlistening soon, API_KEY=hidden\n");
    expect(await body(await w.fetch(startCall(preview.url)))).toEqual({ state: "starting" });
    w.clock.now += PREVIEW_START_GRACE_MS + 1;
    expect(await body(await w.fetch(startCall(preview.url)))).toEqual({ state: "failed" });
    const listed = (await body(await w.fetch(apiRequest("GET", `/v1/computers/${id}/previews`, OWNER_KEY)))).previews[0];
    expect(listed.serving).toEqual({ state: "failed", reason: `Nothing answered on port ${PORT} within ${PREVIEW_START_GRACE_MS / 1000} seconds of starting.` });
    const retried = scriptSays(w, id, () => "state started 42\n");
    expect(await body(await w.fetch(startCall(preview.url, { again: true })))).toEqual({ state: "starting" });
    expect(retried).toEqual(["retry"]);
  });

  it("keeps the computer awake while the page is in use, and lets it sleep once nobody visits", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { id, url } = await linked(w);
    await w.advance(14 * MINUTE);
    expect((await w.fetch(visit(url))).status).toBe(200);
    await w.advance(10 * MINUTE);
    expect((await state(w, id)).state).toBe("running");
    await w.advance(10 * MINUTE);
    expect((await state(w, id)).state).toBe("sleeping");
  });

  it("carries a page's WebSocket both ways with its subprotocol, and counts what the visitor sends as use", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { id, url } = await linked(w);
    const upstream = new QuietSocket(undefined);
    let asked: Headers | undefined;
    serve(w, id, (_target, init) => {
      asked = new Headers(init.headers);
      return Object.assign(new Response(null, { status: 200, headers: { "sec-websocket-protocol": "vite-hmr" } }), { webSocket: upstream });
    });
    const origin = new URL(url).origin;
    const response = await w.fetch(visit(url, { path: "/", headers: { upgrade: "websocket", "sec-websocket-protocol": "vite-hmr", "sec-websocket-key": "abc", origin, "sec-fetch-mode": "websocket" } }));
    expect(response.headers.get("x-upgraded")).toBe("vite-hmr");
    expect(asked?.get("upgrade")).toBe("websocket");
    expect(asked?.get("origin")).toBe(`http://localhost:${PORT}`);
    expect(asked?.has("sec-websocket-key")).toBe(false);
    const browser = visitors[0]!.socket as FakeSocket;
    const before = (await state(w, id)).lastActiveAt;
    w.clock.now += MINUTE;
    browser.emit("message", { data: "ping" });
    upstream.emit("message", { data: "update" });
    expect(upstream.sent).toEqual(["ping"]);
    expect(browser.sent).toEqual(["update"]);
    expect((await state(w, id)).lastActiveAt).not.toBe(before);
    await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY));
    expect(browser.closed).toEqual({ code: 4001, reason: "The computer went to sleep." });
    expect(upstream.closed).toBeDefined();
  });

  it("limits how often one network may call a link", async () => {
    const w = await world({ PREVIEW_DOMAIN: DOMAIN });
    const { url } = await linked(w);
    w.env.PREVIEW_LIMIT = { limit: async () => ({ success: false }) };
    const page = await w.fetch(visit(url));
    expect(page.status).toBe(429);
    expect(page.headers.get("retry-after")).toBe("60");
    w.env.PREVIEW_LIMIT = { limit: async () => ({ success: true }) };
    w.env.PREVIEW_START_LIMIT = { limit: async () => ({ success: false }) };
    expect((await w.fetch(startCall(url))).status).toBe(429);
    expect((await w.fetch(visit(url))).status).toBe(200);
  });
});
