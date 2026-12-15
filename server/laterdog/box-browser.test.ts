import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SHOW_BROWSER } from "./box-browser.ts";

const CONTAINER = fileURLToPath(new URL("../../deploy/laterdog/computers/container/", import.meta.url));

const PROGRAMS = {
  xdotool: `case "$*" in
    getdisplaygeometry) [ ! -e dark ] ;;
    "search --onlyvisible --class chromium") [ -e visible ] ;;
    "search --onlyvisible --class chromium windowactivate") echo "keyboard" >> log; touch active ;;
    getactivewindow) [ -e active ] ;;
    windowactivate*) echo "restore $2" >> log; touch visible active ;;
  esac`,
  xprop: `[ -e minimised ] && echo "_NET_CLIENT_LIST(WINDOW): window id # 0x1200004"; true`,
  pgrep: `echo "$*" > asked
  if [ -e quitting ]; then left=$(cat quitting); if [ "$left" -gt 0 ]; then echo $((left - 1)) > quitting; exit 0; fi; rm quitting; fi
  if [ -e arriving ]; then left=$(cat arriving); if [ "$left" -gt 0 ]; then echo $((left - 1)) > arriving; exit 1; fi; rm arriving; touch process visible active; fi
  [ -e process ]`,
  chromium: `echo "start $*" >> log; touch process visible active`,
  sleep: `/bin/sleep 0.02`,
};

let box: string;
let home: string;

const LOOKS: Record<string, string> = { quitting: "3", arriving: "2" };
const is = (...states: string[]) => { for (const state of states) writeFileSync(join(box, state), LOOKS[state] ?? ""); };
const log = () => existsSync(join(box, "log")) ? readFileSync(join(box, "log"), "utf8").trim().split("\n") : [];
const show = () => spawnSync("bash", ["-c", SHOW_BROWSER], { cwd: box, env: { PATH: `${join(box, "bin")}:/usr/bin:/bin`, HOME: home, LATERDOG_PAGE_CDP_PORT: "9304" }, encoding: "utf8" });

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "laterdog-box-browser-"));
  home = join(box, "dogs", "scout", "home");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(box, "bin"));
  for (const [name, body] of Object.entries(PROGRAMS)) {
    writeFileSync(join(box, "bin", name), `#!/bin/bash\ncd ${JSON.stringify(box)}\n${body}\n`);
    chmodSync(join(box, "bin", name), 0o755);
  }
});

afterEach(() => { rmSync(box, { recursive: true, force: true }); });

describe("the browser on a dog's cloud screen", () => {
  it("is left alone while it shows and has the keyboard", () => {
    is("process", "visible", "active");
    expect(show().status).toBe(0);
    expect(log()).toEqual([]);
  });

  it("gets the keyboard when it shows without it", () => {
    is("process", "visible");
    expect(show().status).toBe(0);
    expect(log()).toEqual(["keyboard"]);
  });

  it("comes back from being minimised without a second browser", () => {
    is("process", "minimised");
    expect(show().status).toBe(0);
    expect(log()).toEqual(["restore 0x1200004"]);
  });

  it("starts again on the dog's own pages once the closed one is gone", () => {
    is("quitting");
    expect(show().status).toBe(0);
    const profile = join(box, "dogs", "scout", "chromium");
    expect(log()).toEqual([`start --user-data-dir=${profile} --start-maximized --remote-debugging-port=9304 --remote-debugging-address=127.0.0.1`]);
    expect(readFileSync(join(box, "asked"), "utf8").trim()).toBe(`-f -- --user-data-dir=${profile}`);
  });

  it("is not started a second time while the box itself is just starting it", () => {
    is("arriving");
    expect(show().status).toBe(0);
    expect(log()).toEqual([]);
  });

  it("is left to the box on a screen whose display is gone", () => {
    is("dark");
    expect(show().status).toBe(1);
    expect(log()).toEqual([]);
  });

  it("opens a window when the browser keeps running without one", () => {
    is("process");
    expect(show().status).toBe(0);
    expect(log()).toHaveLength(1);
    expect(log()[0]).toMatch(/^start /);
  });

  it("starts with every switch the box opens it with", () => {
    const agent = readFileSync(join(CONTAINER, "box-agent.mjs"), "utf8");
    const opened = /"chromium", (`--user-data-dir=[^\]]+)\]/.exec(agent)![1]!;
    const switches = (text: string) => [...new Set([...text.matchAll(/--[a-z][a-z-]+/g)].map((match) => match[0]))];
    const ours = switches(`${SHOW_BROWSER.split("\n").find((line) => line.includes("nohup chromium"))} ${readFileSync(join(CONTAINER, "chromium-flags"), "utf8")}`);
    expect(switches(opened).length).toBeGreaterThan(5);
    expect(switches(opened).filter((name) => !ours.includes(name))).toEqual([]);
    expect(agent).toContain('const dogHome = (dog) => join(dogDir(dog), "home");');
    expect(agent).toContain('const profile = join(dogDir(dog), "chromium");');
  });
});
