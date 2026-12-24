import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveStatusEnabled } from "../config.ts";
import { createLiveStatusRoutes } from "../routes/live-status.ts";
import type { LivePush, LiveSendAnswer } from "./live-status-apns.ts";
import { createLiveStatusPush, liveStatusOf, CHANGE_GAP_MS, SETTLE_MS, START_AFTER_MS, STEP_GAP_MS, END_RETRY_MS, UNANSWERED_START_MS, UNSENT_START_MS, UNSENT_START_TRIES, URGENT_PER_HOUR, type LiveDog } from "./live-status-push.ts";

const START = "a".repeat(64);
const ACTIVITY = "b".repeat(64);
const idle: LiveDog = { id: "dog-1", name: "Rex", work: { kind: "idle" } };
const busy: LiveDog = { id: "dog-1", name: "Rex", busy: true, work: { kind: "running" }, step: { kind: "running" } };
const asking: LiveDog = { id: "dog-1", name: "Rex", work: { kind: "needs-you", what: "May I delete the invoices folder?" } };

let dir: string;
let clock: number;
let enabled: boolean;
let dog: LiveDog | undefined;
let sent: LivePush[];
let warnings: string[];
let notes: unknown[];
let answer: (push: LivePush) => LiveSendAnswer;
let timers: { at: number; run: () => void }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-live-status-"));
  clock = 1_800_000_000_000;
  enabled = true;
  dog = idle;
  sent = [];
  warnings = [];
  notes = [];
  timers = [];
  answer = () => ({ ok: true, gone: false });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function live(options: { keyless?: boolean; env?: Record<string, string> } = {}) {
  return createLiveStatusPush({
    dataDir: dir,
    enabled: () => enabled,
    env: options.env ?? {},
    dog: () => dog,
    note: (kind, details) => notes.push({ kind, ...details }),
    warn: (message) => warnings.push(message),
    now: () => clock,
    later: (run, ms) => {
      const timer = { at: clock + ms, run };
      timers.push(timer);
      return () => { timers = timers.filter((other) => other !== timer); };
    },
    ...(options.keyless ? {} : { sender: async (push: LivePush) => { sent.push(push); return answer(push); } }),
  });
}

function pass(ms: number) {
  const until = clock + ms;
  for (;;) {
    const next = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    timers = timers.filter((timer) => timer !== next);
    clock = next.at;
    next.run();
  }
  clock = until;
}

const events = () => sent.map((push) => [push.aps.event, (push.aps["content-state"] as { state: string }).state, push.priority]);

function see(push: ReturnType<typeof live>, next: LiveDog) {
  dog = next;
  push.observe(next);
}

describe("what a dog's live status says", () => {
  it("names working, needs you and done, and never repeats what was asked, typed or opened", () => {
    expect(liveStatusOf(busy)).toEqual({ state: "working", step: "Running a command" });
    expect(liveStatusOf(asking)).toEqual({ state: "needsYou", step: "Open later.dog to answer" });
    expect(liveStatusOf(idle)).toEqual({ state: "done", step: "Finished" });
    expect(liveStatusOf({ ...idle, helpersWorking: 2 })).toEqual({ state: "working", step: "Working" });
    expect(liveStatusOf({ ...idle, work: { kind: "waiting-on-dog", dogs: [{ id: "dog-2", name: "Fern", ask: "secret ask" }] } })).toEqual({ state: "working", step: "Waiting on a teammate" });
    expect(liveStatusOf({ ...idle, work: { kind: "stopped", cause: "engine" } })).toEqual({ state: "stopped", step: "Stopped before it finished" });
    expect(liveStatusOf({ ...idle, work: { kind: "stopped", cause: "you" } }).state).toBe("done");
    expect(liveStatusOf({ ...busy, notifications: false }).state).toBe("done");
    expect(liveStatusOf({ ...busy, hidden: true }).state).toBe("done");
  });

  it("says needs you when any of the dog's chats is waiting on the person", () => {
    const elsewhere = [{ work: { kind: "idle" } as const }, { work: { kind: "needs-you" } as const }];
    expect(liveStatusOf({ ...busy, tasks: elsewhere })).toEqual({ state: "needsYou", step: "Open later.dog to answer" });
    expect(liveStatusOf({ ...idle, tasks: elsewhere }).state).toBe("needsYou");
    expect(liveStatusOf({ ...busy, tasks: [{ work: { kind: "idle" } }, {}] }).state).toBe("working");
  });
});

describe("the switch and the key", () => {
  it("is on only when features.liveStatus is true", () => {
    expect(liveStatusEnabled({})).toBe(false);
    expect(liveStatusEnabled({ features: {} })).toBe(false);
    expect(liveStatusEnabled({ features: { liveStatus: "yes" as unknown as boolean } })).toBe(false);
    expect(liveStatusEnabled({ features: { liveStatus: true } })).toBe(true);
  });

  it("does nothing while off", () => {
    enabled = false;
    const push = live();
    expect(push.readiness()).toEqual({ on: false, ready: false, why: "off" });
    expect(push.register({ kind: "start", token: START })).toBe(false);
    see(push, busy);
    pass(60_000);
    expect(sent).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("does nothing with no key and says so once", () => {
    const push = live({ keyless: true });
    expect(push.readiness()).toEqual({ on: true, ready: false, why: "no-key" });
    expect(push.register({ kind: "start", token: START })).toBe(false);
    see(push, busy);
    push.resume();
    expect(sent).toEqual([]);
    expect(warnings).toEqual(["[live-status] on, but no Apple push key is set, so nothing is sent"]);
  });

  it("says a key it cannot read is bad without printing it", () => {
    const push = live({ keyless: true, env: { LATERDOG_APNS_KEY: "not-a-real-key", LATERDOG_APNS_KEY_ID: "TESTKEYID1", LATERDOG_APNS_TEAM_ID: "TESTTEAM01" } });
    expect(push.readiness()).toEqual({ on: true, ready: false, why: "bad-key" });
    expect(warnings.join(" ")).not.toContain("not-a-real-key");
  });
});

describe("a status the phone started", () => {
  it("is updated at once when registered, then on changes no faster than the gaps, and ended when the dog finishes", async () => {
    const push = live();
    dog = busy;
    expect(push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" })).toBe(true);
    expect(events()).toEqual([["update", "working", 10]]);

    see(push, { ...busy, step: { kind: "reading" } });
    see(push, { ...busy, step: { kind: "editing" } });
    pass(STEP_GAP_MS - 1);
    expect(sent).toHaveLength(1);
    pass(1);
    expect(events()[1]).toEqual(["update", "working", 5]);
    expect((sent[1]!.aps["content-state"] as { step: string }).step).toBe("Making changes");

    see(push, asking);
    pass(CHANGE_GAP_MS);
    expect(events()[2]).toEqual(["update", "needsYou", 10]);
    expect(JSON.stringify(sent)).not.toContain("invoices");

    see(push, idle);
    pass(SETTLE_MS - 1);
    expect(sent).toHaveLength(3);
    pass(1);
    expect(events()[3]).toEqual(["end", "done", 10]);
    expect(sent[3]!.aps["dismissal-date"]).toBe(Math.floor(clock / 1000) + 600);
    see(push, idle);
    pass(120_000);
    expect(sent).toHaveLength(4);
    await push.settled();
    expect(notes).toHaveLength(4);
  });

  it("is not ended by the short gap between two turns", () => {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    see(push, idle);
    pass(SETTLE_MS - 1);
    see(push, busy);
    pass(60_000);
    expect(events().map(([event]) => event)).toEqual(["update"]);
  });

  it("is left alone by a bot frame that says nothing about work", () => {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    see(push, { id: "dog-1", name: "Rex" });
    pass(60_000);
    expect(events().map(([event]) => event)).toEqual(["update"]);
  });

  it("ends with stopped when the turn fails", () => {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    see(push, { ...idle, work: { kind: "stopped", cause: "infrastructure" } });
    pass(SETTLE_MS);
    expect(events().at(-1)).toEqual(["end", "stopped", 10]);
  });

  it("is ended when the dog is deleted", () => {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    dog = undefined;
    push.forgetDog("dog-1");
    pass(SETTLE_MS);
    expect(events().at(-1)).toEqual(["end", "done", 10]);
  });

  it("is ended when it arrives after the dog already finished", () => {
    const push = live();
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    pass(SETTLE_MS);
    expect(events()).toEqual([["end", "done", 10]]);
  });

  it("is caught up after a restart, from a file only its owner can read", async () => {
    dog = busy;
    live().register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    expect(statSync(join(dir, "live-status-push.json")).mode & 0o777).toBe(0o600);
    sent = [];
    dog = idle;
    const restarted = live();
    restarted.resume();
    pass(SETTLE_MS);
    await restarted.settled();
    expect(events()).toEqual([["end", "done", 10]]);
    expect(readFileSync(join(dir, "live-status-push.json"), "utf8")).not.toContain(ACTIVITY);
  });

  it("keeps flapping needs-you changes from spending the urgent budget without end", () => {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    for (let turn = 0; turn < URGENT_PER_HOUR + 6; turn += 1) {
      see(push, turn % 2 ? busy : asking);
      pass(CHANGE_GAP_MS);
    }
    expect(sent.filter((one) => one.priority === 10)).toHaveLength(URGENT_PER_HOUR);
    expect(sent.at(-1)!.priority).toBe(5);
  });
});

describe("a status the home starts", () => {
  it("starts once after the dog has worked a while, with an alert and the dog's name, and at once when it needs you", () => {
    const push = live();
    push.register({ kind: "start", token: START });
    see(push, busy);
    pass(START_AFTER_MS - 1);
    expect(sent).toEqual([]);
    pass(1);
    expect(sent[0]).toMatchObject({
      token: START,
      priority: 10,
      aps: { event: "start", "attributes-type": "LaterDogStatusAttributes", attributes: { botId: "dog-1", name: "Rex" }, alert: { title: "Rex", body: "Running a command" } },
    });
    see(push, asking);
    pass(120_000);
    expect(sent).toHaveLength(1);
  });

  it("is not started for a reply quicker than that", () => {
    const push = live();
    push.register({ kind: "start", token: START });
    see(push, busy);
    pass(2_000);
    see(push, idle);
    pass(60_000);
    expect(sent).toEqual([]);
  });

  it("is started for needs you at once, and not started again until the phone has answered for the last one", () => {
    const push = live();
    push.register({ kind: "start", token: START });
    see(push, asking);
    expect(events()).toEqual([["start", "needsYou", 10]]);
    see(push, idle);
    pass(SETTLE_MS);
    see(push, asking);
    pass(60_000);
    expect(sent).toHaveLength(1);
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    see(push, idle);
    pass(SETTLE_MS);
    see(push, asking);
    expect(events().map(([event]) => event)).toEqual(["start", "update", "end", "start"]);
  });
});

describe("a start that never reached Apple", () => {
  const offline = () => ({ ok: false, gone: false, reason: "no route" });

  it("is tried again after a minute with no further word from the dog, not sooner", async () => {
    const push = live();
    answer = offline;
    push.register({ kind: "start", token: START });
    see(push, asking);
    await push.settled();
    answer = () => ({ ok: true, gone: false });
    pass(UNSENT_START_MS - 1);
    expect(sent).toHaveLength(1);
    pass(1);
    expect(events()).toEqual([["start", "needsYou", 10], ["start", "needsYou", 10]]);
  });

  it("is not tried again once the dog has finished", async () => {
    const push = live();
    answer = offline;
    push.register({ kind: "start", token: START });
    see(push, asking);
    await push.settled();
    see(push, idle);
    pass(UNSENT_START_MS * 3);
    expect(sent).toHaveLength(1);
  });

  it("stops being tried every minute after a few failures", async () => {
    const push = live();
    answer = offline;
    push.register({ kind: "start", token: START });
    see(push, asking);
    for (let attempt = 0; attempt < UNSENT_START_TRIES + 3; attempt += 1) {
      await push.settled();
      pass(UNSENT_START_MS);
    }
    expect(sent).toHaveLength(UNSENT_START_TRIES);
    pass(UNANSWERED_START_MS);
    expect(sent).toHaveLength(UNSENT_START_TRIES + 1);
  });
});

describe("an end that Apple did not accept", () => {
  const busyPush = () => ({ ok: false, gone: false, reason: "TooManyRequests" });
  const stored = () => readFileSync(join(dir, "live-status-push.json"), "utf8");

  async function failedEnd() {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    see(push, idle);
    answer = busyPush;
    pass(SETTLE_MS);
    await push.settled();
    return push;
  }

  const ends = () => events().filter(([event]) => event === "end");

  it("keeps the token and is sent again until it is accepted", async () => {
    const push = await failedEnd();
    expect(stored()).toContain(ACTIVITY);
    answer = () => ({ ok: true, gone: false });
    pass(END_RETRY_MS[0]!);
    await push.settled();
    expect(ends()).toHaveLength(2);
    expect(stored()).not.toContain(ACTIVITY);
    pass(60 * 60_000);
    expect(ends()).toHaveLength(2);
  });

  it("is caught up after a restart", async () => {
    await failedEnd();
    answer = () => ({ ok: true, gone: false });
    timers = [];
    sent = [];
    const restarted = live();
    restarted.resume();
    pass(SETTLE_MS);
    await restarted.settled();
    expect(events()).toEqual([["end", "done", 10]]);
    expect(stored()).not.toContain(ACTIVITY);
  });

  it("is given up after the last try", async () => {
    const push = await failedEnd();
    for (const wait of END_RETRY_MS) {
      pass(wait);
      await push.settled();
    }
    expect(ends()).toHaveLength(END_RETRY_MS.length + 1);
    expect(stored()).not.toContain(ACTIVITY);
  });

  it("does not get the next run's updates, which start a status of their own", async () => {
    const push = await failedEnd();
    push.register({ kind: "start", token: START });
    sent = [];
    see(push, asking);
    expect(sent.map((one) => [one.aps.event, one.token])).toEqual([["start", START]]);
  });
});

describe("turning the switch off", () => {
  it("takes a shown status off the lock screen", async () => {
    const push = live();
    dog = busy;
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    enabled = false;
    push.heard({ kind: "config" });
    await push.settled();
    expect(events().map(([event]) => event)).toEqual(["update", "end"]);
    expect(sent[1]!.aps["dismissal-date"]).toBe(Math.floor(clock / 1000));
    expect(readFileSync(join(dir, "live-status-push.json"), "utf8")).not.toContain(ACTIVITY);
    push.heard({ kind: "config" });
    push.heard({ kind: "bot", bot: busy });
    pass(60 * 60_000);
    expect(sent).toHaveLength(2);
  });

  it("is noticed at the next start of the home", () => {
    dog = busy;
    live().register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    sent = [];
    enabled = false;
    live().resume();
    expect(events().map(([event]) => event)).toEqual(["end"]);
  });

  it("leaves no file behind on a home that never turned it on", () => {
    enabled = false;
    const push = live();
    push.unregister(START);
    push.heard({ kind: "config" });
    push.resume();
    expect(existsSync(join(dir, "live-status-push.json"))).toBe(false);
  });

  it("follows the home's bot frames while on", () => {
    const push = live();
    push.register({ kind: "start", token: START });
    dog = asking;
    push.heard({ kind: "config" });
    push.heard({ kind: "bot", bot: asking });
    expect(events()).toEqual([["start", "needsYou", 10]]);
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    push.heard({ kind: "bot.deleted", botId: "dog-1" });
    pass(SETTLE_MS);
    expect(events().at(-1)).toEqual(["end", "done", 10]);
  });
});

describe("tokens", () => {
  it("are dropped when Apple says they are gone", async () => {
    const push = live();
    dog = busy;
    answer = () => ({ ok: false, gone: true, reason: "Unregistered" });
    push.register({ kind: "activity", token: ACTIVITY, botId: "dog-1" });
    await push.settled();
    expect(readFileSync(join(dir, "live-status-push.json"), "utf8")).not.toContain(ACTIVITY);
    expect(warnings).toEqual(["[live-status] update: Unregistered"]);
    expect(JSON.stringify(notes)).not.toContain(ACTIVITY);
  });

  it("are refused when they are not device tokens or name no dog", () => {
    const push = live();
    expect(push.register({ kind: "start", token: "ExponentPushToken[abc]" })).toBe(false);
    expect(push.register({ kind: "activity", token: ACTIVITY })).toBe(false);
    expect(push.register({ kind: "activity", token: ACTIVITY, botId: "../x" })).toBe(false);
    expect(push.register({ kind: "other", token: ACTIVITY, botId: "dog-1" })).toBe(false);
  });

  it("are registered, read and removed over the phone route", async () => {
    const push = live();
    const route = createLiveStatusRoutes({ push });
    const call = async (method: string, body?: unknown, path = "/api/phone/live-status") => {
      let answered: { status: number; body: unknown } | undefined;
      const out = await route({
        req: {}, res: {}, url: new URL(`http://home${path}`), path, method, auth: {},
        json: (_res: unknown, status: number, value: unknown) => { answered = { status, body: value }; },
        readBody: async () => body,
      } as never);
      return { out, answered };
    };
    expect((await call("GET")).answered).toEqual({ status: 200, body: { on: true, ready: true } });
    expect((await call("POST", { kind: "start", token: START })).answered).toEqual({ status: 200, body: { ok: true, on: true, ready: true } });
    expect((await call("DELETE", { token: START })).answered).toEqual({ status: 200, body: { ok: true } });
    expect(readFileSync(join(dir, "live-status-push.json"), "utf8")).not.toContain(START);
    expect((await call("PUT")).answered?.status).toBe(405);
    expect((await call("GET", undefined, "/api/phone/push")).answered).toBeUndefined();
  });
});
