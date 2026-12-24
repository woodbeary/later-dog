import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { RemoteExec } from "../../server/cloud-computer-tools.ts";
import { TASK_NAMES, type TaskName } from "./bench-tasks.ts";
import { FIXTURE_ANSWERS, startFixtureSite } from "./fixture-site.ts";
import { Cdp, computerRun, cuts, cutTable, finish, PAGE_SCRIPTS, PageDriver, readingTable, SCREEN_SCRIPTS, ScreenDriver, ToolCaller, type ComputerMode, type Step } from "./measure.ts";
import { chromiumPath, headlessBrowser } from "./no-vision.ts";

const READING = [
  'link "Shipping policy" [e1]', 'textbox "Full name" [e2]', 'textbox "Email" [e3]', 'textbox "Phone" [e4]', 'select "Topic" [e5]',
  'textbox "Message" [e6]', 'button "Send message" [e7]', 'textbox "Username" [e8]', 'password "Password" [e9]', 'button "Sign in" [e10]',
  "The heating element is covered for 27 months", 'button "Show gift card code" [e11]', 'button "Choose region" [e12]',
  `option "${FIXTURE_ANSWERS.menu.region}" [e13]`, `${FIXTURE_ANSWERS.reserve.item} button "Reserve" [e14]`,
].join("\n");

const jpeg = (width: number, height: number) => {
  const bytes = Buffer.alloc(120);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]);
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes.toString("base64");
};

const computer: RemoteExec = async (command) => {
  const stdout = command.includes("scrot") ? jpeg(1024, 640) : JSON.stringify({ ok: true, text: READING });
  return { ok: true, exitCode: 0, stdout, stderr: "" };
};

const shown = { evaluate: async () => ({ x: 100, y: 100, visible: true, scrolled: 0, height: 720 }), settle: async () => {} } as unknown as Cdp;
const tools = (caller: ToolCaller) => caller.steps.map((step) => step.tool);
const origin = "http://127.0.0.1:1";

describe("the measure script's drivers over the real computer tool", () => {
  it("gives the page tools to the page paths and refuses them to the screen paths", async () => {
    for (const mode of ["page", "page + run"] as const) {
      await expect(new ToolCaller(mode, computer).call("page_read")).resolves.toContain("Shipping policy");
    }
    for (const mode of ["screen capped", "screen capped + run"] as const) {
      await expect(new ToolCaller(mode, computer).call("page_read")).rejects.toThrow(/Unknown cloud computer tool/);
    }
  });

  it("counts a picture by its pixels and text by its bytes", async () => {
    const caller = new ToolCaller("screen capped", computer);
    await caller.call("screenshot");
    const [step] = caller.steps;
    expect(step!.imageTokens).toBe(874);
    expect(step!.tokens).toBe(874 + Math.ceil((step!.argBytes + step!.textBytes) / 4));
    expect(caller.images).toHaveLength(1);
  });

  it("batches page actions only where there are two or more", async () => {
    const caller = new ToolCaller("page + run", computer);
    const page = new PageDriver(caller, true);
    await page.act([{ action: "page_click", ref: "e1" }]);
    await page.act([{ action: "page_fill", ref: "e2", text: "a" }, { action: "page_click", ref: "e3" }]);
    expect(tools(caller)).toEqual(["page_click", "run_actions"]);
  });

  it("presses every page script through the tools, and answers the dialog from the click's words without a picture", async () => {
    const expected: Record<TaskName, string[]> = {
      find: ["page_open", "page_click"],
      form: ["page_open", "page_fill", "page_fill", "page_fill", "page_select", "page_fill", "page_click"],
      table: ["page_open", "page_fill", "page_fill", "page_click"],
      guide: ["page_open"],
      dialog: ["page_open", "page_click", "key_press", "page_read"],
      menu: ["page_open", "page_click", "page_click"],
      reserve: ["page_open", "page_click"],
      stores: ["page_open", "page_open"],
    };
    for (const task of TASK_NAMES) {
      const caller = new ToolCaller("page", computer);
      await PAGE_SCRIPTS[task](new PageDriver(caller, false), origin);
      expect([task, tools(caller)]).toEqual([task, expected[task]]);
    }
  }, 30_000);

  it("looks after each screen action, and batches instead of looking on the run path", async () => {
    const plain = new ToolCaller("screen capped", computer);
    await SCREEN_SCRIPTS.dialog(new ScreenDriver(plain, shown, false), origin);
    expect(tools(plain)).toEqual(["open_url", "screenshot", "click", "screenshot", "key_press", "screenshot"]);
    const run = new ToolCaller("screen capped + run", computer);
    await SCREEN_SCRIPTS.form(new ScreenDriver(run, shown, true), origin);
    expect(tools(run)).toEqual(["open_url", "screenshot", "run_actions"]);
  }, 30_000);
});

describe("what the summary says about the two pairs", () => {
  const step = (tool: string, tokens: number): Step => ({ turn: 1, tool, argBytes: 0, textBytes: 0, imageBytes: 0, imageTokens: 0, tokens, seconds: 1 });
  const runOf = (task: TaskName, mode: ComputerMode, steps: Step[]) => ({ ...finish(task, mode, steps, "", true), repeat: 1 });
  const runs = [
    runOf("find", "screen capped", [step("open_url", 40), step("screenshot", 875)]),
    runOf("find", "page", [step("page_open", 646), step("page_click", 204)]),
    runOf("find", "screen capped + run", [step("run_actions", 900)]),
    runOf("find", "page + run", [step("page_open", 646), step("page_click", 204)]),
    runOf("form", "screen capped + run", [step("run_actions", 900)]),
    runOf("form", "page + run", [step("run_actions", 300)]),
  ];

  it("names which side used run_actions, on the batched pair only", () => {
    const [plain, batched] = cuts(runs);
    expect(batched!.batched).toEqual({ screen: ["find", "form"], page: ["form"] });
    expect(cutTable([batched!])).toContain("run_actions was used by the screen side on 2 of 2 tasks and by the page side on 1 (form).");
    expect(cutTable([plain!])).not.toContain("run_actions was used");
  });

  it("sets each task's first page reading beside one picture", () => {
    expect(readingTable(runs)).toContain("| find | 646 | 875 |");
    expect(readingTable(runs)).not.toContain("| form |");
  });
});

const desktop = headlessBrowser.available() && ["Xvfb", "xdotool", "scrot", "xclip"].every((name) => spawnSync("bash", ["-c", `command -v ${name}`]).status === 0);

describe.skipIf(!desktop)("a bench run on a real desktop", () => {
  let xvfb: ChildProcess;
  let site: Awaited<ReturnType<typeof startFixtureSite>>;
  let display = "";
  let out = "";
  beforeAll(async () => {
    let number = 500 + Math.floor(Math.random() * 400);
    while (existsSync(`/tmp/.X11-unix/X${number}`)) number++;
    display = `:${number}`;
    xvfb = spawn("Xvfb", [display, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], { stdio: "ignore" });
    const deadline = Date.now() + 20_000;
    while (!existsSync(`/tmp/.X11-unix/X${number}`) && Date.now() < deadline) await new Promise((settle) => setTimeout(settle, 100));
    site = await startFixtureSite();
    out = mkdtempSync(join(tmpdir(), "laterdog-bench-test-"));
  }, 60_000);
  afterAll(async () => {
    xvfb?.kill("SIGTERM");
    await site?.close();
    if (out) rmSync(out, { recursive: true, force: true });
  });

  it.each(["page + run", "screen capped + run"] as const)("ends the dialog and table tasks right on the %s path", async (mode) => {
    for (const task of ["dialog", "table"] as const) {
      const run = await computerRun({ mode, task, repeat: 2, origin: site.origin, chromium: chromiumPath()!, display, out });
      expect([task, run.answer, run.correct]).toEqual([task, "end state matches", true]);
    }
  }, 120_000);
});
