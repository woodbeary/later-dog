import { describe, expect, it, vi } from "vitest";
import type { PlanProviderRow } from "../plan-usage.ts";
import { AccountBattery, usedUpRest, type AccountBatteryConfig, type BatteryAccount } from "./account-battery.ts";
import { accountUsage, withRestingUntil } from "./account-usage.ts";

const NOW = Date.parse("2026-11-08T12:00:00Z");
const HOUR = 3600_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();

const claude = (instanceId: string): BatteryAccount => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, eligible: true, signedIn: true,
  models: ["claude-opus-5"], defaultModel: "claude-opus-5",
});
const ACCOUNTS = [claude("home"), claude("abel"), claude("beth"), claude("cara")];
const ON: AccountBatteryConfig = { enabled: true, order: { claudeAgent: ["home", "abel", "beth", "cara"] } };
const ON_ABEL = { instanceId: "abel", model: "claude-opus-5" };

const window = (usedPercent: number, resetsAt: string) => ({ available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt });
const reading = (id: string, fiveHour: number, weekly: number): PlanProviderRow => ({
  id, name: id, driver: "claude", plan: "Max", ok: true, error: null,
  fiveHour: window(fiveHour, at(2 * HOUR)), weekly: window(weekly, at(72 * HOUR)), extra: [], models: [],
});

function setup(abel: PlanProviderRow) {
  let now = NOW;
  const readings: Record<string, PlanProviderRow> = {
    home: reading("home", 70, 20), abel, beth: reading("beth", 50, 10), cara: reading("cara", 10, 5),
  };
  const battery = new AccountBattery({
    config: () => ON, accounts: () => ACCOUNTS, now: () => now, usage: (id) => readings[id],
  });
  return { battery, advance: (ms: number) => { now += ms; } };
}

describe("an account at 100% of a usage window", () => {
  it("counts as used up until that window resets, with no limit event recorded", () => {
    expect(usedUpRest(reading("abel", 100, 40), NOW)).toEqual({ until: at(2 * HOUR), kind: "session", since: at(0) });
    expect(usedUpRest(reading("abel", 30, 100), NOW)).toEqual({ until: at(72 * HOUR), kind: "weekly", since: at(0) });
    expect(usedUpRest(reading("abel", 100, 100), NOW)?.until).toBe(at(72 * HOUR));
    expect(usedUpRest(reading("abel", 99, 40), NOW)).toBeUndefined();
    expect(usedUpRest(reading("abel", 100, 40), NOW + 2 * HOUR)).toBeUndefined();
    expect(usedUpRest({ ...reading("abel", 100, 40), ok: false }, NOW)).toBeUndefined();
  });

  it.each([["5-hour", reading("abel", 100, 40)], ["7-day", reading("abel", 20, 100)]])("is resting and never picked at 100%% %s", (_label, abel) => {
    const { battery } = setup(abel);
    expect(battery.restOf(claude("abel"), ACCOUNTS)).toBeDefined();
    expect(battery.status(ACCOUNTS).resting.abel?.until).toBe(abel.weekly.usedPercent === 100 ? at(72 * HOUR) : at(2 * HOUR));
    expect(battery.route(ON_ABEL, ACCOUNTS).instanceId).not.toBe("abel");
    battery.markExhausted("home", { resetsAt: at(HOUR) });
    battery.markExhausted("beth", { resetsAt: at(HOUR) });
    battery.markExhausted("cara", { resetsAt: at(HOUR) });
    expect(battery.route({ instanceId: "home", model: "claude-opus-5" }, ACCOUNTS).instanceId).toBe("home");
  });

  it("moves a dog off a full account to the account with the most left, before and after a real failure", () => {
    const { battery } = setup(reading("abel", 100, 40));
    expect(battery.route(ON_ABEL, ACCOUNTS, "pinned-dog").instanceId).toBe("cara");
    battery.trackTurn("pinned-dog", { generation: "g1", instanceId: "abel", rerun: vi.fn(async () => undefined) });
    const moved = battery.nextAccount({ threadId: "pinned-dog", generation: "g1", stopReason: "usage_limit", ranOn: "abel", selection: ON_ABEL, accounts: ACCOUNTS });
    expect(moved?.to.instanceId).toBe("cara");
    expect(moved?.rest).toMatchObject({ until: at(2 * HOUR), kind: "session" });
  });

  it("is usable again once the reset time passes", () => {
    const { battery, advance } = setup(reading("abel", 100, 40));
    expect(battery.route(ON_ABEL, ACCOUNTS, "pinned-dog").instanceId).toBe("cara");
    advance(2 * HOUR + 1);
    expect(battery.restOf(claude("abel"), ACCOUNTS)).toBeUndefined();
    expect(battery.status(ACCOUNTS).resting.abel).toBeUndefined();
    expect(battery.route(ON_ABEL, ACCOUNTS, "pinned-dog")).toBe(ON_ABEL);
  });

  it("goes back to the chosen account when a fallback runs out and the chosen one can run again", () => {
    const { battery } = setup(reading("abel", 80, 40));
    battery.trackTurn("pinned-dog", { generation: "g1", instanceId: "beth", rerun: vi.fn(async () => undefined) });
    const moved = battery.nextAccount({ threadId: "pinned-dog", generation: "g1", stopReason: "usage_limit", ranOn: "beth", selection: ON_ABEL, accounts: ACCOUNTS });
    expect(moved?.to.instanceId).toBe("abel");
  });

  it("reports the same used-up state to the usage sheet and the account_usage tool", () => {
    const abel = reading("abel", 100, 40);
    const { battery } = setup(abel);
    const rest = (instanceId: string) => {
      const account = ACCOUNTS.find((candidate) => candidate.instanceId === instanceId);
      return account ? battery.restOf(account, ACCOUNTS) : undefined;
    };
    const report = withRestingUntil({ fetchedAt: at(0), providers: [abel, reading("cara", 10, 5)] }, rest);
    expect(report.providers.map((row) => row.restingUntil)).toEqual([at(2 * HOUR), undefined]);
    const usage = accountUsage(ACCOUNTS.map((account) => ({ account, row: reading(account.instanceId, account.instanceId === "abel" ? 100 : 10, 5), rest: rest(account.instanceId) })), "abel", NOW);
    expect(usage.accounts.find((row) => row.id === "abel")).toMatchObject({ status: "resting", restingUntil: at(2 * HOUR) });
    expect(usage.roomiest).not.toBe("abel");
  });

  it("tells the app when a reading turns an account used up", () => {
    const onChange = vi.fn();
    const readings: Record<string, PlanProviderRow> = { abel: reading("abel", 50, 40) };
    const battery = new AccountBattery({ config: () => ON, now: () => NOW, usage: (id) => readings[id], onChange });
    battery.noteReadings(ACCOUNTS);
    expect(onChange).not.toHaveBeenCalled();
    readings.abel = reading("abel", 100, 40);
    battery.noteReadings(ACCOUNTS);
    expect(onChange).toHaveBeenCalledOnce();
    battery.noteReadings(ACCOUNTS);
    expect(onChange).toHaveBeenCalledOnce();
  });
});

describe("a Codex account past its plan window that still has paid credits", () => {
  const codex: BatteryAccount = {
    instanceId: "codex", driverKind: "codex", displayName: "ChatGPT", enabled: true, eligible: true, signedIn: true,
    models: ["gpt-6.1-sol"], defaultModel: "gpt-6.1-sol",
  };
  const accounts = [codex, claude("avery")];
  const config: AccountBatteryConfig = { enabled: true, order: { codex: ["codex"], claudeAgent: ["avery"] }, sequence: ["codex", "avery"] };
  const chosen = { instanceId: "codex", model: "gpt-6.1-sol", effort: "medium" as const };
  const weeklyFull = (credits?: PlanProviderRow["credits"]): PlanProviderRow => ({
    id: "codex", name: "codex", driver: "codex", plan: "pro", ok: true, error: null,
    fiveHour: window(0, at(HOUR)), weekly: window(100, at(96 * HOUR)), extra: [], models: [], ...(credits ? { credits } : {}),
  });
  const batteryWith = (codexRow: () => PlanProviderRow | undefined) => new AccountBattery({
    config: () => config, accounts: () => accounts, now: () => NOW, usage: (id) => (id === "codex" ? codexRow() : reading(id, 10, 10)),
  });

  it("is not called used up, so the dog stays on the Codex it was set to, and the chat is told once that it runs on credits", () => {
    const credited = weeklyFull({ unlimited: false, balance: "42" });
    expect(usedUpRest(credited, NOW)).toBeUndefined();
    const kept = batteryWith(() => credited);
    expect(kept.route(chosen, accounts, "clover")).toEqual(chosen);
    expect(kept.arrive("clover", chosen, "codex", accounts)).toMatch(/^Using credits on ChatGPT — its weekly limit is used up until /);
    expect(kept.route(chosen, accounts, "clover")).toEqual(chosen);
    expect(kept.arrive("clover", chosen, "codex", accounts)).toBeUndefined();
  });

  it("does not flip between Codex and Claude as the reading comes and goes, and says it runs on credits only once", () => {
    let row: PlanProviderRow | undefined;
    const flapping = batteryWith(() => row);
    const notices: Array<string | undefined> = [];
    for (const next of [undefined, weeklyFull({ unlimited: true, balance: null }), undefined, weeklyFull({ unlimited: false, balance: "3" })]) {
      row = next;
      const routed = flapping.route(chosen, accounts, "clover");
      expect(routed.instanceId).toBe("codex");
      notices.push(flapping.arrive("clover", chosen, routed.instanceId, accounts));
    }
    expect(notices).toEqual([undefined, expect.stringMatching(/^Using credits on ChatGPT — its weekly limit is used up until /), undefined, undefined]);
  });

  it("waits on ChatGPT instead of moving to Claude when the window is full and there are no credits", () => {
    const empty = batteryWith(() => weeklyFull());
    expect(usedUpRest(weeklyFull(), NOW)?.kind).toBe("weekly");
    expect(empty.route(chosen, accounts, "clover")).toEqual(chosen);
    expect(empty.decide(chosen, accounts, "clover")).toMatchObject({ kind: "waiting", blocked: "limit" });
    expect(empty.readyAt(chosen, accounts, "clover")).toBe(at(96 * HOUR));
  });;
});
