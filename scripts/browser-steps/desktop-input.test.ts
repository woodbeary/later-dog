import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runCloudComputerTool } from "../../server/cloud-computer-tools.ts";
import type { AppConfig } from "../../server/config.ts";
import { chromiumPath, freePort, headlessBrowser, localExec } from "./no-vision.ts";

const desktop = headlessBrowser.available() && ["Xvfb", "xdotool", "scrot", "xclip"].every((name) => spawnSync("bash", ["-c", `command -v ${name}`]).status === 0);
const cfg = { features: { pageTools: true } } as AppConfig;
const signal = new AbortController().signal;

const KEYS = `<p id="seen">none</p><script>const keys = []; addEventListener("keydown", (event) => { keys.push(event.key); seen.textContent = keys.join(" "); });</script>`;
const PAGES: Record<string, string> = {
  "/keys": `<title>Keys</title>${KEYS}`,
  "/line": `<title>Line</title><input aria-label="Line" autofocus><p id="seen">none</p><script>document.querySelector("input").addEventListener("input", (event) => { seen.textContent = event.target.value; });</script>`,
  "/drag": `<title>Drag</title><style>body{margin:0}div{position:absolute;top:100px;height:100px}p{position:absolute;top:240px}</style>
<div id="card" draggable="true" style="left:40px;width:120px;background:#fed">Drag card</div><div id="zone" style="left:500px;width:200px;background:#dfd">Drop here</div><p id="at">nowhere</p><p id="log" style="top:300px">none</p>
<script>const said = []; const say = (word) => { said.push(word); log.textContent = said.join(" "); };
addEventListener("mousemove", (event) => { at.textContent = "page at " + (event.screenX - event.clientX) + " " + (event.screenY - event.clientY); });
card.addEventListener("dragstart", (event) => { event.dataTransfer.setData("text/plain", "card"); say("dragstart"); });
zone.addEventListener("dragover", (event) => event.preventDefault());
zone.addEventListener("drop", (event) => { event.preventDefault(); say("drop=" + event.dataTransfer.getData("text/plain")); });
card.addEventListener("dragend", (event) => say("dragend=" + event.dataTransfer.dropEffect));</script>`,
};

describe.skipIf(!desktop)("what a dog types and drags on a real cloud desktop", () => {
  let xvfb: ChildProcess;
  let browser: ChildProcess;
  let server: Server;
  let origin = "";
  let profile = "";
  let env: Record<string, string> = {};

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><meta charset="utf-8">${PAGES[request.url ?? ""] ?? ""}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let number = 90 + Math.floor(Math.random() * 400);
    while (existsSync(`/tmp/.X11-unix/X${number}`)) number++;
    xvfb = spawn("Xvfb", [`:${number}`, "-screen", "0", "1024x768x24", "-nolisten", "tcp"], { stdio: "ignore" });
    const port = await freePort();
    env = { DISPLAY: `:${number}`, LATERDOG_PAGE_CDP_PORT: String(port) };
    const deadline = Date.now() + 20_000;
    while (!existsSync(`/tmp/.X11-unix/X${number}`) && Date.now() < deadline) await new Promise((settle) => setTimeout(settle, 100));
    profile = mkdtempSync(join(tmpdir(), "laterdog-desktop-input-"));
    browser = spawn(chromiumPath()!, ["--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--use-mock-keychain",
      "--window-position=0,0", "--window-size=1024,768", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore", env: { ...process.env, ...env } });
    while (Date.now() < deadline) {
      if (await fetch(`http://127.0.0.1:${port}/json/version`).then((res) => res.ok, () => false)) break;
      await new Promise((settle) => setTimeout(settle, 200));
    }
    await new Promise((settle) => setTimeout(settle, 1500));
  }, 60_000);
  afterAll(async () => {
    browser?.kill("SIGTERM");
    await new Promise((settle) => setTimeout(settle, 500));
    xvfb?.kill("SIGTERM");
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await runCloudComputerTool(cfg, "fixture", name, args, signal, undefined, undefined, localExec(env));
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    expect([name, args, result.isError === true, text]).toEqual([name, args, false, expect.any(String)]);
    return text;
  };
  const said = async (selector: string, wanted: string) => {
    let text = "";
    for (let tries = 0; tries < 10 && !text.includes(wanted); tries += 1) text = await call("page_text", { selector });
    return text;
  };

  it("gives the page the keyboard after page_open and open_url, in the browser's first tab and in a new one", async () => {
    await call("page_open", { url: `${origin}/keys` });
    await call("key_press", { key: "a" });
    expect(await said("#seen", "a")).toBe("a");

    await call("page_open", { url: `${origin}/line`, new_tab: true });
    await call("type_text", { text: "typed words" });
    expect(await said("#seen", "typed words")).toBe("typed words");

    await call("open_url", { url: `${origin}/keys`, new_tab: true });
    await call("key_press", { key: "Down" });
    expect(await said("#seen", "ArrowDown")).toBe("ArrowDown");
  }, 90_000);

  it("drops what it drags on a page's drop target", async () => {
    await call("page_open", { url: `${origin}/drag` });
    await call("move", { x: 600, y: 600 });
    const [, left, top] = /page at (\d+) (\d+)/.exec(await said("#at", "page at"))!.map(Number) as [number, number, number];
    await call("drag", { x: left + 100, y: top + 150, to_x: left + 600, to_y: top + 150 });
    expect(await said("#log", "dragend")).toBe("dragstart drop=card dragend=copy");
  }, 90_000);
});
