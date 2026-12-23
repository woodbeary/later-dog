import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildRenderer, findBrowser, hasPlaywright, readBudget, runPerf, steadyBudget } from "./desktop-look.ts";

const forced = process.env.LATERDOG_UI_E2E === "1";
const browser = findBrowser();
const enabled = forced && hasPlaywright() && browser !== null;
if (!enabled) {
  console.log(`skipping the desktop redraw budget: ${!forced ? "set LATERDOG_UI_E2E=1" : !hasPlaywright() ? "playwright-core is not installed" : "no Chromium found; set PERF_BROWSER"}`);
}

describe.skipIf(!enabled)("the desktop redraws no more than its budget", () => {
  it("builds the window and holds every redraw and pixel line", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "laterdog-perf-budget-"));
    try {
      const dist = join(scratch, "dist");
      await buildRenderer(dist);
      const budget = join(scratch, "budget.json");
      writeFileSync(budget, JSON.stringify(steadyBudget(readBudget())));
      const ran = await runPerf({ dist, browser: browser!, out: join(scratch, "result.json"), label: "gate", args: ["--budget", budget] });
      expect(ran.output, ran.output).not.toContain("BUDGET: FAIL");
      expect(ran.output, ran.output).toContain("BUDGET: PASS");
      expect(ran.code, ran.output).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 25 * 60_000);
});
