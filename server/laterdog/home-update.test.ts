import { describe, expect, it } from "vitest";

import { createHomeUpdate, RELEASE_ASKS_EVERY_MS, RESTART_ASK_LASTS_MS, RESTART_HOLDER, WAITING_ASKS, WAITING_WINDOW_MS } from "./home-update.ts";

const { DEV_CODE_POLL_MS } = await import(new URL("../../deploy/laterdog/home/runtime/dev-code.mjs", import.meta.url).href) as { DEV_CODE_POLL_MS: number };

function update() {
  let at = 1_000_000;
  const held: Array<{ holder: string; forMs: number }> = [];
  const lines: string[] = [];
  const noted: string[] = [];
  const switching = { on: false };
  const home = createHomeUpdate({
    now: () => at,
    hold: (holder, forMs) => { held.push({ holder, forMs }); },
    switching: () => switching.on,
    log: (line) => lines.push(line),
    noted: (event, fields) => noted.push(`${event} ${JSON.stringify(fields)}`),
  });
  const runtimeAsks = (times: number) => { for (let ask = 0; ask < times; ask += 1) { at += RELEASE_ASKS_EVERY_MS; home.activityAsked(); } };
  return { home, held, lines, noted, switching, runtimeAsks, pass: (ms: number) => { at += ms; } };
}

const working = { busy: true, restartCuts: true, nextAt: null };

describe("a release that waits on a home whose dogs are always working", () => {
  it("counts on the home runtime asking every 3 s while a release waits", () => {
    expect(RELEASE_ASKS_EVERY_MS).toBe(DEV_CODE_POLL_MS);
    expect(WAITING_ASKS * RELEASE_ASKS_EVERY_MS).toBeLessThan(WAITING_WINDOW_MS);
  });

  it("shows as waiting once the runtime keeps asking whether dogs are working", () => {
    const { home, runtimeAsks } = update();
    expect(home.view()).toEqual({ waiting: false, restarting: false });
    runtimeAsks(WAITING_ASKS);
    expect(home.view()).toEqual({ waiting: true, restarting: false });
  });

  it("does not take the home service's check once a minute for a waiting release", () => {
    const { home, pass } = update();
    for (let minute = 0; minute < 10; minute += 1) {
      home.activityAsked();
      home.activityAsked();
      home.activityAsked();
      pass(60_000);
    }
    expect(home.view().waiting).toBe(false);
  });

  it("stops showing once the asking stops", () => {
    const { home, runtimeAsks, pass } = update();
    runtimeAsks(WAITING_ASKS);
    pass(WAITING_WINDOW_MS + 1);
    expect(home.view().waiting).toBe(false);
  });

  it("keeps saying dogs are working until the owner asks to restart", () => {
    const { home, runtimeAsks } = update();
    runtimeAsks(WAITING_ASKS);
    expect(home.answer(working)).toEqual(working);
  });

  it("on the owner's ask holds new turns and tells the runtime a restart cuts nothing", () => {
    const { home, held, noted, runtimeAsks } = update();
    runtimeAsks(WAITING_ASKS);
    expect(home.restart(3)).toEqual({ ok: true });
    expect(held).toEqual([{ holder: RESTART_HOLDER, forMs: RESTART_ASK_LASTS_MS }]);
    expect(home.answer(working)).toEqual({ busy: true, restartCuts: false, nextAt: null });
    expect(home.view()).toEqual({ waiting: true, restarting: true });
    expect(noted).toEqual(['asked {"working":3}']);
  });

  it("asks once however many times the button is pressed", () => {
    const { home, held, runtimeAsks } = update();
    runtimeAsks(WAITING_ASKS);
    home.restart(1);
    home.restart(1);
    expect(held).toHaveLength(1);
  });

  it("refuses when no release is waiting, and holds nothing", () => {
    const { home, held, noted } = update();
    expect(home.restart(2)).toEqual({ ok: false, why: "nothing-waiting" });
    expect(held).toEqual([]);
    expect(home.answer(working)).toEqual(working);
    expect(noted).toEqual(['refused {"working":2}']);
  });

  it("goes back to the truth when nothing restarted the server in time", () => {
    const { home, lines, runtimeAsks, pass } = update();
    runtimeAsks(WAITING_ASKS);
    home.restart(1);
    pass(RESTART_ASK_LASTS_MS);
    expect(home.answer(working)).toEqual(working);
    expect(home.view().restarting).toBe(false);
    expect(lines.at(-1)).toContain("nothing restarted this server");
  });
});

describe("a release that hands running turns over", () => {
  it("says nothing would be cut as soon as new turns are held for it, so it switches without waiting", () => {
    const { home, switching } = update();
    expect(home.answer(working)).toEqual(working);
    switching.on = true;
    expect(home.answer(working)).toEqual({ ...working, restartCuts: false });
    switching.on = false;
    expect(home.answer(working)).toEqual(working);
  });
});
