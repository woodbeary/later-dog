import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlLaterDog } from "../control-laterdog.ts";
import { UI_TOOLS_DIR } from "./control-laterdog-ui.ts";
import { fixtureApi } from "./preview-fixture.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const binary = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const enabled = process.env.LATERDOG_UI_E2E === "1" || Boolean(binary);
if (!enabled) console.info("skipping sidebar menu layer UI e2e: set LATERDOG_UI_E2E=1 to install the pinned browser");

const UNREAD_DOGS = 20;
const ACCOUNT_MENU = "[data-sidebar-footer] [role=\"menu\"]";
const SUPPORT_MENU = "[data-menu-flyout] > .popover-menu";
const UNREAD_PILL = "[data-more-unreads=\"below\"]";
const RESIZE_EDGE = "[data-sidebar-resize]";

const hitsWhereOverlapping = (cover: string, under: string) => `((cover, under) => {
  const top = document.querySelector(cover)?.getBoundingClientRect();
  const low = document.querySelector(under)?.getBoundingClientRect();
  if (!top || !low) return { missing: top ? under : cover };
  const left = Math.max(top.left, low.left) + 1;
  const right = Math.min(top.right, low.right) - 1;
  const upper = Math.max(top.top, low.top) + 1;
  const lower = Math.min(top.bottom, low.bottom) - 1;
  if (right < left || lower < upper) return { apart: true };
  const hits = new Set();
  for (let x = left; x <= right; x += Math.max(1, (right - left) / 6)) {
    for (let y = upper; y <= lower; y += Math.max(1, (lower - upper) / 3)) {
      const hit = document.elementFromPoint(x, y);
      hits.add(hit?.closest(cover) ? "menu" : hit?.closest(under) ? "under the menu" : hit?.tagName ?? "nothing");
    }
  }
  return { hits: [...hits].sort() };
})(${JSON.stringify(cover)}, ${JSON.stringify(under)})`;

const takesItsOwnCentre = (selector: string) => `((selector) => {
  const box = document.querySelector(selector)?.getBoundingClientRect();
  if (!box) return null;
  return Boolean(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest(selector));
})(${JSON.stringify(selector)})`;

const clickFirst = (selector: string) => `(() => {
  const target = document.querySelector(${JSON.stringify(selector)});
  if (!target) return false;
  target.click();
  return true;
})()`;

(enabled ? it : it.skip)("an open sidebar menu sits above the unread pill and the resize edge, and neither takes a click under it", async () => {
  let child: ChildProcess | undefined;
  let info: { ui: string; url: string } | undefined;
  try {
    let stdout = "", stderr = "";
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-laterdog.ts"), "ui", "launch"], {
      cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    child.on("error", error => { stderr += error.message; });
    await expect.poll(() => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`UI launcher exited: ${stderr}`);
      try { info = JSON.parse(stdout); return Boolean(info?.ui); } catch { return false; }
    }, { timeout: binary ? 180_000 : 600_000, interval: 250 }).toBe(true);
    const ui = (verb: string, ...args: string[]) => runControlLaterDog(["ui", verb, "--ui", info!.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const api = fixtureApi(info!.url);

    for (let index = 1; index <= UNREAD_DOGS; index += 1) {
      const created = await runControlLaterDog(["new-bot", "--name", `Unread ${index}`, "--url", info!.url]) as { bot: { id: string } };
      await api("PATCH", `/api/bots/${created.bot.id}`, { unread: true });
    }
    await expect.poll(() => evaluate(takesItsOwnCentre(UNREAD_PILL)), { timeout: 30_000 }).toBe(true);

    expect(await evaluate(clickFirst("button:has(> [data-sidebar-profile])"))).toBe(true);
    await expect.poll(() => evaluate(hitsWhereOverlapping(ACCOUNT_MENU, UNREAD_PILL)), { timeout: 5_000 }).toEqual({ hits: ["menu"] });

    expect(await evaluate(clickFirst(`${ACCOUNT_MENU} [role="menuitem"][aria-haspopup="menu"]`))).toBe(true);
    await expect.poll(() => evaluate(hitsWhereOverlapping(SUPPORT_MENU, RESIZE_EDGE)), { timeout: 5_000 }).toEqual({ hits: ["menu"] });

    expect(await evaluate(clickFirst("button:has(> [data-sidebar-profile])"))).toBe(true);
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(ACCOUNT_MENU)}))`), { timeout: 5_000 }).toBe(false);
    expect(await evaluate(takesItsOwnCentre(UNREAD_PILL))).toBe(true);
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
  }
}, binary ? 300_000 : 720_000);
