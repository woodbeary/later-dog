import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { agentBrowserIntegration, prepareBrowserSessionState } from "../../server/browser-engine.ts";
import { BrowserRuntime } from "../../server/browser-runtime.ts";
import { CLOUD_COMPUTER_TOOLS, computerToolsFor, runCloudComputerTool, type CloudComputerResult, type RemoteExec } from "../../server/cloud-computer-tools.ts";
import type { AppConfig } from "../../server/config.ts";
import { stepCall } from "../../server/laterdog/action-run.ts";
import { TabKeeper } from "../../server/laterdog/tab-keeper.ts";
import { endsRight, FORM, parseTasks, structureHolds, TASK_NAMES, type TaskName } from "./bench-tasks.ts";
import { FIXTURE_ACCOUNT, FIXTURE_ANSWERS, startFixtureSite } from "./fixture-site.ts";
import { freePort, localExec, refIn } from "./no-vision.ts";
import { imageTokens, jpegSize, SCREENSHOT_SCRIPT, screenActionResultText, screenCommand, textTokens, type ScreenAction } from "./screen-commands.ts";

export const COMPUTER_MODES = ["screen capped", "page", "screen capped + run", "page + run"] as const;
export type ComputerMode = typeof COMPUTER_MODES[number];
export type Mode = "structured" | "screen" | ComputerMode;
export const MODES: readonly Mode[] = ["structured", "screen", ...COMPUTER_MODES];
export { FORM, type TaskName };

export interface Step {
  turn: number;
  tool: string;
  argBytes: number;
  textBytes: number;
  imageBytes: number;
  imageTokens: number;
  tokens: number;
  seconds: number;
}

export interface TaskRun {
  task: TaskName;
  mode: Mode;
  steps: Step[];
  toolCalls: number;
  modelTurns: number;
  tokens: number;
  imageTokens: number;
  imageShare: number;
  rereadTokens: number;
  toolSeconds: number;
  answer: string;
  correct: boolean;
  repeat?: number;
  endsRight?: boolean;
  structureHolds?: boolean;
  error?: string;
}

const progress = (line: string) => process.stderr.write(`${line}\n`);

const TASKS = ["find", "form", "table"] as const;

export function finish(task: TaskName, mode: Mode, steps: Step[], answer: string, correct: boolean): TaskRun {
  const tokens = steps.reduce((sum, step) => sum + step.tokens, 0);
  const image = steps.reduce((sum, step) => sum + step.imageTokens, 0);
  const turns = Math.max(0, ...steps.map((step) => step.turn)) + 1;
  let context = 0;
  let reread = 0;
  for (let turn = 1; turn <= turns; turn++) {
    reread += context;
    context += steps.filter((step) => step.turn === turn).reduce((sum, step) => sum + step.tokens, 0);
  }
  return {
    task, mode, steps, answer, correct,
    toolCalls: steps.length,
    modelTurns: turns,
    tokens,
    imageTokens: image,
    imageShare: tokens ? image / tokens : 0,
    rereadTokens: reread,
    toolSeconds: steps.reduce((sum, step) => sum + step.seconds, 0),
  };
}

const textOf = (result: unknown): string => {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content ?? [];
  return content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
};

export function refFor(snapshot: string, role: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`- ${role} "${escaped}" \\[(?:[^\\]]*?, )?ref=(e\\d+)`).exec(snapshot);
  if (!match) throw new Error(`no ${role} "${name}" in the snapshot`);
  return `@${match[1]}`;
}

class StructuredCaller {
  steps: Step[] = [];
  turn = 0;
  private runtime: BrowserRuntime;
  private session: string;
  private spec: ReturnType<typeof agentBrowserIntegration>;
  constructor(runtime: BrowserRuntime, session: string, spec: ReturnType<typeof agentBrowserIntegration>) {
    this.runtime = runtime;
    this.session = session;
    this.spec = spec;
  }

  next(): void { this.turn++; }

  async call(tool: string, args: Record<string, unknown>): Promise<string> {
    const started = performance.now();
    const result = await this.runtime.agentRpc(this.session, this.spec, "tools/call", { name: tool, arguments: args });
    const seconds = (performance.now() - started) / 1000;
    const content = (result as { content?: Array<{ type?: string; text?: string; data?: string }> })?.content ?? [];
    const textBytes = Buffer.byteLength(JSON.stringify(content.filter((part) => part.type !== "image")));
    const imageBytes = content.filter((part) => part.type === "image").reduce((sum, part) => sum + (part.data?.length ?? 0), 0);
    const argBytes = Buffer.byteLength(JSON.stringify(args));
    if ((result as { isError?: boolean })?.isError) throw new Error(`${tool} failed: ${textOf(result).slice(0, 300)}`);
    this.steps.push({ turn: this.turn, tool, argBytes, textBytes, imageBytes, imageTokens: 0, tokens: textTokens(argBytes + textBytes), seconds });
    progress(`structured ${tool} ${textBytes}B ${seconds.toFixed(2)}s`);
    return textOf(result);
  }
}

async function structuredTasks(origin: string, binary: string, home: string): Promise<TaskRun[]> {
  const env = { HOME: home, PATH: process.env.PATH ?? "", ...(process.env.AGENT_BROWSER_EXECUTABLE_PATH ? { AGENT_BROWSER_EXECUTABLE_PATH: process.env.AGENT_BROWSER_EXECUTABLE_PATH } : {}) };
  const runs: TaskRun[] = [];
  for (const task of TASKS) {
    const session = `measure-${task}`;
    await prepareBrowserSessionState(binary, session, { env, persistent: false });
    const spec = agentBrowserIntegration({ binaryPath: binary, session, encryptionKey: "0".repeat(64), persistent: false, env });
    const runtime = new BrowserRuntime();
    const caller = new StructuredCaller(runtime, session, spec);
    let answer = "";
    let correct = false;
    if (task === "find") {
      caller.next(); const opened = await caller.call("agent_browser_open", { url: `${origin}/shop` });
      caller.next(); const shop = await caller.call("agent_browser_read", {});
      const price = /Blue Kettle\*{0,2} · (\$[\d.]+)/.exec(shop)?.[1] ?? "";
      caller.next(); await caller.call("agent_browser_click", { selector: refFor(opened, "link", "Shipping policy") });
      caller.next(); const policy = await caller.call("agent_browser_read", {});
      const threshold = /free on orders over (\$\d+)/.exec(policy)?.[1] ?? "";
      answer = `${price}; free over ${threshold}`;
      correct = price === FIXTURE_ANSWERS.find.price && threshold === FIXTURE_ANSWERS.find.threshold;
    } else if (task === "form") {
      caller.next(); const form = await caller.call("agent_browser_open", { url: `${origin}/contact` });
      caller.next();
      await caller.call("agent_browser_fill", { selector: refFor(form, "textbox", "Full name"), text: FORM.name });
      await caller.call("agent_browser_fill", { selector: refFor(form, "textbox", "Email"), text: FORM.email });
      await caller.call("agent_browser_fill", { selector: refFor(form, "textbox", "Phone"), text: FORM.phone });
      await caller.call("agent_browser_select", { selector: refFor(form, "combobox", "Topic"), values: [FORM.topic] });
      await caller.call("agent_browser_fill", { selector: refFor(form, "textbox", "Message"), text: FORM.message });
      caller.next(); await caller.call("agent_browser_click", { selector: refFor(form, "button", "Send message") });
      caller.next(); const done = await caller.call("agent_browser_read", {});
      answer = /reference is \*{0,2}([A-Z]+-\d+)/.exec(done)?.[1] ?? "";
      correct = answer === FIXTURE_ANSWERS.form.reference;
    } else {
      caller.next(); const wall = await caller.call("agent_browser_open", { url: `${origin}/orders` });
      caller.next();
      await caller.call("agent_browser_fill", { selector: refFor(wall, "textbox", "Username"), text: FIXTURE_ACCOUNT.username });
      await caller.call("agent_browser_fill", { selector: refFor(wall, "textbox", "Password"), text: FIXTURE_ACCOUNT.password });
      caller.next(); await caller.call("agent_browser_click", { selector: refFor(wall, "button", "Sign in") });
      caller.next(); const table = await caller.call("agent_browser_read", {});
      answer = table.split("\n").find((line) => line.includes(`#${FIXTURE_ANSWERS.table.order}`)) ?? "";
      correct = answer.includes(FIXTURE_ANSWERS.table.total) && answer.includes(FIXTURE_ANSWERS.table.status);
    }
    await runtime.agentRpc(session, spec, "tools/call", { name: "agent_browser_close", arguments: {} }).catch(() => undefined);
    runs.push(finish(task, "structured", caller.steps, answer, correct));
  }
  return runs;
}

function run(command: string, display: string): Promise<{ ok: boolean; exitCode: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((settle) => {
    const child = spawn("bash", ["-c", command], { env: { ...process.env, DISPLAY: display }, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    let done = false;
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      child.stdout.destroy();
      child.stderr.destroy();
      settle({ ok: code === 0, exitCode: code, stdout: Buffer.concat(out), stderr });
    };
    child.on("close", finish);
    child.on("exit", (code) => { setTimeout(() => finish(code), 100); });
  });
}

export class Cdp {
  private id = 0;
  private waiting = new Map<number, (value: any) => void>();
  private socket: WebSocket;
  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (typeof message.id === "number") this.waiting.get(message.id)?.(message);
    });
  }

  static async connect(port: number): Promise<Cdp> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
        const page = targets.find((target) => target.type === "page");
        if (page) {
          const socket = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((ready, fail) => { socket.addEventListener("open", ready); socket.addEventListener("error", fail); });
          return new Cdp(socket);
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("the measuring browser did not open its debugging port");
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    return new Promise((done) => { this.waiting.set(id, done); this.socket.send(JSON.stringify({ id, method, params })); });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const reply = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return reply.result?.result?.value as T;
  }

  async settle(): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (await this.evaluate<string>("document.readyState").catch(() => "") === "complete") return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  close(): void { this.socket.close(); }
}

type Box = { x: number; y: number; visible: boolean };

class ScreenCaller {
  steps: Step[] = [];
  turn = 0;
  screenshots: Buffer[] = [];
  private cdp: Cdp;
  private display: string;
  constructor(cdp: Cdp, display: string) {
    this.cdp = cdp;
    this.display = display;
  }

  async openUrl(url: string): Promise<void> {
    progress(`screen open_url ${url}`);
    this.turn++;
    const started = performance.now();
    await this.cdp.send("Page.navigate", { url });
    const seconds = (performance.now() - started) / 1000;
    const text = JSON.stringify([{ type: "text", text: "Browser launch requested. Page loading is not confirmed; inspect the screen before continuing." }]);
    const argBytes = Buffer.byteLength(JSON.stringify({ url }));
    this.steps.push({ turn: this.turn, tool: "open_url", argBytes, textBytes: Buffer.byteLength(text), imageBytes: 0, imageTokens: 0, tokens: textTokens(argBytes + Buffer.byteLength(text)), seconds });
    await this.cdp.settle();
  }

  async screenshot(): Promise<void> {
    progress("screen screenshot");
    this.turn++;
    await this.cdp.settle();
    const started = performance.now();
    const result = await run(SCREENSHOT_SCRIPT, this.display);
    const seconds = (performance.now() - started) / 1000;
    if (!result.ok) throw new Error(`screenshot failed: ${result.stderr}`);
    const size = jpegSize(result.stdout);
    if (!size) throw new Error("the screenshot is not a JPEG");
    this.screenshots.push(result.stdout);
    const data = result.stdout.toString("base64");
    const tokens = imageTokens(size.width, size.height);
    this.steps.push({ turn: this.turn, tool: "screenshot", argBytes: 2, textBytes: 0, imageBytes: data.length, imageTokens: tokens, tokens: tokens + 1, seconds });
  }

  async act(action: ScreenAction): Promise<void> {
    progress(`screen ${action.tool}`);
    this.turn++;
    const started = performance.now();
    const result = await run(screenCommand(action), this.display);
    const seconds = (performance.now() - started) / 1000;
    const { tool, ...args } = action;
    const text = JSON.stringify([{ type: "text", text: screenActionResultText({ ok: result.ok, exitCode: result.exitCode, stdout: result.stdout.toString("utf8"), stderr: result.stderr }) }]);
    const argBytes = Buffer.byteLength(JSON.stringify(args));
    this.steps.push({ turn: this.turn, tool, argBytes, textBytes: Buffer.byteLength(text), imageBytes: 0, imageTokens: 0, tokens: textTokens(argBytes + Buffer.byteLength(text)), seconds });
    await new Promise((r) => setTimeout(r, 150));
  }

  async box(find: string): Promise<Box> {
    const box = await this.cdp.evaluate<Box | null>(`(() => { const el = (${find}); if (!el) return null; const r = el.getBoundingClientRect();
      const left = window.screenX + (window.outerWidth - window.innerWidth) / 2, top = window.screenY + window.outerHeight - window.innerHeight;
      return { x: Math.round(left + r.left + Math.min(r.width / 2, 40)), y: Math.round(top + r.top + r.height / 2), visible: r.top >= 0 && r.bottom <= window.innerHeight }; })()`);
    if (!box) throw new Error(`nothing on the page matches ${find}`);
    return box;
  }

  async scrollUntilVisible(find: string): Promise<Box> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const box = await this.box(find);
      if (box.visible) return box;
      await this.act({ tool: "scroll", x: 640, y: 450, direction: "down", amount: 10 });
      await this.screenshot();
    }
    throw new Error(`could not scroll ${find} into view`);
  }
}

export const byText = (selector: string, text: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => el.textContent.trim() === ${JSON.stringify(text)})`;

async function screenTasks(origin: string, display: string, chromium: string): Promise<{ runs: TaskRun[]; finalFrames: Partial<Record<TaskName, Buffer>> }> {
  const profile = mkdtempSync(join(tmpdir(), "laterdog-measure-chromium-"));
  const port = 9300 + Math.floor(Math.random() * 30);
  const child: ChildProcess = spawn(chromium, [
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic",
    "--disable-dev-shm-usage", "--hide-crash-restore-bubble", "--window-position=0,0", "--window-size=1280,800", "--disable-features=Translate", "about:blank",
  ], { env: { ...process.env, DISPLAY: display }, stdio: "ignore" });
  const runs: TaskRun[] = [];
  const finalFrames: Partial<Record<TaskName, Buffer>> = {};
  try {
    progress(`screen: browser on ${display}, debugging port ${port}`);
    const cdp = await Cdp.connect(port);
    progress("screen: connected");
    await cdp.send("Page.enable");
    await new Promise((r) => setTimeout(r, 1500));
    for (const task of TASKS) {
      await cdp.send("Network.clearBrowserCookies");
      const caller = new ScreenCaller(cdp, display);
      let answer = "";
      let correct = false;
      if (task === "find") {
        await caller.openUrl(`${origin}/shop`);
        await caller.screenshot();
        await caller.scrollUntilVisible(byText("strong", "Blue Kettle"));
        const link = await caller.scrollUntilVisible(byText("a", "Shipping policy"));
        await caller.act({ tool: "click", x: link.x, y: link.y });
        await caller.screenshot();
        answer = await cdp.evaluate<string>("document.body.innerText.match(/free on orders over \\$\\d+/)?.[0] ?? ''");
        correct = answer.endsWith(FIXTURE_ANSWERS.find.threshold) && (await cdp.evaluate<string>("location.pathname")) === "/shipping";
      } else if (task === "form") {
        await caller.openUrl(`${origin}/contact`);
        await caller.screenshot();
        const name = await caller.box("document.getElementById('name')");
        await caller.act({ tool: "click", x: name.x, y: name.y });
        await caller.act({ tool: "type_text", text: FORM.name });
        await caller.act({ tool: "key_press", key: "Tab" });
        await caller.act({ tool: "type_text", text: FORM.email });
        await caller.act({ tool: "key_press", key: "Tab" });
        await caller.act({ tool: "type_text", text: FORM.phone });
        await caller.act({ tool: "key_press", key: "Tab" });
        await caller.act({ tool: "key_press", key: "b" });
        await caller.act({ tool: "key_press", key: "Tab" });
        await caller.act({ tool: "type_text", text: FORM.message });
        await caller.act({ tool: "key_press", key: "Tab" });
        await caller.act({ tool: "key_press", key: "Return" });
        await caller.screenshot();
        answer = await cdp.evaluate<string>("document.body.innerText.match(/[A-Z]+-\\d{4}/)?.[0] ?? document.title");
        correct = answer === FIXTURE_ANSWERS.form.reference;
      } else {
        await caller.openUrl(`${origin}/orders`);
        await caller.screenshot();
        const user = await caller.box("document.getElementById('username')");
        await caller.act({ tool: "click", x: user.x, y: user.y });
        await caller.act({ tool: "type_text", text: FIXTURE_ACCOUNT.username });
        await caller.act({ tool: "key_press", key: "Tab" });
        await caller.act({ tool: "type_text", text: FIXTURE_ACCOUNT.password });
        await caller.act({ tool: "key_press", key: "Return" });
        await caller.screenshot();
        const row = await caller.box(byText("td", "#1042"));
        if (!row.visible) await caller.scrollUntilVisible(byText("td", "#1042"));
        answer = await cdp.evaluate<string>("[...document.querySelectorAll('tr')].find((tr) => tr.textContent.includes('#1042'))?.innerText ?? ''");
        correct = answer.includes(FIXTURE_ANSWERS.table.total) && answer.includes(FIXTURE_ANSWERS.table.status);
      }
      runs.push(finish(task, "screen", caller.steps, answer.replace(/\s+/g, " ").trim(), correct));
      finalFrames[task] = caller.screenshots.at(-1)!;
    }
    cdp.close();
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    rmSync(profile, { recursive: true, force: true });
  }
  return { runs, finalFrames };
}

async function screenshotVariants(display: string): Promise<Array<{ label: string; bytes: number; base64: number; tokens: number; seconds: number }>> {
  const variants = [
    { label: "today: 1280x800 JPEG q75", command: SCREENSHOT_SCRIPT },
    { label: "1024x640 JPEG q60", command: `d=$(mktemp -d) && scrot --pointer --quality 60 --thumb 80 "$d/s.jpg" >/dev/null && cat -- "$d/s-thumb.jpg"; rm -rf "$d"` },
    { label: "794x496 JPEG q50", command: `d=$(mktemp -d) && scrot --pointer --quality 50 --thumb 62 "$d/s.jpg" >/dev/null && cat -- "$d/s-thumb.jpg"; rm -rf "$d"` },
  ];
  const out = [];
  for (const variant of variants) {
    const started = performance.now();
    const result = await run(variant.command, display);
    const seconds = (performance.now() - started) / 1000;
    const size = result.ok ? jpegSize(result.stdout) : null;
    out.push({ label: size ? variant.label.replace(/^[^:]*?(\d+x\d+)/, (all) => all) : `${variant.label} (failed: ${result.stderr.trim().slice(0, 80)})`,
      bytes: result.stdout.length, base64: Math.ceil(result.stdout.length / 3) * 4, tokens: size ? imageTokens(size.width, size.height) : 0, seconds });
  }
  return out;
}

const SCREEN_WIDTH = 1280;
const PICTURE_SCROLL = { x: 512, y: 360 };
const SCROLL_NOTCHES = 5;
const SETTLE_PAUSE_MS = 300;
const RUN_PAUSE_MS = 800;

export type RunAction = Record<string, unknown> & { action: string };

const pause = (ms: number) => new Promise<void>((settle) => setTimeout(settle, ms));

const DOG = { botId: "bench", threadId: "bench" };

export function dogTabs(file: string): TabKeeper {
  return new TabKeeper({
    file,
    run: async () => null,
    thread: () => ({ exists: true, busy: true, closed: false, lastActiveAt: Date.now() }),
    control: () => ({ held: false, epoch: 0 }),
  });
}

export class ToolCaller {
  steps: Step[] = [];
  returned: string[] = [];
  images: Buffer[] = [];
  private cfg: AppConfig;
  private exec: RemoteExec;
  private tabs: TabKeeper | undefined;
  constructor(mode: ComputerMode, exec: RemoteExec, tabs?: TabKeeper) {
    this.cfg = { features: { pageTools: mode.startsWith("page") } } as AppConfig;
    this.exec = exec;
    this.tabs = tabs;
  }

  async call(tool: string, args: Record<string, unknown> = {}, before?: () => Promise<void>): Promise<string> {
    const started = performance.now();
    await before?.();
    const tabs = this.tabs?.watch(DOG, "fixture", tool);
    const result: CloudComputerResult = await runCloudComputerTool(this.cfg, "fixture", tool, args, new AbortController().signal, tabs, undefined, this.exec);
    const seconds = (performance.now() - started) / 1000;
    let images = 0;
    let imageBytes = 0;
    for (const part of result.content) {
      if (part.type !== "image") continue;
      const bytes = Buffer.from(part.data, "base64");
      const size = jpegSize(bytes);
      if (!size) throw new Error(`${tool} returned a picture that is not a JPEG`);
      images += imageTokens(size.width, size.height);
      imageBytes += part.data.length;
      this.images.push(bytes);
    }
    const textBytes = Buffer.byteLength(JSON.stringify(result.content.filter((part) => part.type !== "image")));
    const argBytes = Buffer.byteLength(JSON.stringify(args));
    const text = textOf(result);
    this.steps.push({ turn: this.steps.length + 1, tool, argBytes, textBytes, imageBytes, imageTokens: images, tokens: textTokens(argBytes + textBytes) + images, seconds });
    this.returned.push(text);
    if (result.isError) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
    return text;
  }

  async act(actions: RunAction[], batch: boolean): Promise<string> {
    if (batch) return this.call("run_actions", { steps: actions });
    let last = "";
    for (const action of actions) {
      const call = stepCall(action);
      if (!call) throw new Error(`${action.action} is not an action`);
      last = await this.call(call.name, call.args);
    }
    return last;
  }
}

export class ScreenDriver {
  private scale = 0;
  private caller: ToolCaller;
  private cdp: Cdp;
  private batch: boolean;
  constructor(caller: ToolCaller, cdp: Cdp, batch: boolean) {
    this.caller = caller;
    this.cdp = cdp;
    this.batch = batch;
  }

  private measureScale(): void {
    const size = jpegSize(this.caller.images.at(-1)!)!;
    this.scale = size.width / SCREEN_WIDTH;
  }

  async look(settle = true): Promise<void> {
    await this.caller.call("screenshot", {}, async () => {
      await pause(settle ? SETTLE_PAUSE_MS : RUN_PAUSE_MS);
      if (settle) await this.cdp.settle();
    });
    this.measureScale();
  }

  async open(url: string): Promise<void> {
    await this.caller.call("open_url", { url });
    await this.look();
  }

  async act(actions: RunAction[], settle = true): Promise<void> {
    if (this.batch) {
      await this.caller.act([...actions, { action: "wait", ms: RUN_PAUSE_MS }], true);
      return;
    }
    await this.caller.act(actions, false);
    await this.look(settle);
  }

  private find(expression: string): Promise<{ x: number; y: number; visible: boolean; scrolled: number; height: number } | null> {
    return this.cdp.evaluate(`(() => { const el = (${expression}); if (!el) return null; const r = el.getBoundingClientRect();
      const left = window.screenX + (window.outerWidth - window.innerWidth) / 2, top = window.screenY + window.outerHeight - window.innerHeight;
      return { x: left + r.left + Math.min(r.width / 2, 40), y: top + r.top + r.height / 2, visible: r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight, scrolled: window.scrollY, height: window.innerHeight }; })()`);
  }

  async point(expression: string): Promise<{ x: number; y: number }> {
    for (let attempt = 0; attempt < 60; attempt++) {
      const at = await this.find(expression);
      if (!at) throw new Error(`nothing on the page matches ${expression}`);
      if (at.visible) return { x: Math.floor(at.x * this.scale), y: Math.floor(at.y * this.scale) };
      await this.act([{ action: "scroll", ...PICTURE_SCROLL, direction: "down", amount: SCROLL_NOTCHES }]);
      const moved = (await this.find(expression))!.scrolled - at.scrolled;
      if (moved <= 0) throw new Error(`the page stopped scrolling before ${expression} showed`);
      if (moved > at.height) throw new Error(`a scroll of ${moved} px skipped part of the page`);
    }
    throw new Error(`could not scroll ${expression} into view`);
  }
}

export class PageDriver {
  private caller: ToolCaller;
  private batch: boolean;
  constructor(caller: ToolCaller, batch: boolean) {
    this.caller = caller;
    this.batch = batch;
  }

  open(url: string): Promise<string> {
    return this.caller.call("page_open", { url });
  }

  act(actions: RunAction[]): Promise<string> {
    return this.caller.act(actions, this.batch && actions.length > 1);
  }

  async readUntil(first: string, wanted: RegExp): Promise<string> {
    let page = first;
    for (let attempt = 0; attempt < 30 && !wanted.test(page); attempt++) {
      const from = /\[\d+ lines? below; page_read with from: (\d+)\]/.exec(page)?.[1];
      if (!from) throw new Error(`the page reading never showed ${wanted}`);
      page = await this.caller.call("page_read", { from: Number(from) });
    }
    return page;
  }

  async answerDialog(): Promise<string> {
    await this.caller.call("key_press", { key: "Return" }, () => pause(RUN_PAUSE_MS));
    return this.caller.call("page_read");
  }
}

const byParagraph = (words: string) => `[...document.querySelectorAll("p")].find((el) => el.textContent.includes(${JSON.stringify(words)}))`;
const RESERVE_BUTTON = `[...document.querySelectorAll("li")].find((li) => li.querySelector("span")?.textContent === ${JSON.stringify(FIXTURE_ANSWERS.reserve.item)})?.querySelector("button")`;
const click = (point: { x: number; y: number }): RunAction => ({ action: "click", x: point.x, y: point.y });
const typed = (text: string): RunAction => ({ action: "type", text });
const key = (name: string): RunAction => ({ action: "key", key: name });

export const SCREEN_SCRIPTS: Record<TaskName, (driver: ScreenDriver, origin: string) => Promise<void>> = {
  async find(screen, origin) {
    await screen.open(`${origin}/shop`);
    await screen.point(byText("strong", "Blue Kettle"));
    await screen.act([click(await screen.point(byText("a", "Shipping policy")))]);
  },
  async form(screen, origin) {
    await screen.open(`${origin}/contact`);
    const name = await screen.point(`document.getElementById("name")`);
    await screen.act([click(name), typed(FORM.name), key("Tab"), typed(FORM.email), key("Tab"), typed(FORM.phone), key("Tab"), key("b"), key("Tab"), typed(FORM.message), key("Tab"), key("Return")]);
  },
  async table(screen, origin) {
    await screen.open(`${origin}/orders`);
    const user = await screen.point(`document.getElementById("username")`);
    await screen.act([click(user), typed(FIXTURE_ACCOUNT.username), key("Tab"), typed(FIXTURE_ACCOUNT.password), key("Return")]);
    await screen.point(byText("td", `#${FIXTURE_ANSWERS.table.order}`));
  },
  async guide(screen, origin) {
    await screen.open(`${origin}/guide`);
    await screen.point(byParagraph("heating element is covered"));
  },
  async dialog(screen, origin) {
    await screen.open(`${origin}/gift-card`);
    await screen.act([click(await screen.point(`document.getElementById("show")`))], false);
    await screen.act([key("Return")]);
  },
  async menu(screen, origin) {
    await screen.open(`${origin}/delivery`);
    await screen.act([click(await screen.point(`document.getElementById("region")`))]);
    await screen.act([click(await screen.point(byText("li", FIXTURE_ANSWERS.menu.region)))]);
  },
  async reserve(screen, origin) {
    await screen.open(`${origin}/catalogue`);
    await screen.act([click(await screen.point(RESERVE_BUTTON))]);
  },
  async stores(screen, origin) {
    await screen.open(`${origin}/stores/north`);
    await screen.open(`${origin}/stores/south`);
  },
};

export function reserveRef(page: string): string {
  const after = page.slice(page.indexOf(FIXTURE_ANSWERS.reserve.item));
  const ref = /button "Reserve"[^\n]*?\[(e\d+)\]/.exec(after)?.[1];
  if (!ref) throw new Error(`no Reserve button after ${FIXTURE_ANSWERS.reserve.item} in the reading`);
  return ref;
}

const press = (page: string, kind: string, label: string): RunAction => ({ action: "page_click", ref: refIn(page, kind, label) });
const fill = (page: string, kind: string, label: string, text: string): RunAction => ({ action: "page_fill", ref: refIn(page, kind, label), text });

export const PAGE_SCRIPTS: Record<TaskName, (driver: PageDriver, origin: string) => Promise<void>> = {
  async find(page, origin) {
    const shop = await page.open(`${origin}/shop`);
    await page.act([press(shop, "link", "Shipping policy")]);
  },
  async form(page, origin) {
    const form = await page.open(`${origin}/contact`);
    await page.act([
      fill(form, "textbox", "Full name", FORM.name), fill(form, "textbox", "Email", FORM.email), fill(form, "textbox", "Phone", FORM.phone),
      { action: "page_select", ref: refIn(form, "select", "Topic"), option: FORM.topic },
      fill(form, "textbox", "Message", FORM.message), press(form, "button", "Send message"),
    ]);
  },
  async table(page, origin) {
    const wall = await page.open(`${origin}/orders`);
    await page.act([fill(wall, "textbox", "Username", FIXTURE_ACCOUNT.username), fill(wall, "password", "Password", FIXTURE_ACCOUNT.password), press(wall, "button", "Sign in")]);
  },
  async guide(page, origin) {
    await page.readUntil(await page.open(`${origin}/guide`), /heating element is covered for/);
  },
  async dialog(page, origin) {
    const card = await page.open(`${origin}/gift-card`);
    await page.act([press(card, "button", "Show gift card code")]);
    await page.answerDialog();
  },
  async menu(page, origin) {
    const delivery = await page.open(`${origin}/delivery`);
    const opened = await page.act([press(delivery, "button", "Choose region")]);
    await page.act([press(opened, "option", FIXTURE_ANSWERS.menu.region)]);
  },
  async reserve(page, origin) {
    const listed = await page.readUntil(await page.open(`${origin}/catalogue`), new RegExp(`${FIXTURE_ANSWERS.reserve.item}[\\s\\S]*?button "Reserve"`));
    await page.act([{ action: "page_click", ref: reserveRef(listed) }]);
  },
  async stores(page, origin) {
    await page.open(`${origin}/stores/north`);
    await page.open(`${origin}/stores/south`);
  },
};

async function freshBrowser(chromium: string, display: string): Promise<{ exec: RemoteExec; cdp: Cdp; stop(): Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), "laterdog-bench-chromium-"));
  const port = await freePort();
  const child: ChildProcess = spawn(chromium, [
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic",
    "--disable-dev-shm-usage", "--hide-crash-restore-bubble", "--window-position=0,0", "--window-size=1280,800", "--disable-features=Translate", "about:blank",
  ], { env: { ...process.env, DISPLAY: display }, stdio: "ignore" });
  const exited = new Promise<void>((settle) => { child.once("exit", () => settle()); child.once("error", () => settle()); });
  const stop = async () => {
    child.kill("SIGTERM");
    await Promise.race([exited, pause(5000).then(() => { child.kill("SIGKILL"); return exited; })]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try {
    const cdp = await Cdp.connect(port);
    await cdp.settle();
    await pause(1000);
    return { exec: localExec({ DISPLAY: display, LATERDOG_PAGE_CDP_PORT: String(port) }), cdp, stop: async () => { cdp.close(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function computerRun(input: { mode: ComputerMode; task: TaskName; repeat: number; origin: string; chromium: string; display: string; out: string }): Promise<TaskRun> {
  const { mode, task, repeat, origin } = input;
  const browser = await freshBrowser(input.chromium, input.display);
  const ledger = mkdtempSync(join(tmpdir(), "laterdog-bench-tabs-"));
  const caller = new ToolCaller(mode, browser.exec, dogTabs(join(ledger, "tabs.json")));
  const batch = mode.endsWith("+ run");
  const page = mode.startsWith("page");
  let error: string | undefined;
  try {
    if (page) await PAGE_SCRIPTS[task](new PageDriver(caller, batch), origin);
    else await SCREEN_SCRIPTS[task](new ScreenDriver(caller, browser.cdp, batch), origin);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const state = await Promise.race([
    browser.cdp.evaluate<{ path: string; text: string }>("({ path: location.pathname, text: document.body.innerText })"),
    pause(5000).then(() => ({ path: "", text: "" })),
  ]);
  await browser.stop();
  rmSync(ledger, { recursive: true, force: true });
  const name = `${mode.replace(/[^a-z]+/g, "-")}-${task}-${repeat}`;
  writeFileSync(join(input.out, `${name}.txt`), caller.steps.map((step, index) => `--- ${step.turn} ${step.tool}\n${caller.returned[index] ?? ""}`).join("\n"));
  if (repeat === 1) caller.images.forEach((image, index) => writeFileSync(join(input.out, `${name}-picture-${index + 1}.jpg`), image));
  const ended = !error && endsRight(task, state);
  const holds = page ? !error && structureHolds(task, caller.returned.join("\n")) : undefined;
  const run = finish(task, mode, caller.steps, error ?? (ended ? "end state matches" : `ended on ${state.path}`), ended && holds !== false);
  return { ...run, repeat, endsRight: ended, ...(holds === undefined ? {} : { structureHolds: holds }), ...(error ? { error } : {}) };
}

export const median = (values: number[]): number => {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

const pct = (value: number) => `${Math.round(value * 100)}%`;
const fixed = (value: number, digits = 2) => value.toFixed(digits);
const spread = (values: number[], digits = 0) => (values.length ? `${fixed(median(values), digits)} (${fixed(Math.min(...values), digits)} to ${fixed(Math.max(...values), digits)})` : "none");

export const CUT_WANTED = 5;
export const PAIRS: ReadonlyArray<readonly [ComputerMode, ComputerMode]> = [["screen capped", "page"], ["screen capped + run", "page + run"]];

const passed = (runs: TaskRun[], task: TaskName, mode: Mode) => runs.filter((run) => run.task === task && run.mode === mode && run.correct);
const all = (runs: TaskRun[], task: TaskName, mode: Mode) => runs.filter((run) => run.task === task && run.mode === mode);

export function benchTable(runs: TaskRun[]): string {
  const lines = [
    "| Task | Path | Ends right | Structure holds the answer | Tool calls | Model turns | Tokens added | of them image | Tokens re-read | Tool seconds |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const task of TASK_NAMES) {
    for (const mode of COMPUTER_MODES) {
      const every = all(runs, task, mode);
      if (!every.length) continue;
      const good = passed(runs, task, mode);
      const holds = mode.startsWith("page") ? `${every.filter((run) => run.structureHolds).length}/${every.length}` : "not applicable";
      const column = (pick: (run: TaskRun) => number, digits = 0) => spread(good.map(pick), digits);
      lines.push(`| ${task} | ${mode} | ${every.filter((run) => run.endsRight).length}/${every.length} | ${holds} | ${column((run) => run.toolCalls)} | ${column((run) => run.modelTurns)} | ${column((run) => run.tokens)} | ${column((run) => run.imageTokens)} | ${column((run) => run.rereadTokens)} | ${column((run) => run.toolSeconds, 1)} |`);
    }
  }
  return lines.join("\n");
}

export function readingTable(runs: TaskRun[]): string {
  const first = (task: TaskName, mode: Mode, tool: string) => median(passed(runs, task, mode).flatMap((run) => run.steps.find((step) => step.tool === tool)?.tokens ?? []));
  const rows = TASK_NAMES.flatMap((task) => {
    const reading = first(task, "page", "page_open");
    const picture = first(task, "screen capped", "screenshot");
    return Number.isNaN(reading) || Number.isNaN(picture) ? [] : [`| ${task} | ${reading} | ${picture} |`];
  });
  return rows.length ? ["| Task | First page reading, tokens | One picture, tokens |", "| --- | ---: | ---: |", ...rows].join("\n") : "";
}

export interface Cut { pair: readonly [ComputerMode, ComputerMode]; batched: { screen: TaskName[]; page: TaskName[] }; tasks: Array<{ task: TaskName; added: number | null; reread: number | null }>; added: number | null; reread: number | null; tasksMet: number; met: boolean }

export function cuts(runs: TaskRun[]): Cut[] {
  return PAIRS.filter(([screen, page]) => runs.some((run) => run.mode === screen) && runs.some((run) => run.mode === page)).map((pair) => {
    const [screen, page] = pair;
    const names = TASK_NAMES.filter((task) => all(runs, task, screen).length && all(runs, task, page).length);
    const clean = names.filter((task) => [screen, page].every((mode) => passed(runs, task, mode).length === all(runs, task, mode).length));
    const total = (mode: Mode, tasks: TaskName[], pick: (run: TaskRun) => number) => tasks.reduce((sum, task) => sum + median(passed(runs, task, mode).map(pick)), 0);
    const ratio = (tasks: TaskName[], pick: (run: TaskRun) => number) => (tasks.length ? total(screen, tasks, pick) / total(page, tasks, pick) : null);
    const tasks = names.map((task) => ({ task, added: clean.includes(task) ? ratio([task], (run) => run.tokens) : null, reread: clean.includes(task) ? ratio([task], (run) => run.rereadTokens) : null }));
    const added = clean.length === names.length ? ratio(names, (run) => run.tokens) : null;
    const reread = clean.length === names.length ? ratio(names, (run) => run.rereadTokens) : null;
    const usedRun = (mode: Mode) => names.filter((task) => all(runs, task, mode).some((run) => run.steps.some((step) => step.tool === "run_actions")));
    return { pair, batched: { screen: usedRun(screen), page: usedRun(page) }, tasks, added, reread, tasksMet: tasks.filter((row) => (row.added ?? 0) >= CUT_WANTED).length, met: (added ?? 0) >= CUT_WANTED };
  });
}

const times = (value: number | null) => (value === null ? "no verdict (a run failed)" : `${fixed(value, 1)}x`);
const verdict = (value: number | null) => (value === null ? "no verdict" : value >= CUT_WANTED ? "met" : "not met");

export function cutTable(found: Cut[]): string {
  const lines: string[] = [];
  for (const cut of found) {
    const [screen, page] = cut.pair;
    lines.push(`### ${screen} against ${page}`, "", "| Task | Times fewer tokens added | 5 times or better | Times fewer tokens re-read |", "| --- | ---: | --- | ---: |");
    for (const row of cut.tasks) lines.push(`| ${row.task} | ${times(row.added)} | ${verdict(row.added)} | ${times(row.reread)} |`);
    lines.push(`| all tasks together | ${times(cut.added)} | ${verdict(cut.added)} | ${times(cut.reread)} |`, "");
    lines.push(`Verdict: 5 to 10 times fewer screen tokens is ${verdict(cut.added)} overall; ${cut.tasksMet} of ${cut.tasks.length} tasks reach 5 times.`, "");
    if (screen.endsWith("+ run")) {
      const { batched, tasks } = cut;
      lines.push(`run_actions was used by the screen side on ${batched.screen.length} of ${tasks.length} tasks and by the page side on ${batched.page.length} (${batched.page.join(", ") || "none"}).`, "");
    }
  }
  return lines.join("\n");
}

export function summaryTable(runs: TaskRun[]): string {
  const lines = [
    "| Task | Path | Tool calls | Model turns (min) | Tokens added | Image share | Tokens re-read over the task | Tool seconds (sum) | Seconds per call (mean) | Done right |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const run of runs) {
    lines.push(`| ${run.task} | ${run.mode} | ${run.toolCalls} | ${run.modelTurns} | ${run.tokens} | ${pct(run.imageShare)} | ${run.rereadTokens} | ${fixed(run.toolSeconds)} | ${fixed(run.toolSeconds / Math.max(1, run.toolCalls))} | ${run.correct ? "yes" : "no"} |`);
  }
  return lines.join("\n");
}

export function stepTable(run: TaskRun): string {
  const lines = [`#### ${run.task}, ${run.mode}`, "", "| Turn | Tool | Bytes in result | Image bytes (base64) | Tokens | Seconds |", "| ---: | --- | ---: | ---: | ---: | ---: |"];
  for (const step of run.steps) lines.push(`| ${step.turn} | ${step.tool} | ${step.textBytes} | ${step.imageBytes} | ${step.tokens} | ${fixed(step.seconds, 3)} |`);
  return lines.join("\n");
}

export function parseModes(only: string | undefined): Mode[] {
  if (!only) return [...MODES];
  return only.split(",").map((name) => {
    const mode = name.trim().replace(/\s*\+\s*/, " + ").replace("screen-capped", "screen capped") as Mode;
    if (!MODES.includes(mode)) throw new Error(`--only takes ${MODES.join(", ")}; not "${name}"`);
    return mode;
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    out: { type: "string" },
    engine: { type: "string" },
    chromium: { type: "string", default: "/usr/bin/chromium" },
    display: { type: "string", default: process.env.DISPLAY ?? ":0" },
    only: { type: "string" },
    repeats: { type: "string", default: "3" },
    tasks: { type: "string" },
  } });
  const modes = parseModes(values.only);
  if (!values.engine && modes.includes("structured")) throw new Error("--engine <path to the pinned agent-browser binary> is required for the structured path; or pass --only without it, such as --only screen");
  const repeats = Number(values.repeats);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error("--repeats takes a whole number from 1");
  const tasks = parseTasks(values.tasks);
  const out = resolve(values.out ?? `browser-steps-${Date.now()}`);
  mkdirSync(out, { recursive: true });
  const home = mkdtempSync(join(tmpdir(), "laterdog-measure-home-"));
  const site = await startFixtureSite();
  const runs: TaskRun[] = [];
  const bench: TaskRun[] = [];
  let variants: Awaited<ReturnType<typeof screenshotVariants>> = [];
  try {
    if (modes.includes("structured")) runs.push(...await structuredTasks(site.origin, resolve(values.engine!), home));
    if (modes.includes("screen")) {
      const screen = await screenTasks(site.origin, values.display, values.chromium);
      runs.push(...screen.runs);
      for (const [task, frame] of Object.entries(screen.finalFrames)) writeFileSync(join(out, `screen-${task}-final.jpg`), frame);
      variants = await screenshotVariants(values.display);
    }
    const computer = COMPUTER_MODES.filter((mode) => modes.includes(mode));
    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (const task of tasks) {
        for (const mode of computer) {
          const run = await computerRun({ mode, task, repeat, origin: site.origin, chromium: values.chromium, display: values.display, out });
          progress(`${repeat}/${repeats} ${task} ${mode}: ${run.correct ? "right" : `WRONG ${run.answer.slice(0, 600)}`}, ${run.toolCalls} calls, ${run.tokens} tokens, ${run.toolSeconds.toFixed(1)}s`);
          bench.push(run);
        }
      }
    }
  } finally {
    await site.close();
    rmSync(home, { recursive: true, force: true });
  }
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const toolLists = {
    screenToolsBytes: bytes(CLOUD_COMPUTER_TOOLS),
    pageToolsAddBytes: bytes(computerToolsFor({ features: { pageTools: true } } as AppConfig)) - bytes(CLOUD_COMPUTER_TOOLS),
  };
  const ordered = TASKS.flatMap((task) => runs.filter((run) => run.task === task));
  const found = cuts(bench);
  writeFileSync(join(out, "results.json"), `${JSON.stringify({ runs: ordered, bench, cuts: found, variants, toolLists }, null, 2)}\n`);
  const summary = [
    ...(bench.length ? ["## The task set, scripted paths (not model behaviour)", "", `${repeats} runs of each task and path, alternating. Median, then lowest to highest, over the runs that ended right.`, "", benchTable(bench), "", cutTable(found), "## One reading against one picture", "", readingTable(bench), ""] : []),
    ...(ordered.length ? ["## Per task", "", summaryTable(ordered), ""] : []),
    ...(variants.length ? ["## Screenshot sizes", "", "| Variant | JPEG bytes | Base64 in the tool result | Image tokens | Seconds |", "| --- | ---: | ---: | ---: | ---: |",
      ...variants.map((variant) => `| ${variant.label} | ${variant.bytes} | ${variant.base64} | ${variant.tokens} | ${fixed(variant.seconds, 3)} |`), ""] : []),
    `Screen tool definitions at the commit this ran on: ${toolLists.screenToolsBytes} bytes. The page tools add ${toolLists.pageToolsAddBytes} bytes to every request.`, "",
    ...(ordered.length ? ["## Per step", "", ...ordered.flatMap((run) => [stepTable(run), ""])] : []),
  ].join("\n");
  writeFileSync(join(out, "summary.md"), summary);
  console.log(summary);
  console.log(`\nwrote ${out}`);
  const every = [...ordered, ...bench];
  process.exit(every.length && every.every((run) => run.correct) ? 0 : 1);
}

if (import.meta.main) await main();
