import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../server/browser-engine.ts";
import { table } from "./desktop-perf-budget.ts";
import { buildRenderer, findBrowser, hasPlaywright, judge, otherLines, readBudget, redrawBudget, redrawTestSkip, runPerf } from "./desktop-look.ts";
import { ensureUiBrowser, UI_TOOLS_DIR } from "./testing/control-laterdog-ui.ts";

const browser = findBrowser();
const driver = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const skip = redrawTestSkip(browser, hasPlaywright(), process.env.LATERDOG_UI_E2E === "1", driver);
if (skip) console.log(`skipping the desktop redraw budget: ${skip}`);

describe.skipIf(skip !== null)("the desktop redraws no more than its budget", () => {
  it("builds the window and holds the typing and other-dogs redraw lines", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "laterdog-perf-budget-"));
    try {
      const chrome = browser ?? (await ensureUiBrowser(process.env, console.log)).chrome;
      expect(chrome, "no Chromium found and none could be installed; set PERF_BROWSER").toBeTruthy();
      const dist = join(scratch, "dist");
      await buildRenderer(dist);
      const budget = join(scratch, "budget.json");
      writeFileSync(budget, JSON.stringify(redrawBudget(readBudget())));
      const ran = await runPerf({ dist, browser: chrome!, out: join(scratch, "result.json"), label: "gate", args: ["--budget", budget] });
      console.log(ran.output.trim().slice(-4_000));
      expect(ran.result, ran.output).not.toBeNull();
      console.log(["Lines printed for reading, which do not decide this test:", ...otherLines(readBudget(), ran.result!)].join("\n"));
      const comparison = judge(readBudget(), ran.result!);
      const report = table(comparison);
      console.log(["Lines that decide this test:", report].join("\n"));
      expect(comparison.results.length, report).toBeGreaterThan(0);
      expect(comparison.ok, report).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 25 * 60_000);
});
