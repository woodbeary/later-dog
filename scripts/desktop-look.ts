import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { launchVerificationServer, runControlLaterDog, type VerificationServer } from "./control-laterdog.ts";
import { compare, table, type Budget, type BudgetLine, type Comparison } from "./desktop-perf-budget.ts";
import { readMeasures, type PerfResult } from "./desktop-perf-measures.ts";
import { agentBrowser, ensureUiBrowser, installedChrome, sessionEnv, UI_TOOLS_DIR } from "./testing/control-laterdog-ui.ts";
import { fixtureApi, mountPreview, REPO_ROOT, type MountedPreview } from "./testing/preview-fixture.ts";
import { closeBrowserSession } from "../server/browser-engine.ts";

export const BUDGET_FILE = join(REPO_ROOT, "scripts", "desktop-perf.budget.json");
const DOG = "Pepper";
const VIEWPORT = ["1440", "900"];
const SYSTEM_BROWSERS = ["/usr/bin/chromium"];
const TEST_RUNNER_ENV = /^(?:NODE_ENV|TEST|MODE|DEV|PROD|VITEST.*)$/;
const PERF_TIMEOUT_MS = 15 * 60_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;
export const KEEPING_UP_CALIBRATION_MS = 300;
const HOLDS_WHEN_BUSY = /^(?:counted\.typing\.|landing\.following\.rowsAboveMovedPx$|landing\.scrolledUp\.rowsInViewMovedPx$)/;
const HELD_BY_THE_GATE = /^counted\.(?:typing|otherDogsWorking)\./;
const ANIMATIONS_DONE = "document.getAnimations().every((animation) => animation.playState !== 'running' || animation.effect.getTiming().iterations === Infinity)";

export const SKINS = [["light", "daylight"], ["dark", "midnight"]] as const;
export const SCREENS = ["chat", "sidebar", "computer-panel", "settings"] as const;
export type Screen = (typeof SCREENS)[number];
type Tone = (typeof SKINS)[number][0];

const SELECTORS: Record<Screen, string> = {
  "chat": "main",
  "sidebar": "aside:has([data-sidebar-bot-row])",
  "computer-panel": "aside[role=\"dialog\"]",
  "settings": "[aria-labelledby=\"app-settings-title\"]",
};

export interface Shot {
  screen: Screen;
  tone: Tone;
  file: string;
  bytes: number;
  problem?: string;
}

export interface LookResult {
  commit: string;
  changedFiles: number;
  platform: string;
  shots: Shot[];
  pageErrors: string[];
  budget: Budget;
  perf: { result: PerfResult | null; output: string };
}

export function redrawBudget(budget: Budget): Budget {
  return { lines: budget.lines.filter((line) => line.kind === "count" && (line.measure.startsWith("counted.") || line.measure.endsWith("MovedPx"))) };
}

export function gateBudget(budget: Budget): Budget {
  return { lines: redrawBudget(budget).lines.filter((line) => HELD_BY_THE_GATE.test(line.measure)) };
}

export function redrawTestSkip(browser: string | null, playwright: boolean, forced: boolean): string | null {
  if (!playwright) return "playwright-core is not installed";
  return browser || forced ? null : "no Chromium found; set PERF_BROWSER, or LATERDOG_UI_E2E=1 to install the pinned browser";
}

export function judgedLines(budget: Budget, result: PerfResult): { lines: BudgetLine[]; note: string | null } {
  const { lines } = redrawBudget(budget);
  const calibration = result.calibration?.ms;
  if (calibration !== undefined && calibration <= KEEPING_UP_CALIBRATION_MS) return { lines, note: null };
  const held = lines.filter((line) => HOLDS_WHEN_BUSY.test(line.measure));
  const left = lines.filter((line) => !held.includes(line));
  return {
    lines: held,
    note: `This computer was too slow or busy to judge ${left.length} lines (calibration ${calibration ?? "not measured"} ms, limit ${KEEPING_UP_CALIBRATION_MS} ms): ${left.map((line) => line.label).join("; ")}.`,
  };
}

export function judge(budget: Budget, result: PerfResult): { comparison: Comparison; note: string | null } {
  const { lines, note } = judgedLines(budget, result);
  return { comparison: compare({ lines }, readMeasures(result)), note };
}

export function readBudget(path = BUDGET_FILE): Budget {
  return JSON.parse(readFileSync(path, "utf8")) as Budget;
}

export function findBrowser(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync, toolsDir = UI_TOOLS_DIR): string | null {
  const named = [env.PERF_BROWSER, env.AGENT_BROWSER_EXECUTABLE_PATH, ...SYSTEM_BROWSERS].map((path) => path?.trim());
  return named.find((path): path is string => Boolean(path) && exists(path!)) ?? installedChrome(toolsDir);
}

export function hasPlaywright(root = REPO_ROOT): boolean {
  try {
    createRequire(join(root, "package.json")).resolve("playwright-core");
    return true;
  } catch {
    return false;
  }
}

export function productionEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !TEST_RUNNER_ENV.test(name)));
}

function run(args: string[], timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: REPO_ROOT, env: productionEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk: Buffer) => { output = (output + String(chunk)).slice(-200_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => { output += `\nstopped after ${timeoutMs / 60_000} minutes`; child.kill("SIGKILL"); }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); done({ code: 1, output: `${output}\n${error.message}` }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code: code ?? 1, output }); });
  });
}

export async function buildRenderer(outDir: string): Promise<void> {
  const built = await run([join(REPO_ROOT, "node_modules/vite/bin/vite.js"), "build", "--outDir", outDir, "--emptyOutDir"], BUILD_TIMEOUT_MS);
  if (built.code !== 0) throw new Error(`vite build failed:\n${built.output.slice(-4_000)}`);
}

export async function runPerf(options: { dist: string; browser: string; out: string; label: string; args: string[] }): Promise<{ code: number; output: string; result: PerfResult | null }> {
  rmSync(options.out, { force: true });
  const ran = await run(["--experimental-strip-types", join(REPO_ROOT, "scripts/desktop-perf.ts"),
    "--playwright", REPO_ROOT, "--browser", options.browser, "--dist", options.dist,
    "--label", options.label, "--out", options.out, ...options.args], PERF_TIMEOUT_MS);
  let result: PerfResult | null = null;
  try {
    result = JSON.parse(readFileSync(options.out, "utf8")) as PerfResult;
  } catch {}
  return { ...ran, result };
}

export function lookVerdict(look: LookResult): { pass: boolean; reasons: string[] } {
  const missing = SKINS.flatMap(([tone]) => SCREENS.flatMap((screen) => {
    const shot = look.shots.find((candidate) => candidate.screen === screen && candidate.tone === tone);
    return shot && shot.bytes > 0 && !shot.problem ? [] : [`no picture of ${screen} in ${tone}${shot?.problem ? ` (${shot.problem})` : ""}`];
  }));
  const speed = look.perf.result
    ? judge(look.budget, look.perf.result).comparison.results
        .filter((line) => line.verdict === "FAIL")
        .map((line) => `${line.line.label}: ${line.measured ?? "not measured"}, budget ${line.limit}`)
    : ["the speed measures did not run"];
  const reasons = [...missing, ...look.pageErrors.map((error) => `page error: ${error}`), ...speed];
  return { pass: reasons.length === 0, reasons };
}

export function renderReport(look: LookResult): string {
  const verdict = lookVerdict(look);
  const cell = (screen: Screen, tone: Tone) => {
    const shot = look.shots.find((candidate) => candidate.screen === screen && candidate.tone === tone);
    return shot && shot.bytes > 0 && !shot.problem ? `![${screen} ${tone}](${shot.file})` : `missing${shot?.problem ? `: ${shot.problem}` : ""}`;
  };
  const speed = look.perf.result ? judge(look.budget, look.perf.result) : null;
  return [
    "# Look and speed",
    "",
    `LOOK: ${verdict.pass ? "PASS" : "FAIL"}`,
    "",
    `Commit ${look.commit}${look.changedFiles ? ` with ${look.changedFiles} changed or untracked file(s)` : ""}, ${look.platform}. An invented fixture, never a real dog.`,
    ...(verdict.reasons.length ? ["", ...verdict.reasons.map((reason) => `- ${reason}`)] : []),
    "",
    "## Look",
    "",
    "Nobody has judged these pictures: the verdict only says they were taken and the page threw no error.",
    "",
    "| Screen | Light | Dark |",
    "|---|---|---|",
    ...SCREENS.map((screen) => `| ${screen} | ${cell(screen, "light")} | ${cell(screen, "dark")} |`),
    "",
    "## Speed lines that decide the verdict",
    "",
    "Redraw counts and pixels moved.",
    ...(speed?.note ? ["", speed.note] : []),
    "",
    "```",
    speed ? table(speed.comparison) : "not measured",
    "```",
    "",
    "## Everything the quick check printed",
    "",
    "Lines left out of the table above, task times among them, do not decide the verdict.",
    "",
    "```",
    look.perf.output.trim().slice(-6_000),
    "```",
    "",
  ].join("\n");
}

async function shoot(out: string, note: (line: string) => void): Promise<{ shots: Shot[]; pageErrors: string[]; chrome: string | null }> {
  const { binary, chrome } = await ensureUiBrowser(process.env, note);
  const shots: Shot[] = [];
  const pageErrors: string[] = [];
  let fixture: VerificationServer | undefined;
  let preview: MountedPreview | undefined;
  let env: NodeJS.ProcessEnv | undefined;
  try {
    fixture = await launchVerificationServer(process.env, undefined, undefined, { binaryPath: binary, executablePath: chrome ?? "" });
    const url = fixture.info.url;
    const api = fixtureApi(url);
    await api("PATCH", "/api/config", { language: "en", onboarding: { completedAt: new Date().toISOString(), version: 2 } });
    const { bot } = await api("POST", "/api/bots", { name: DOG }) as { bot: { id: string; threadId: string } };
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Where does the release stand?", threadId: bot.threadId, sendId: randomUUID().replaceAll("-", "") });
    await runControlLaterDog(["wait", "--bot", bot.id, "--timeout", "90", "--url", url]);
    preview = await mountPreview(fixture, { entry: "/scripts/testing/threads-preview.tsx", route: "/__threads.html", title: "Isolated later.dog Chat", logLevel: "warn" });
    env = { ...sessionEnv({ home: fixture.info.dataDir, session: `laterdog-look-${new URL(url).port}`, chrome }), AGENT_BROWSER_DEFAULT_TIMEOUT: "90000" };
    const browserEnv = env;
    const page = (...args: string[]) => agentBrowser(binary, browserEnv, args, 120_000);
    const until = (expression: string) => page("wait", "--fn", expression);
    const script = (code: string) => page("eval", code);
    const present = (selector: string) => `!!document.querySelector(${JSON.stringify(selector)})`;
    const click = async (selector: string) => {
      await until(present(selector));
      await script(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
    };
    const previewUrl = preview.previewUrl;
    const load = async (skin: string) => {
      await script(`localStorage.setItem("laterdog-skin", ${JSON.stringify(skin)}); true`);
      await page("open", previewUrl);
      await until(`document.documentElement.dataset.skin === ${JSON.stringify(skin)} && !document.querySelector('[data-launch-splash="shown"]')`);
      await click(`[data-sidebar-bot-row="${bot.id}"]`);
      await until(present(`textarea[aria-label="Message ${DOG}"]`));
      await until(present("main [data-mid]"));
    };
    await page("open", previewUrl).catch(() => page("open", previewUrl));
    await page("set", "viewport", ...VIEWPORT);
    for (const [tone, skin] of SKINS) {
      const take = async (screen: Screen, reach: () => Promise<unknown>) => {
        const file = `${screen}-${tone}.png`;
        try {
          await reach();
          await until(ANIMATIONS_DONE);
          await page("wait", "800");
          await page("screenshot", SELECTORS[screen], join(out, file));
          shots.push({ screen, tone, file, bytes: statSync(join(out, file)).size });
        } catch (error) {
          shots.push({ screen, tone, file, bytes: 0, problem: (error instanceof Error ? error.message : String(error)).split("\n")[0] });
        }
        note(`${screen} ${tone}: ${shots.at(-1)!.problem ?? "taken"}`);
      };
      await load(skin);
      await take("chat", () => until(present("main")));
      await take("sidebar", () => until(present(SELECTORS.sidebar)));
      await take("computer-panel", async () => {
        await click("[data-chathead-pill]");
        await click("[data-simple-tab=\"computer\"]");
        await until(present("[data-simple-tab=\"computer\"][aria-selected=\"true\"]"));
      });
      await take("settings", async () => {
        await load(skin);
        await script("const mac = /Mac/.test(navigator.platform); window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: mac, ctrlKey: !mac, bubbles: true })); true");
        await until(present(SELECTORS.settings));
      });
      const seen = await page("errors").catch(() => ({}));
      for (const error of (seen as { errors?: Array<{ text?: string }> }).errors ?? []) pageErrors.push((error.text ?? JSON.stringify(error)).split("\n")[0]!.slice(0, 200));
    }
  } finally {
    if (env && !await closeBrowserSession(binary, env)) await agentBrowser(binary, env, ["close"], 15_000).catch(() => {});
    await preview?.close();
    await fixture?.close();
  }
  return { shots, pageErrors: [...new Set(pageErrors)], chrome };
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { out: { type: "string" }, dist: { type: "string" } } });
  if (!values.out) {
    console.error("usage: node --experimental-strip-types scripts/desktop-look.ts --out DIR [--dist BUILT_RENDERER]");
    return 2;
  }
  if (!hasPlaywright()) {
    console.error("playwright-core is not installed; run pnpm install");
    return 2;
  }
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const note = (line: string) => console.error(`desktop-look: ${line}`);
  const { shots, pageErrors, chrome } = await shoot(out, note);
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-desktop-look-"));
  let perf: LookResult["perf"] = { result: null, output: "" };
  try {
    const browser = findBrowser() ?? chrome;
    if (!browser) perf.output = "no Chromium found; set PERF_BROWSER";
    else {
      const dist = values.dist ? resolve(values.dist) : join(scratch, "dist");
      if (!values.dist) {
        note("building the renderer");
        await buildRenderer(dist);
      }
      note("running the quick speed check");
      perf = await runPerf({ dist, browser, out: join(out, "perf.json"), label: "look", args: ["--budget", "--budget-quick"] });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const look: LookResult = {
    commit: git("rev-parse", "--short=9", "HEAD"),
    changedFiles: git("status", "--porcelain").split("\n").filter(Boolean).length,
    platform: `${process.platform} ${process.arch}`,
    shots,
    pageErrors,
    budget: readBudget(),
    perf,
  };
  writeFileSync(join(out, "report.md"), renderReport(look));
  const verdict = lookVerdict(look);
  console.log(`${join(out, "report.md")}\nLOOK: ${verdict.pass ? "PASS" : "FAIL"}`);
  for (const reason of verdict.reasons) console.log(`- ${reason}`);
  return verdict.pass ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
