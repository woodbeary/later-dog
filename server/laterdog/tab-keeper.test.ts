import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPersonTab, type Target } from "./cloud-tabs.ts";
import { UPKEEP_REPORT } from "./computer-upkeep.ts";
import type { ThreadState } from "./process-reaper.ts";
import { TabKeeper, type PersonAtScreen, type TabKeeperDeps, type TabListing } from "./tab-keeper.ts";

const HOUR = 60 * 60 * 1000;
const A = { botId: "dog", threadId: "a" };
const B = { botId: "dog", threadId: "b" };

class Computer {
  tabs: Target[] = [{ id: "START000", url: "about:blank" }];
  browserUp = true;
  asleep = false;
  stubborn = new Set<string>();
  commands: string[] = [];
  beforeClosing?: () => void;
  private next = 1;

  list(): Target[] | null { return this.browserUp ? this.tabs.map((tab) => ({ ...tab })) : null; }
  open(url: string): string {
    const id = `TAB${String(this.next++).padStart(5, "0")}`;
    this.tabs.unshift({ id, url });
    return id;
  }
  navigate(id: string, url: string): void {
    const tab = this.tabs.find((each) => each.id === id)!;
    tab.url = url;
    this.tabs = [tab, ...this.tabs.filter((each) => each !== tab)];
  }
  async run(command: string): Promise<{ ok: boolean; stdout: string } | null> {
    this.commands.push(command);
    if (this.asleep) return { ok: false, stdout: "" };
    const around = /^for id in ([^;]*);/m.exec(command)?.[1]?.split(" ");
    if (around) this.beforeClosing?.();
    const asked = around?.filter((id) => id !== this.tabs[0]?.id) ?? [...command.matchAll(/\/json\/close\/([A-Za-z0-9]+)/g)].map(([, id]) => id!);
    this.tabs = this.tabs.filter((tab) => !asked.includes(tab.id) || this.stubborn.has(tab.id));
    let stdout = command.includes("/json/list") && this.browserUp ? JSON.stringify(this.tabs.map((tab) => ({ ...tab, type: "page" }))) : "";
    if (command.includes(`${UPKEEP_REPORT}-start`)) stdout += `\n${UPKEEP_REPORT}-start\n${UPKEEP_REPORT} freed_kb=2048 stopped=1\n`;
    return { ok: true, stdout };
  }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: Partial<TabKeeperDeps> & { busy?: Set<string>; held?: { value: boolean }; epoch?: { value: number } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tab-keeper-"));
  dirs.push(dir);
  const computer = new Computer();
  const busy = options.busy ?? new Set<string>();
  const held = options.held ?? { value: false };
  const epoch = options.epoch ?? { value: 0 };
  let clock = 1_000 * HOUR;
  const keeper = new TabKeeper({
    file: join(dir, "cloud-tabs.json"),
    run: (_boxId, command) => computer.run(command),
    thread: (_botId, threadId): ThreadState => ({ exists: true, busy: busy.has(threadId), closed: false, lastActiveAt: clock - HOUR }),
    control: () => ({ held: held.value, epoch: epoch.value }),
    now: () => (clock += 1_000),
    settleMs: 0,
    ...options,
  });
  const call = (owner: typeof A, act: () => string | void, keep = false) => {
    const before = computer.list();
    const opened = act();
    const watch = keeper.watch(owner, "box");
    const doomed = watch.seen({ before, after: computer.list() } satisfies TabListing, opened ? { id: opened, keep } : null);
    if (doomed.length) {
      for (const id of doomed) computer.tabs = computer.tabs.filter((tab) => tab.id !== id);
      watch.closed(computer.list());
    }
    return doomed;
  };
  const openReusing = (owner: typeof A, url: string, keep = false) => call(owner, () => {
    const choice = keeper.watch(owner, "box").choose();
    const target = choice.target && computer.tabs.some((tab) => tab.id === choice.target) ? choice.target : undefined;
    if (target) { computer.navigate(target, url); return target; }
    const front = computer.tabs[0];
    if (front && front.url === "about:blank" && !choice.avoid.includes(front.id)) { computer.navigate(front.id, url); return front.id; }
    return computer.open(url);
  }, keep);
  return { keeper, computer, busy, held, epoch, call, openReusing };
}

describe("a dog's turn on its cloud computer", () => {
  it("leaves only the page on screen once a turn that opened five tabs ends, and nothing changes while the turn runs", async () => {
    const { keeper, computer, busy, call } = setup();
    busy.add("a");
    for (const n of [1, 2, 3, 4, 5]) call(A, () => computer.open(`https://site.test/${n}`));
    expect(computer.tabs).toHaveLength(4);
    expect(await keeper.turnEnded("a")).toEqual({ closed: 0, freedBytes: 0, stopped: 0 });
    expect(computer.tabs).toHaveLength(4);
    busy.delete("a");
    const done = await keeper.turnEnded("a");
    expect(done.closed).toBe(3);
    expect(computer.tabs.map((tab) => tab.url)).toEqual(["https://site.test/5"]);
  });

  it("opens a five-page task in one tab and leaves that one tab when the turn ends", async () => {
    const { keeper, computer, openReusing } = setup();
    for (const n of [1, 2, 3, 4, 5]) openReusing(A, `https://site.test/${n}`);
    expect(computer.tabs).toEqual([{ id: "START000", url: "https://site.test/5" }]);
    await keeper.turnEnded("a");
    expect(computer.tabs).toEqual([{ id: "START000", url: "https://site.test/5" }]);
  });

  it("holds the cap after every call, closing the oldest idle tab the dog opened first", () => {
    const { computer, call } = setup();
    const closed: string[][] = [];
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      closed.push(call(A, () => computer.open(`https://site.test/${n}`)));
      expect(computer.tabs.length).toBeLessThanOrEqual(4);
    }
    expect(closed.flat()).toEqual(["START000", "TAB00001", "TAB00002", "TAB00003"]);
    expect(computer.tabs.map((tab) => tab.url)).toEqual(["https://site.test/7", "https://site.test/6", "https://site.test/5", "https://site.test/4"]);
  });

  it("keeps a page the dog was told to leave open, and the tab the person opened while they had control", async () => {
    const { keeper, computer, epoch, call, openReusing } = setup();
    openReusing(A, "https://keep.test/", true);
    call(A, () => computer.open("https://extra.test/"));
    epoch.value += 2;
    computer.open("https://person.test/");
    call(A, () => computer.open("https://last.test/"));
    expect(computer.tabs).toHaveLength(4);
    await keeper.turnEnded("a");
    expect(computer.tabs.map((tab) => tab.url).sort()).toEqual(["https://keep.test/", "https://last.test/", "https://person.test/"]);
    expect(isPersonTab(Object.values(keeper.ledger.box!.tabs).find((tab) => tab.url === "https://person.test/")!)).toBe(true);
    for (let n = 0; n < 6; n++) call(A, () => computer.open(`https://more.test/${n}`));
    expect(computer.tabs.map((tab) => tab.url)).toEqual(expect.arrayContaining(["https://keep.test/", "https://person.test/"]));
  });

  it("closes nothing while the person has control or an open request for help, and catches up once they hand it back", async () => {
    const { keeper, computer, held, call } = setup();
    for (const n of [1, 2, 3]) call(A, () => computer.open(`https://site.test/${n}`));
    held.value = true;
    computer.commands.length = 0;
    expect((await keeper.turnEnded("a")).closed).toBe(0);
    expect(await keeper.sweep()).toBe(0);
    expect(computer.commands).toEqual([]);
    expect(computer.tabs).toHaveLength(4);
    held.value = false;
    expect(await keeper.sweep()).toBe(3);
    expect(computer.tabs.map((tab) => tab.url)).toEqual(["https://site.test/3"]);
  });

  it("runs nothing on a computer the finished turn did not use, so an idle computer still goes to sleep", async () => {
    const { keeper, computer, call } = setup();
    call(A, () => computer.open("https://site.test/1"));
    await keeper.turnEnded("a");
    computer.commands.length = 0;
    await keeper.turnEnded("a");
    await keeper.turnEnded("b");
    expect(await keeper.sweep()).toBe(0);
    expect(computer.commands).toEqual([]);
  });

  it("waits for the finished turn to settle before it tidies, instead of giving up while the turn is still wrapping up", async () => {
    const { keeper, computer, busy, call } = setup({ settleMs: 5_000 });
    for (const n of [1, 2]) call(A, () => computer.open(`https://site.test/${n}`));
    busy.add("a");
    setTimeout(() => busy.delete("a"), 400);
    const started = Date.now();
    expect((await keeper.turnEnded("a")).closed).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(computer.tabs.map((tab) => tab.url)).toEqual(["https://site.test/2"]);
  });

  it("tries again at the next turn end when the computer was asleep or the task was already busy again", async () => {
    const { keeper, computer, busy, call } = setup();
    for (const n of [1, 2]) call(A, () => computer.open(`https://site.test/${n}`));
    computer.asleep = true;
    expect((await keeper.turnEnded("a")).closed).toBe(0);
    computer.asleep = false;
    busy.add("a");
    expect((await keeper.turnEnded("a")).closed).toBe(0);
    busy.delete("a");
    expect((await keeper.turnEnded("a")).closed).toBe(2);
  });

  it("stops trying a tab that would not close instead of waking the computer every sweep", async () => {
    const { keeper, computer, call } = setup();
    call(A, () => computer.open("https://site.test/1"));
    call(A, () => computer.open("https://site.test/2"));
    computer.stubborn.add("TAB00001");
    computer.stubborn.add("START000");
    await keeper.turnEnded("a");
    computer.commands.length = 0;
    expect(await keeper.sweep()).toBe(0);
    expect(computer.commands).toEqual([]);
  });

  it("forgets what a closed browser held and leaves a computer without a running browser alone", async () => {
    const { keeper, computer, call } = setup();
    call(A, () => computer.open("https://site.test/1"));
    computer.browserUp = false;
    expect((await keeper.turnEnded("a")).closed).toBe(0);
    computer.commands.length = 0;
    expect(await keeper.sweep()).toBe(0);
    expect(computer.commands).toEqual([]);
  });

  it("tidies the machine in the same command as the turn-end listing, only where told to", async () => {
    const withUpkeep = setup({ upkeep: () => "echo upkeep" });
    withUpkeep.call(A, () => withUpkeep.computer.open("https://site.test/1"));
    expect(await withUpkeep.keeper.turnEnded("a")).toEqual({ closed: 1, freedBytes: 2048 * 1024, stopped: 1 });
    expect(withUpkeep.computer.commands.filter((command) => command.includes("echo upkeep"))).toHaveLength(1);
    const without = setup();
    without.call(A, () => without.computer.open("https://site.test/1"));
    expect(await without.keeper.turnEnded("a")).toEqual({ closed: 1, freedBytes: 0, stopped: 0 });
  });

  it("sends nothing at the end of a turn that only looked at the screen, so the computer is left alone", async () => {
    const { keeper, computer } = setup({ upkeep: () => "echo upkeep" });
    for (const tool of ["screenshot", "zoom", "get_screen_size", "move", "scroll", "page_read", "page_text"]) keeper.watch(A, "box", tool);
    expect(await keeper.turnEnded("a")).toEqual({ closed: 0, freedBytes: 0, stopped: 0 });
    expect(computer.commands).toEqual([]);
    expect(keeper.ledger).toEqual({});
    keeper.watch(A, "box", "exec");
    expect((await keeper.turnEnded("a")).freedBytes).toBe(2048 * 1024);
    expect(computer.commands).toHaveLength(1);
  });

  it("runs the end-of-turn upkeep after a turn that only ran commands, on a computer it never listed before", async () => {
    const { keeper, computer } = setup({ upkeep: () => "echo upkeep" });
    keeper.watch(A, "box");
    expect(await keeper.turnEnded("a")).toEqual({ closed: 0, freedBytes: 2048 * 1024, stopped: 1 });
    expect(computer.commands.filter((command) => command.includes("echo upkeep"))).toHaveLength(1);
    expect(keeper.ledger.box!.users).toEqual({ "dog/a": A });
    expect(computer.tabs).toHaveLength(1);
  });

  it("lets another task reuse the idle tab on screen instead of opening its own", async () => {
    const { keeper, computer, openReusing } = setup();
    openReusing(A, "https://a.test/");
    await keeper.turnEnded("a");
    openReusing(B, "https://b.test/");
    expect(computer.tabs).toEqual([{ id: "START000", url: "https://b.test/" }]);
    expect(keeper.ledger.box!.tabs.START000).toMatchObject({ threadId: "b" });
  });

  it("closes the tabs of a turn whose end it missed at the next sweep, after a restart", async () => {
    const first = setup();
    first.call(A, () => first.computer.open("https://site.test/1"));
    first.call(A, () => first.computer.open("https://site.test/2"));
    const restarted = new TabKeeper({
      file: join(dirs.at(-1)!, "cloud-tabs.json"),
      run: (_boxId, command) => first.computer.run(command),
      thread: (): ThreadState => ({ exists: true, busy: false, closed: false, lastActiveAt: Date.now() }),
      control: () => ({ held: false, epoch: 0 }),
    });
    expect(await restarted.turnEnded("a")).toEqual({ closed: 0, freedBytes: 0, stopped: 0 });
    expect(await restarted.sweep()).toBe(2);
    expect(first.computer.tabs.map((tab) => tab.url)).toEqual(["https://site.test/2"]);
  });
});

describe("a dog's own screen on the shared cloud computer", () => {
  const SCREEN = "screen:dog";
  const DAY = 24 * HOUR;
  const urls = (computer: Computer) => computer.tabs.map((tab) => tab.url);
  const pileUp = (computer: Computer, count: number) => { for (let n = 1; n <= count; n++) computer.open(`http://127.0.0.1:8800/${n}.jpg`); };

  function shared(options: Partial<TabKeeperDeps> = {}) {
    const person: PersonAtScreen = { held: false, helpOpen: false, using: false, epoch: 100 };
    const state = { working: false, onBox: true, later: 0, gone: new Set<string>() };
    let clock = 1_000 * HOUR;
    const made = setup({
      control: () => ({ ...person }),
      screen: (boxId) => (boxId === SCREEN ? { dog: "dog", working: state.working } : null),
      gone: () => !state.onBox,
      now: () => (clock += 1_000) + state.later,
      leaveMs: 0,
      ...options,
    });
    const { keeper, computer, busy } = made;
    const turn = (owner: typeof A) => { busy.add(owner.threadId); state.working = true; };
    const ends = (owner: typeof A) => { busy.delete(owner.threadId); state.working = busy.size > 0; return keeper.turnEnded(owner.threadId); };
    const call = (owner: typeof A, act: () => string | void, keep = false) => {
      const before = computer.list();
      const watch = keeper.watch(owner, SCREEN, "open_url");
      const opened = act();
      const doomed = watch.seen({ before, after: computer.list() }, opened ? { id: opened, keep } : null);
      if (doomed.length) {
        computer.tabs = computer.tabs.filter((tab) => !doomed.includes(tab.id));
        watch.closed(computer.list());
      }
      return doomed;
    };
    const openShared = (owner: typeof A, url: string) => call(owner, () => {
      const { target } = keeper.watch(owner, SCREEN, "open_url").choose();
      if (!target) return computer.open(url);
      computer.navigate(target, url);
      return target;
    });
    const press = () => { person.using = true; person.epoch += 1; keeper.pressed(SCREEN); };
    const leave = () => { person.using = false; return keeper.tidy(SCREEN, "left"); };
    return { ...made, person, state, turn, ends, call, openShared, press, leave };
  }

  it("clears a pile of old tabs the moment the screen opens, down to the one on screen", async () => {
    const { keeper, computer } = shared();
    pileUp(computer, 72);
    expect(computer.tabs).toHaveLength(73);
    expect(await keeper.tidy(SCREEN, "opened")).toBe(72);
    expect(urls(computer)).toEqual(["http://127.0.0.1:8800/72.jpg"]);
    computer.commands.length = 0;
    expect(await keeper.tidy(SCREEN, "opened")).toBe(0);
    expect(computer.commands).toHaveLength(1);
  });

  it("clears the pile for somebody who is already pressing by the time it looks, and never the tab they switch to", async () => {
    const { keeper, computer, press } = shared();
    pileUp(computer, 5);
    press();
    const tidying = keeper.tidy(SCREEN, "opened");
    press();
    computer.beforeClosing = () => { const picked = computer.tabs[3]!; computer.navigate(picked.id, picked.url); computer.beforeClosing = undefined; };
    expect(await tidying).toBe(5);
    expect(urls(computer)).toEqual(["http://127.0.0.1:8800/2.jpg"]);
  });

  it("clears the pile while the dog works, and leaves what that work opened until it is done", async () => {
    const { keeper, computer, turn, ends, call } = shared();
    turn(A);
    pileUp(computer, 10);
    expect(await keeper.tidy(SCREEN, "joined")).toBe(0);
    expect(await keeper.tidy(SCREEN, "opened")).toBe(10);
    call(A, () => computer.open("https://work.test/1"));
    call(A, () => computer.open("https://work.test/2"));
    expect(await keeper.tidy(SCREEN, "opened")).toBe(1);
    expect(urls(computer)).toEqual(["https://work.test/2", "https://work.test/1"]);
    expect((await ends(A)).closed).toBe(1);
    expect(urls(computer)).toEqual(["https://work.test/2"]);
  });

  it("closes tabs the dog's own scripts opened once it is done, though no tool ever listed them", async () => {
    const { keeper, computer, turn, ends } = shared();
    turn(A);
    computer.open("https://script.test/1");
    computer.open("https://script.test/2");
    keeper.used(A, SCREEN);
    expect((await ends(A)).closed).toBe(2);
    expect(urls(computer)).toEqual(["https://script.test/2"]);
  });

  it("keeps the tabs of a conversation that is still working when another one ends", async () => {
    const { computer, turn, ends, call } = shared();
    turn(A);
    turn(B);
    call(A, () => computer.open("https://a.test/1"));
    call(B, () => computer.open("https://b.test/1"));
    call(B, () => computer.open("https://b.test/2"));
    expect((await ends(B)).closed).toBe(1);
    expect(urls(computer)).toEqual(["https://b.test/2", "https://a.test/1", "about:blank"]);
    expect((await ends(A)).closed).toBe(2);
    expect(urls(computer)).toEqual(["https://b.test/2"]);
  });

  it("keeps the tabs a person opened with their own presses, and closes the dog's once they have left", async () => {
    const { keeper, computer, turn, ends, call, press, leave } = shared();
    turn(A);
    call(A, () => computer.open("https://dog.test/1"));
    call(A, () => computer.open("https://dog.test/2"));
    await ends(A);
    expect(urls(computer)).toEqual(["https://dog.test/2"]);
    await keeper.tidy(SCREEN, "joined");
    press();
    turn(B);
    call(B, () => computer.open("https://dog.test/3"));
    press();
    computer.open("https://bank.test/");
    expect(await ends(B)).toEqual({ closed: 0, freedBytes: 0, stopped: 0 });
    expect(await keeper.sweep()).toBe(0);
    expect(await keeper.tidy(SCREEN, "joined")).toBe(0);
    expect(computer.tabs).toHaveLength(3);
    expect(await leave()).toBe(2);
    expect(urls(computer)).toEqual(["https://bank.test/"]);
    turn(A);
    call(A, () => computer.open("https://dog.test/4"));
    await ends(A);
    expect(await keeper.tidy(SCREEN, "opened")).toBe(0);
    expect(urls(computer)).toEqual(["https://dog.test/4", "https://bank.test/"]);
  });

  it("tells a tab the person opened during the dog's step from the one the dog opened", async () => {
    const { computer, turn, ends, call, press, leave } = shared();
    turn(A);
    call(A, () => { press(); computer.open("https://mine.test/"); return computer.open("https://dog.test/1"); });
    call(A, () => computer.open("https://dog.test/2"));
    await ends(A);
    expect(await leave()).toBe(2);
    expect(urls(computer)).toEqual(["https://dog.test/2", "https://mine.test/"]);
  });

  it("waits before it tidies after somebody leaves, and leaves everything alone if they are back", async () => {
    const { keeper, computer, person, turn, ends, call, press } = shared({ leaveMs: 30 });
    turn(A);
    call(A, () => computer.open("https://dog.test/1"));
    press();
    call(A, () => computer.open("https://dog.test/2"));
    await ends(A);
    person.using = false;
    const left = keeper.tidy(SCREEN, "left");
    expect(await keeper.tidy(SCREEN, "left")).toBe(0);
    press();
    expect(await left).toBe(0);
    expect(computer.tabs).toHaveLength(3);
    person.using = false;
    expect(await keeper.tidy(SCREEN, "left")).toBe(2);
  });

  it("finds the person's tabs and kept pages again after the screen closed and its browser came back with new tab ids", async () => {
    const { keeper, computer, turn, ends, call, press, leave } = shared();
    turn(A);
    call(A, () => computer.open("https://kept.test/"), true);
    await ends(A);
    await keeper.tidy(SCREEN, "joined");
    press();
    computer.open("https://bank.test/");
    await leave();
    turn(A);
    call(A, () => computer.open("https://dog.test/"));
    await ends(A);
    expect(urls(computer)).toEqual(["https://dog.test/", "https://bank.test/", "https://kept.test/"]);
    computer.browserUp = false;
    expect(await keeper.sweep()).toBe(0);
    computer.browserUp = true;
    computer.tabs = [{ id: "NEWID0001", url: "https://dog.test/" }, { id: "NEWID0002", url: "https://left.test/" }, { id: "NEWID0003", url: "https://bank.test/" }, { id: "NEWID0004", url: "https://kept.test/" }];
    expect(await keeper.tidy(SCREEN, "opened")).toBe(1);
    expect(urls(computer)).toEqual(["https://dog.test/", "https://bank.test/", "https://kept.test/"]);
  });

  const restart = (computer: Computer) => new TabKeeper({
    file: join(dirs.at(-1)!, "cloud-tabs.json"), run: (_boxId, command) => computer.run(command), leaveMs: 0,
    control: () => ({ held: false, using: false, epoch: 0 }), screen: () => ({ dog: "dog", working: false }), openScreens: async () => [SCREEN], now: () => 1_001 * HOUR,
    thread: (): ThreadState => ({ exists: true, busy: false, closed: false, lastActiveAt: null }),
  });

  it("counts a tab the person opened just before the server restarted as theirs, so it is never lost", async () => {
    const { keeper, computer, press } = shared();
    await keeper.tidy(SCREEN, "joined");
    press();
    computer.open("https://bank.test/");
    computer.open("https://mail.test/");
    const restarted = restart(computer);
    expect(await restarted.lookAround()).toBe(1);
    expect(urls(computer)).toEqual(["https://mail.test/", "https://bank.test/"]);
    computer.open("https://left.test/1");
    computer.open("https://left.test/2");
    expect(await restarted.tidy(SCREEN, "joined")).toBe(1);
    expect(urls(computer)).toEqual(["https://left.test/2", "https://mail.test/", "https://bank.test/"]);
  });

  it("does not take tabs nobody listed for the person's just because the server restarted", async () => {
    const { keeper, computer, press, leave } = shared();
    await keeper.tidy(SCREEN, "joined");
    press();
    computer.open("https://bank.test/");
    await leave();
    pileUp(computer, 30);
    expect(await restart(computer).lookAround()).toBe(29);
    expect(urls(computer)).toEqual(["http://127.0.0.1:8800/30.jpg", "https://bank.test/"]);
  });

  it("gives the person every tab that shows up while they are still there, however long after their last press", async () => {
    const { keeper, computer, press, leave } = shared();
    press();
    await keeper.tidy(SCREEN, "joined");
    await keeper.tidy(SCREEN, "joined");
    computer.open("https://slow-popup.test/");
    computer.open("https://mine.test/");
    expect(await leave()).toBe(0);
    expect(urls(computer)).toEqual(["https://mine.test/", "https://slow-popup.test/", "about:blank"]);
  });

  it("never takes what an old browser brings back for the person's, even after the server restarted", async () => {
    const { keeper, computer, person, turn, ends, call, openShared } = shared();
    turn(A);
    call(A, () => computer.open("https://dog.test/start"));
    await ends(A);
    person.epoch = 0;
    computer.tabs = [{ id: "NEWID0001", url: "https://dog.test/moved-on" }, { id: "NEWID0002", url: "https://left.test/" }];
    expect(await keeper.tidy(SCREEN, "opened")).toBe(1);
    turn(B);
    openShared(B, "https://dog.test/next");
    await ends(B);
    expect(urls(computer)).toEqual(["https://dog.test/next"]);
  });

  it("waits for the person's help before it closes the dog's tabs, yet still clears an old pile for them", async () => {
    const { keeper, computer, person, turn, ends, call } = shared();
    turn(A);
    call(A, () => computer.open("https://code.test/"));
    call(A, () => computer.open("https://sign-in.test/"));
    person.held = person.helpOpen = true;
    expect((await ends(A)).closed).toBe(0);
    expect(await keeper.sweep()).toBe(0);
    computer.tabs.push({ id: "PILED001", url: "https://old.test/1" }, { id: "PILED002", url: "https://old.test/2" });
    expect(await keeper.tidy(SCREEN, "opened")).toBe(2);
    expect(urls(computer)).toEqual(["https://sign-in.test/", "https://code.test/", "about:blank"]);
    person.held = person.helpOpen = false;
    expect(await keeper.tidy(SCREEN, "left")).toBe(2);
    expect(urls(computer)).toEqual(["https://sign-in.test/"]);
  });

  it("tidies for somebody who takes control to open the screen, and leaves it alone until they hand back", async () => {
    const { keeper, computer, person, press } = shared();
    pileUp(computer, 3);
    person.held = true;
    expect(await keeper.tidy(SCREEN, "opened")).toBe(3);
    press();
    computer.open("https://mine.test/1");
    computer.open("https://mine.test/2");
    person.using = false;
    expect(await keeper.tidy(SCREEN, "left")).toBe(0);
    expect(computer.tabs).toHaveLength(3);
    person.held = false;
    expect(await keeper.tidy(SCREEN, "left")).toBe(1);
    expect(urls(computer)).toEqual(["https://mine.test/2", "https://mine.test/1"]);
  });

  it("looks again before a sweep closes a tab, and keeps the one on screen even when its conversation is gone", async () => {
    const { keeper, computer, state, turn, call } = shared({ thread: () => ({ exists: false, busy: false, closed: false, lastActiveAt: null }) });
    turn(A);
    call(A, () => computer.open("https://dog.test/1"));
    call(A, () => computer.open("https://dog.test/2"));
    state.working = false;
    const reading = computer.tabs.find((tab) => tab.url === "https://dog.test/1")!;
    computer.navigate(reading.id, reading.url);
    expect(await keeper.sweep()).toBe(2);
    expect(urls(computer)).toEqual(["https://dog.test/1"]);
    computer.commands.length = 0;
    expect(await keeper.sweep()).toBe(0);
    expect(computer.commands).toEqual([]);
  });

  it("lets go of a kept page when its conversation is closed, and of anything nobody used for a week", async () => {
    const closed = new Set<string>();
    const { keeper, computer, state, turn, ends, call, press, leave } = shared({ thread: (_bot, thread): ThreadState => ({ exists: true, busy: state?.working === true, closed: closed.has(thread), lastActiveAt: null }) });
    turn(A);
    call(A, () => computer.open("https://kept.test/a"), true);
    await ends(A);
    turn(B);
    call(B, () => computer.open("https://kept.test/b"), true);
    await ends(B);
    press();
    computer.open("https://mine.test/");
    await leave();
    turn(B);
    call(B, () => computer.open("https://dog.test/"));
    await ends(B);
    expect(urls(computer)).toEqual(["https://dog.test/", "https://mine.test/", "https://kept.test/b", "https://kept.test/a"]);
    closed.add("a");
    expect(await keeper.sweep()).toBe(1);
    state.later = 6 * DAY;
    expect(await keeper.sweep()).toBe(0);
    state.later = 8 * DAY;
    expect(await keeper.sweep()).toBe(2);
    expect(urls(computer)).toEqual(["https://dog.test/"]);
  });

  it("looks over every screen that is open when the server starts, once it can reach them, and never again", async () => {
    let reachable = false;
    let asked = 0;
    const { keeper, computer } = shared({ openScreens: async () => { asked += 1; if (!reachable) throw new Error("The personal box did not answer."); return [SCREEN]; } });
    pileUp(computer, 12);
    expect(await keeper.lookAround()).toBe(0);
    expect(computer.tabs).toHaveLength(13);
    reachable = true;
    expect(await keeper.lookAround()).toBe(12);
    expect(urls(computer)).toEqual(["http://127.0.0.1:8800/12.jpg"]);
    expect(await keeper.lookAround()).toBe(0);
    expect(asked).toBe(2);
  });

  it("forgets a dog that left the shared computer", async () => {
    const { keeper, computer, state, turn, call } = shared();
    turn(A);
    call(A, () => computer.open("https://dog.test/1"));
    expect(Object.keys(keeper.ledger)).toEqual([SCREEN]);
    state.onBox = false;
    computer.commands.length = 0;
    expect(await keeper.sweep()).toBe(0);
    expect(keeper.ledger).toEqual({});
    expect(computer.commands).toEqual([]);
  });

  it("gives up on a tab that will not close instead of asking again and again", async () => {
    const { keeper, computer } = shared();
    pileUp(computer, 2);
    computer.stubborn.add("TAB00001");
    expect(await keeper.tidy(SCREEN, "opened")).toBe(1);
    expect(computer.tabs).toHaveLength(2);
    expect(computer.commands.length).toBeLessThanOrEqual(3);
    computer.commands.length = 0;
    expect(await keeper.sweep()).toBe(0);
    expect(computer.commands).toEqual([]);
  });
});
