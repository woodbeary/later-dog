import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newExecMark } from "../../server/laterdog/left-running.ts";
import { SCREENSHOT_COMMAND } from "../../server/laterdog/screen-scale.ts";
import { readWatched, watchScreen, type Watched, type WatchPlan } from "../../server/laterdog/settled-screen.ts";
import { headlessBrowser } from "./no-vision.ts";

const run = promisify(execFile);
const found = (name: string) => spawnSync("bash", ["-c", `command -v ${name}`]).status === 0;
const python = (spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout ?? "").trim();
const browsing = Boolean(python) && headlessBrowser.available() && found("curl");
const realScreen = browsing && ["Xvfb", "xdotool", "scrot"].every(found);
const WIDTH = 640;
const HEIGHT = 400;
const SERVER_DELAY = 2800;

const PAGE = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>
  body { margin: 0; width: 640px; height: 400px; overflow: hidden; background: #fff; font: 14px monospace }
  #go { position: absolute; left: 40px; top: 40px; width: 200px; height: 60px; background: #ddd; border: 0 }
  #go:hover { background: #bbb }
  #answer { position: absolute; left: 40px; top: 160px; width: 500px; height: 200px; background: #2a7; display: none }
  #blink { position: absolute; left: 600px; top: 10px; width: 2px; height: 20px; background: #000; animation: blink 1s steps(1) infinite }
  #spinner { position: absolute; left: 110px; top: 110px; width: 20px; height: 20px; border: 4px solid #999; border-top-color: #000; border-radius: 50%; display: none; animation: spin 0.7s linear infinite }
  #banner { position: absolute; left: 0; top: 160px; width: 400px; height: 200px; background: #d33; animation: slide 0.9s linear infinite alternate }
  #dot { position: absolute; left: 500px; top: 20px; width: 40px; height: 40px; background: #36c; animation: spin 0.8s linear infinite }
  #letters { position: absolute; left: 300px; top: 50px }
  @keyframes blink { 50% { opacity: 0 } }
  @keyframes spin { to { transform: rotate(360deg) } }
  @keyframes slide { to { transform: translateX(240px) } }
</style>
<body>
<form method="post" action="/answer"><button id="go">Send</button></form>
<div id="letters"></div><div id="spinner"></div><div id="answer"></div>
<script>
  const which = new URLSearchParams(location.search).get("case");
  const show = () => { document.querySelector("#spinner").style.display = "none"; document.querySelector("#answer").style.display = "block"; };
  const add = (id) => { const part = document.createElement("div"); part.id = id; document.body.append(part); };
  if (which === "blink") add("blink");
  if (which === "banner") add("banner");
  if (which === "stirring") add("dot");
  document.addEventListener("keydown", (event) => { document.querySelector("#letters").textContent += event.key; });
  document.querySelector("#go").addEventListener("click", (event) => {
    if (which === "slow-post") return;
    event.preventDefault();
    if (which === "timer") setTimeout(show, 1000);
    if (which === "spinner") document.querySelector("#spinner").style.display = "block";
    if (which === "fetch" || which === "spinner" || which === "hover") fetch("/slow").then(show);
  });
</script>`;

const ANSWERED = `<!doctype html><link rel="icon" href="data:,"><body style="margin:0;width:640px;height:400px;background:#2a7"><h1>Sent</h1>`;

function handle(request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://fixture");
  const reply = (body: string) => { response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }); response.end(body); };
  if (url.pathname === "/slow") return void setTimeout(() => reply("done"), SERVER_DELAY);
  if (url.pathname === "/answer") return void setTimeout(() => reply(ANSWERED), SERVER_DELAY);
  reply(PAGE);
}

function unfiltered(png: Buffer): Buffer {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const bytes = png[25] === 6 ? 4 : 3;
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const line = width * bytes;
  const pixels = Buffer.alloc(line * height);
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (line + 1)]!;
    for (let index = 0; index < line; index++) {
      const value = raw[row * (line + 1) + 1 + index]!;
      const left = index >= bytes ? pixels[row * line + index - bytes]! : 0;
      const up = row ? pixels[(row - 1) * line + index]! : 0;
      const corner = row && index >= bytes ? pixels[(row - 1) * line + index - bytes]! : 0;
      const guess = left + up - corner;
      const nearest = Math.abs(guess - left) <= Math.abs(guess - up) && Math.abs(guess - left) <= Math.abs(guess - corner) ? left : Math.abs(guess - up) <= Math.abs(guess - corner) ? up : corner;
      pixels[row * line + index] = value + [0, left, up, (left + up) >> 1, nearest][filter]!;
    }
  }
  const out = Buffer.alloc(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) pixels.copy(out, pixel * 4, pixel * bytes, pixel * bytes + 3);
  return out;
}

async function devtools(port: number) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const socket = new WebSocket(targets.find((target) => target.type === "page")!.webSocketDebuggerUrl);
  await new Promise((open, fail) => { socket.onopen = open; socket.onerror = fail; });
  const waiting = new Map<number, (message: { result?: unknown; error?: { message: string } }) => void>();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  let next = 0;
  const send = <T>(method: string, params: Record<string, unknown> = {}) => new Promise<T>((done, fail) => {
    const id = ++next;
    waiting.set(id, (message) => message.error ? fail(new Error(message.error.message)) : done(message.result as T));
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { send, close: () => socket.close() };
}

const BROWSER_SCREEN = String.raw`
import importlib.util, os, sys, urllib.request

spec = importlib.util.spec_from_file_location("watch", sys.argv[2])
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)

def x_screen():
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def grab():
        with direct.open(os.environ["FIXTURE_SITE"] + "/frame", timeout=10) as reply:
            return reply.read()
    return (${WIDTH}, ${HEIGHT}, ${WIDTH * 4}), grab

watch.x_screen = x_screen
watch.main(sys.argv[3:])
`;

interface Rig {
  open(which: string): Promise<void>;
  click(x: number, y: number): string;
  move(x: number, y: number): string;
  key(key: string): string;
  watch(command: string, plan: WatchPlan): Promise<Watched>;
  reference(): Promise<string>;
  stop(): Promise<void>;
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const listen = (server: Server) => new Promise<string>((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
const close = (server: Server) => new Promise((done) => { server.closeAllConnections(); server.close(done); });

async function watching(command: string, plan: WatchPlan, env: NodeJS.ProcessEnv): Promise<Watched> {
  const mark = newExecMark();
  const out = await run("bash", ["-c", watchScreen(command, plan, true, mark)], { env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  return readWatched(out.stdout, mark).watched!;
}

function stubbed(folder: string, name: string, script: string): void {
  writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, name), 0o755);
}

async function browserRig(): Promise<Rig> {
  const folder = mkdtempSync(join(tmpdir(), "settled-browser-"));
  const bin = join(folder, "bin");
  mkdirSync(bin);
  writeFileSync(join(folder, "screen.py"), BROWSER_SCREEN);
  const browser = await headlessBrowser.start();
  const page = await devtools(browser.port);
  await page.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const shot = async (format: "png" | "jpeg") => (await page.send<{ data: string }>("Page.captureScreenshot", format === "png" ? { format } : { format, quality: 60 })).data;
  const mouse = (type: string, x: number, y: number) => page.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    const answer = (body: Buffer | string) => { response.writeHead(200, { "content-length": Buffer.byteLength(body) }); response.end(body); };
    const x = Number(url.searchParams.get("x"));
    const y = Number(url.searchParams.get("y"));
    const serve = async () => {
      if (url.pathname === "/frame") return answer(unfiltered(Buffer.from(await shot("png"), "base64")));
      if (url.pathname === "/shot") return answer(Buffer.from(await shot("jpeg"), "base64"));
      if (url.pathname === "/move") { await mouse("mouseMoved", x, y); return answer("moved"); }
      if (url.pathname === "/click") {
        await mouse("mouseMoved", x, y);
        await mouse("mousePressed", x, y);
        await mouse("mouseReleased", x, y);
        return answer("clicked");
      }
      if (url.pathname === "/key") {
        const key = url.searchParams.get("key")!;
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key });
        return answer("typed");
      }
      return handle(request, response);
    };
    serve().catch((error) => { response.writeHead(500); response.end(String(error)); });
  });
  const site = await listen(server);
  stubbed(bin, "python3", `exec '${python}' -I '${join(folder, "screen.py")}' "$@"`);
  stubbed(bin, "xdotool", `echo "${WIDTH} ${HEIGHT}"`);
  stubbed(bin, "scrot", `for last; do :; done; curl -s --noproxy '*' -o "$last" '${site}/shot'`);
  stubbed(bin, "base64", `if [ "$1" = "-d" ]; then exec /usr/bin/base64 --decode; fi\n/usr/bin/base64 < "$2" | tr -d '\\n'`);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_SITE: site, LATERDOG_PAGE_CDP_PORT: String(browser.port) };
  const curl = (path: string) => `curl -s --noproxy '*' '${site}${path}' >/dev/null`;
  return {
    async open(which) {
      await page.send("Page.navigate", { url: `${site}/?case=${which}` });
      await mouse("mouseMoved", 620, 390);
      await wait(700);
    },
    click: (x, y) => curl(`/click?x=${x}&y=${y}`),
    move: (x, y) => curl(`/move?x=${x}&y=${y}`),
    key: (key) => curl(`/key?key=${key}`),
    watch: (command, plan) => watching(command, plan, env),
    reference: () => shot("jpeg"),
    async stop() {
      page.close();
      await close(server);
      await browser.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

async function xRig(): Promise<Rig> {
  const profile = mkdtempSync(join(tmpdir(), "settled-x-"));
  let number = 90 + Math.floor(Math.random() * 400);
  while (existsSync(`/tmp/.X11-unix/X${number}`)) number++;
  const display = `:${number}`;
  const xvfb = spawn("Xvfb", [display, "-screen", "0", `${WIDTH}x${HEIGHT}x24`, "-nolisten", "tcp"], { stdio: "ignore" });
  const deadline = Date.now() + 10_000;
  while (!existsSync(`/tmp/.X11-unix/X${number}`) && Date.now() < deadline) await wait(100);
  const server = createServer(handle);
  const site = await listen(server);
  const port = 9400 + (number % 500);
  const binary = process.env.LATERDOG_BROWSER_STEPS_CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((path) => existsSync(path))!;
  const chromium: ChildProcess = spawn(binary, [
    "--no-sandbox", "--test-type", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--kiosk",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${WIDTH},${HEIGHT}`, "--window-position=0,0", "about:blank",
  ], { stdio: "ignore", env: { ...process.env, DISPLAY: display } });
  const up = Date.now() + 20_000;
  while (Date.now() < up && !await fetch(`http://127.0.0.1:${port}/json/version`).then((reply) => reply.ok, () => false)) await wait(200);
  const page = await devtools(port);
  const env = { ...process.env, DISPLAY: display, LATERDOG_PAGE_CDP_PORT: String(port) };
  return {
    async open(which) {
      await page.send("Page.navigate", { url: `${site}/?case=${which}` });
      await run("xdotool", ["mousemove", "--sync", "620", "390"], { env });
      await wait(1000);
    },
    click: (x, y) => `xdotool mousemove --sync ${x} ${y} click 1`,
    move: (x, y) => `xdotool mousemove --sync ${x} ${y}`,
    key: (key) => `xdotool key ${key}`,
    watch: (command, plan) => watching(command, plan, env),
    reference: async () => (await run("bash", ["-c", SCREENSHOT_COMMAND], { env })).stdout.trim(),
    async stop() {
      page.close();
      chromium.kill("SIGTERM");
      xvfb.kill("SIGTERM");
      await close(server);
      await wait(500);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

const click: WatchPlan = { floor: "slow", rule: "changed" };
const scroll: WatchPlan = { floor: "quick", rule: "changed" };
const typed: WatchPlan = { floor: "quick", rule: "typed" };

function cases(start: () => Promise<Rig>): void {
  let rig: Rig;
  beforeAll(async () => { rig = await start(); }, 60_000);
  afterAll(async () => { await rig?.stop(); }, 30_000);

  async function after(which: string, command: (rig: Rig) => string, plan: WatchPlan): Promise<Watched> {
    for (let attempt = 1; ; attempt++) {
      await rig.open(which);
      const watched = await rig.watch(command(rig), plan);
      if (watched.verdict || attempt === 3) return watched;
    }
  }

  it.each([
    ["a form that posts to a slow server", "slow-post", ["changed"]],
    ["a fetch that updates the page when it answers", "fetch", ["changed", "moving"]],
    ["a button spinner while the answer is on its way", "spinner", ["changed", "moving"]],
    ["a hover style followed by a late change", "hover", ["changed", "moving"]],
    ["a change one second later with no request", "timer", ["changed"]],
  ])("returns the final screen for %s", async (_case, which, states) => {
    const watched = await after(which, (screen) => screen.click(140, 70), click);
    await wait(1500);
    expect(states).toContain(watched.verdict?.state);
    expect(watched.picture === await rig.reference()).toBe(true);
  }, 180_000);

  it("takes a blinking caret-sized mark for no change", async () => {
    expect((await after("blink", (screen) => screen.click(400, 20), scroll)).verdict?.state).toBe("same");
  }, 180_000);

  it("notices one typed character", async () => {
    const watched = await after("plain", (screen) => screen.key("m"), typed);
    expect(watched.verdict?.state).toBe("small");
    expect(watched.picture).toBeNull();
  }, 180_000);

  it("says nothing changed after the pointer only moved", async () => {
    expect((await after("plain", (screen) => screen.move(420, 300), scroll)).verdict?.state).toBe("same");
  }, 180_000);

  it("judges outside a small area that was already moving", async () => {
    expect((await after("stirring", (screen) => screen.click(400, 300), click)).verdict).toMatchObject({ state: "same", stirring: true });
  }, 180_000);

  it("stops at the cap under an endless animation", async () => {
    const watched = await after("banner", (screen) => screen.click(400, 60), click);
    expect(watched.verdict?.state).toBe("moving");
    expect(watched.verdict!.ms).toBeGreaterThanOrEqual(5990);
    expect(watched.verdict!.ms).toBeLessThan(8000);
  }, 180_000);
}

describe.skipIf(!browsing)("the watcher on a real page, read through the browser", () => cases(browserRig));
describe.skipIf(!realScreen)("the watcher on a real X screen", () => cases(xRig));
