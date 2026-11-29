import { describe, expect, it } from "vitest";
import { createIdleReload } from "./idle-reload.ts";

function fixture(forceAfterMs = 60_000, handOverAfterMs = Number.POSITIVE_INFINITY) {
  const state = { busy: false, at: 0, reloads: 0, tick: null as null | (() => void), stopped: 0, held: [] as string[] };
  const reload = createIdleReload({
    drain: {
      hold: (holder) => { state.held.push(`hold ${holder}`); return Number.POSITIVE_INFINITY; },
      release: (holder) => { state.held.push(`release ${holder}`); },
    },
    handOverAfterMs,
    busy: () => state.busy,
    reload: async () => { state.reloads += 1; },
    forceAfterMs,
    pollMs: 1_000,
    now: () => state.at,
    every: (run) => { state.tick = run; return { stop: () => { state.stopped += 1; state.tick = null; } }; },
  });
  return { state, reload };
}

describe("applying engine settings without cutting turns off", () => {
  it("applies at once when nothing is running", async () => {
    const { state, reload } = fixture();
    await reload.request();
    expect(state.reloads).toBe(1);
    expect(reload.waiting()).toBe(false);
  });

  it("waits for running turns, then applies once when they finish", async () => {
    const { state, reload } = fixture();
    state.busy = true;
    await reload.request();
    await reload.request();
    expect(state.reloads).toBe(0);
    expect(reload.waiting()).toBe(true);
    state.tick!();
    expect(state.reloads).toBe(0);
    state.busy = false;
    await reload.check();
    expect(state.reloads).toBe(1);
    expect(reload.waiting()).toBe(false);
    expect(state.stopped).toBe(1);
    expect(reload.check()).toBeNull();
  });

  it("applies anyway once turns have run past the longest wait", async () => {
    const { state, reload } = fixture(60_000);
    state.busy = true;
    await reload.request();
    state.at = 59_999;
    expect(reload.check()).toBeNull();
    state.at = 60_000;
    await reload.check();
    expect(state.reloads).toBe(1);
  });

  it("holds new turns while it waits, so the running ones can finish, and lets them start once the settings apply", async () => {
    const { state, reload } = fixture();
    state.busy = true;
    await reload.request();
    expect(state.held).toEqual(["hold engine settings change"]);
    state.busy = false;
    await reload.check();
    expect(state.held).toEqual(["hold engine settings change", "release engine settings change"]);
  });

  it("holds new turns for at most the hand-over wait, then applies and picks the long turns up again", async () => {
    const { state, reload } = fixture(6 * 60 * 60_000, 5 * 60_000);
    state.busy = true;
    await reload.request();
    state.at = 5 * 60_000 - 1;
    expect(reload.check()).toBeNull();
    state.at = 5 * 60_000;
    await reload.check();
    expect(state.reloads).toBe(1);
    expect(state.held.at(-1)).toBe("release engine settings change");
  });

  it("releases the hold even when the settings fail to apply", async () => {
    const held: string[] = [];
    let busy = true;
    const reload = createIdleReload({
      busy: () => busy, reload: async () => { throw new Error("engine catalog unreadable"); }, forceAfterMs: 60_000, pollMs: 1_000,
      now: () => 0, every: () => ({ stop: () => {} }),
      drain: { hold: (holder) => { held.push(`hold ${holder}`); return 0; }, release: (holder) => { held.push(`release ${holder}`); } },
    });
    await reload.request();
    busy = false;
    await reload.check();
    expect(held).toEqual(["hold engine settings change", "release engine settings change"]);
  });
});
