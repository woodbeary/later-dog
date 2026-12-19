import { describe, expect, it } from "vitest";

import { createHomeUpdateStore, HOME_UPDATE_POLL_MS, HOME_UPDATE_RESTARTING_POLL_MS, homeUpdateIn } from "./home-update";

function store(answers: unknown[], { askFails = false } = {}) {
  const waits: number[] = [];
  let due: (() => void) | null = null;
  let asked = 0;
  const made = createHomeUpdateStore({
    read: async () => { if (!answers.length) throw new Error("the home is restarting"); return answers.shift(); },
    ask: async () => { asked += 1; if (askFails) throw new Error("No update is waiting."); },
    later: (run, ms) => { waits.push(ms); due = run; return () => { due = null; }; },
    hidden: () => false,
  });
  const settle = () => new Promise((done) => setTimeout(done, 0));
  return { made, waits, tick: async () => { due?.(); await settle(); }, settle, asked: () => asked };
}

describe("reading the home's answer about a waiting update", () => {
  it("keeps only a waiting update, with the dogs still working", () => {
    expect(homeUpdateIn({ waiting: true, restarting: false, working: ["Rex", 4, "Pepper"] })).toEqual({ waiting: true, restarting: false, working: ["Rex", "Pepper"] });
    expect(homeUpdateIn({ waiting: false, restarting: true, working: ["Rex"] })).toEqual({ waiting: false, restarting: false, working: [] });
    expect(homeUpdateIn(null)).toEqual({ waiting: false, restarting: false, working: [] });
  });
});

describe("the window's watch on a waiting update", () => {
  it("asks once on the first listener, then every half minute", async () => {
    const { made, waits, settle, tick } = store([{ waiting: false }, { waiting: true, working: ["Rex"] }]);
    let told = 0;
    made.subscribe(() => { told += 1; });
    await settle();
    expect(made.state().waiting).toBe(false);
    expect(waits).toEqual([HOME_UPDATE_POLL_MS]);
    await tick();
    expect(made.state()).toEqual({ waiting: true, restarting: false, working: ["Rex"] });
    expect(told).toBe(1);
  });

  it("after a restart is asked, checks every two seconds and holds Restarting while the home is away", async () => {
    const { made, waits, settle, tick, asked } = store([{ waiting: true, working: ["Rex"] }]);
    made.subscribe(() => {});
    await settle();
    expect(await made.restart()).toBe(true);
    expect(asked()).toBe(1);
    expect(made.state()).toEqual({ waiting: true, restarting: true, working: ["Rex"] });
    expect(waits.at(-1)).toBe(HOME_UPDATE_RESTARTING_POLL_MS);
    await tick();
    expect(made.state().restarting).toBe(true);
  });

  it("clears once the home answers on its new code", async () => {
    const answers: unknown[] = [{ waiting: true, working: [] }];
    const { made, settle, tick } = store(answers);
    made.subscribe(() => {});
    await settle();
    await made.restart();
    answers.push({ waiting: false, restarting: false, working: [] });
    await tick();
    expect(made.state()).toEqual({ waiting: false, restarting: false, working: [] });
  });

  it("says so when the home refuses the restart", async () => {
    const { made, settle } = store([{ waiting: true, working: [] }, { waiting: false }], { askFails: true });
    made.subscribe(() => {});
    await settle();
    expect(await made.restart()).toBe(false);
    expect(made.state().waiting).toBe(false);
  });

  it("stops asking when nobody listens", async () => {
    const { made, waits, settle, tick } = store([{ waiting: false }]);
    const stop = made.subscribe(() => {});
    await settle();
    stop();
    await tick();
    expect(waits).toHaveLength(1);
  });
});
