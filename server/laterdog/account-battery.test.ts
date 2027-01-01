import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlanProviderRow } from "../plan-usage.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import {
  AccountBattery, AccountTroubles, DEFAULT_REST_MS, earlierTrouble, foldedTroubleTool, troubleKind, USAGE_REFRESH_WAIT_MS, batteryEnabled, creditsNotice, homeNotice, pastPlan, chosenModelOn, crossEngineNotice, engineName, selectionOnAccount, batterySequence, batteryOrder, checkBatteryConfig, effectiveOrder, limitRowToReplace, percentLeft, planResetAt, recharges, resetLabel, routeSelection, usedUpRest,
  routedNotice, switchNotice, withoutAccount,
  type AccountBatteryConfig, type BatteryAccount, type Rest, passesOnAccount, adjustsSignedOut } from "./account-battery.ts";

const NOW = Date.parse("2026-10-07T18:30:00Z");
const HOUR = 3600_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();

const account = (instanceId: string, extra: Partial<BatteryAccount> = {}): BatteryAccount => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, eligible: true, signedIn: true,
  models: ["claude-sonnet-5", "claude-opus-5"], ...extra,
});
const ACCOUNTS = [account("claude"), account("claude-b"), account("claude-c")];
const ON: AccountBatteryConfig = { enabled: true, order: { claudeAgent: ["claude-b", "claude", "claude-c"] } };
const SELECTION = { instanceId: "claude", model: "claude-sonnet-5", effort: "high" as const };
const route = (overrides: Partial<Parameters<typeof routeSelection>[0]> = {}) =>
  routeSelection({ config: ON, selection: SELECTION, accounts: ACCOUNTS, resting: {}, now: NOW, ...overrides });
const rest = (offset: number, extra: Partial<Rest> = {}): Rest => ({ until: at(offset), since: at(0), ...extra });

const dirs: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "laterdog-battery-")); dirs.push(dir); return dir; };
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

describe("same engine before another engine", () => {
  const codex = account("codex", { driverKind: "codex", models: ["gpt-5.5"], defaultModel: "gpt-5.5" });
  const accounts = [...ACCOUNTS, codex];
  const config = { ...ON, auto: true, sequence: ["claude", "claude-b", "codex", "claude-c"] };
  const reading = (left: number): PlanProviderRow => ({
    ok: true, fiveHour: { available: true, usedPercent: 100 - left, resetsAt: at(5 * HOUR) },
    weekly: { available: true, usedPercent: 100 - left, resetsAt: at(72 * HOUR) }, extra: [], models: [],
  } as unknown as PlanProviderRow);
  const usage = (id: string) => reading(({ claude: 0, "claude-b": 0, "claude-c": 30, codex: 95 } as Record<string, number>)[id] ?? 0);
  const resting = { claude: rest(72 * HOUR, { kind: "weekly" }), "claude-b": rest(72 * HOUR, { kind: "weekly" }) };

  it("moves a Claude chat to another Claude account even when Codex has more room", () => {
    expect(route({ config, accounts, resting, usage })).toEqual({ ...SELECTION, instanceId: "claude-c" });
  });

  it("never moves to Codex by itself, even once every Claude account is out", () => {
    const allOut = { ...resting, "claude-c": rest(72 * HOUR, { kind: "weekly" }) };
    expect(route({ config, accounts, resting: allOut, usage })).toBe(SELECTION);
  });
});

describe("using a limit reset", () => {
  it("lifts every limit rest of that login, even one with a known time and no window, and keeps a sign-in stop", () => {
    const accounts = [
      account("codex", { driverKind: "codex", email: "me@example.test" }),
      account("codex-twin", { driverKind: "codex", email: "ME@example.test" }),
      account("codex-other", { driverKind: "codex", email: "work@example.test" }),
    ];
    const battery = new AccountBattery({ config: () => ON, now: () => NOW });
    battery.markExhausted("codex", { resetsAt: at(48 * HOUR) });
    battery.markExhausted("codex-twin", { resetsAt: at(48 * HOUR), kind: "weekly" });
    battery.markExhausted("codex-other", { resetsAt: at(48 * HOUR) });
    battery.needsSetup("claude");
    expect(battery.restingUntil("codex", accounts)).toBe(at(48 * HOUR));

    expect(battery.limitResetUsed("codex", accounts)).toEqual(["codex", "codex-twin"]);
    expect(battery.restingUntil("codex", accounts)).toBeUndefined();
    expect(battery.restingUntil("codex-twin", accounts)).toBeUndefined();
    expect(battery.restingUntil("codex-other", accounts)).toBe(at(48 * HOUR));
    expect(battery.limitResetUsed("claude", ACCOUNTS)).toEqual(["claude"]);
    expect(battery.restingUntil("claude", ACCOUNTS)).toBeDefined();
  });
});

describe("routing", () => {
  it("changes nothing while the battery is off or for an account it does not manage", () => {
    expect(route({ config: { ...ON, enabled: false } })).toBe(SELECTION);
    expect(route({ config: undefined })).toBe(SELECTION);
    const api = { ...SELECTION, instanceId: "claudeApi" };
    expect(route({ selection: api, accounts: [...ACCOUNTS, account("claudeApi", { eligible: false })] })).toBe(api);
    expect(route({ selection: { ...SELECTION, instanceId: "codex" } })).toEqual({ ...SELECTION, instanceId: "codex" });
  });

  it("runs on the account the conversation picked, keeping the model, effort and variant", () => {
    expect(route()).toBe(SELECTION);
    const picked = { instanceId: "claude-c", model: "claude-opus-5", variant: "fast" };
    expect(route({ selection: picked })).toBe(picked);
  });

  it("passes over a resting, disabled, signed-out or not-yet-checked pick to the next account in the order", () => {
    const resting = { claude: rest(HOUR) };
    expect(route({ resting })).toEqual({ ...SELECTION, instanceId: "claude-b" });
    expect(route({ resting: { ...resting, "claude-b": rest(2 * HOUR) } })).toEqual({ ...SELECTION, instanceId: "claude-c" });
    expect(route({ accounts: [account("claude", { enabled: false }), account("claude-b"), account("claude-c")] }).instanceId).toBe("claude-b");
    expect(route({ accounts: [account("claude", { signedIn: false }), account("claude-b"), account("claude-c")] }).instanceId).toBe("claude-b");
    expect(route({ resting, accounts: [account("claude"), account("claude-b", { models: ["claude-opus-5"] }), account("claude-c")] }).instanceId).toBe("claude-c");
    expect(route({ resting, accounts: [account("claude"), account("claude-b", { signedIn: undefined }), account("claude-c")] }).instanceId).toBe("claude-c");
    expect(route({ accounts: [account("claude", { signedIn: undefined }), account("claude-b"), account("claude-c")] })).toBe(SELECTION);
    expect(route({ resting, selection: { ...SELECTION, model: "claude-custom-fixture" } }).instanceId).toBe("claude-b");
  });

  it("comes back to the pick once its limit has reset, and keeps it when every account rests", () => {
    expect(route({ resting: { claude: rest(-1) } })).toBe(SELECTION);
    expect(route({ resting: { "claude-b": rest(HOUR), claude: rest(HOUR), "claude-c": rest(HOUR) } })).toBe(SELECTION);
  });

  it("stops only that model family for an Opus or Sonnet limit", () => {
    const opus = { claude: rest(HOUR, { kind: "opus" }) };
    expect(route({ resting: opus })).toBe(SELECTION);
    expect(route({ resting: opus, selection: { ...SELECTION, model: "claude-opus-5" } }).instanceId).toBe("claude-b");
  });

  it("rests accounts signed in to the same login together", () => {
    const twins = [account("claude", { email: "me@example.test" }), account("claude-b", { email: "work@example.test" }), account("claude-c", { email: "ME@example.test" })];
    const resting = { claude: rest(HOUR) };
    expect(route({ accounts: twins, resting, config: { enabled: true, order: { claudeAgent: ["claude", "claude-c", "claude-b"] } } }).instanceId).toBe("claude-b");
  });

  it("continues a Codex conversation on another Codex account, and never on Claude", () => {
    const codex = (instanceId: string) => account(instanceId, { driverKind: "codex", models: ["gpt-5.5-codex"] });
    const accounts = [...ACCOUNTS, codex("chatgpt"), codex("chatgpt-b")];
    const config = { enabled: true, order: { ...ON.order, codex: ["chatgpt-b", "chatgpt"] } };
    const selection = { instanceId: "chatgpt", model: "gpt-5.5-codex" };
    expect(route({ config, accounts, selection })).toBe(selection);
    expect(route({ config, accounts, selection, resting: { chatgpt: rest(HOUR) } })).toEqual({ instanceId: "chatgpt-b", model: "gpt-5.5-codex" });
    expect(route({ config, accounts, selection, resting: { "chatgpt-b": rest(HOUR), chatgpt: rest(HOUR) } })).toBe(selection);
  });

  it("orders the saved accounts first, then any added since, without removed or ineligible ones", () => {
    const accounts = [...ACCOUNTS, account("claude-new"), account("claudeApi", { eligible: false })];
    expect(batteryOrder({ enabled: true, order: { claudeAgent: ["claude-c", "gone", "claudeApi", "claude"] } }, accounts))
      .toEqual({ claudeAgent: ["claude-c", "claude", "claude-b", "claude-new"], codex: [] });
    expect(batteryOrder(undefined, accounts)).toEqual({ claudeAgent: ["claude", "claude-b", "claude-c", "claude-new"], codex: [] });
  });
});

describe("settings", () => {
  it("accepts only Claude and Codex subscription accounts, each once, each in its own engine's order", () => {
    expect(checkBatteryConfig({ enabled: true, order: { claudeAgent: ["claude-b", "claude", "claude-b"] } }, ACCOUNTS))
      .toEqual({ ok: true, config: { enabled: true, order: { claudeAgent: ["claude-b", "claude"] } } });
    const codex = [account("chatgpt", { driverKind: "codex" }), account("chatgpt-b", { driverKind: "codex" })];
    expect(checkBatteryConfig({ enabled: true, order: { codex: ["chatgpt-b", "chatgpt"] } }, [...ACCOUNTS, ...codex]))
      .toEqual({ ok: true, config: { enabled: true, order: { codex: ["chatgpt-b", "chatgpt"] } } });
    expect(checkBatteryConfig({ enabled: true, order: { codex: ["claude"] } }, [...ACCOUNTS, ...codex])).toMatchObject({ ok: false, error: expect.stringContaining("claude") });
    expect(checkBatteryConfig({ enabled: true, order: { grokAgent: ["grok"] } }, ACCOUNTS)).toMatchObject({ ok: false, error: expect.stringMatching(/Claude, ChatGPT, Antigravity and Gemini accounts only/) });
    expect(checkBatteryConfig({ enabled: true, order: { claudeAgent: ["claudeApi"] } }, [...ACCOUNTS, account("claudeApi", { eligible: false })]))
      .toMatchObject({ ok: false, error: expect.stringContaining("claudeApi") });
    expect(checkBatteryConfig({ enabled: false, order: {} }, ACCOUNTS)).toEqual({ ok: true, config: { enabled: false, order: {} } });
  });

  it("lets a removed account go from the order", () => {
    expect(withoutAccount(ON, "claude")).toEqual({ enabled: true, order: { claudeAgent: ["claude-b", "claude-c"] } });
    expect(withoutAccount({ ...ON, auto: true }, "claude")).toEqual({ enabled: true, order: { claudeAgent: ["claude-b", "claude-c"] }, auto: true });
    expect(withoutAccount(ON, "elsewhere")).toBeUndefined();
    expect(withoutAccount(undefined, "claude")).toBeUndefined();
  });

  it("keeps the saved order and the other switches when only part of the setting changes", () => {
    const current = { enabled: true, order: { claudeAgent: ["claude-c", "claude"] } };
    expect(checkBatteryConfig({ auto: true }, ACCOUNTS, current)).toEqual({ ok: true, config: { ...current, auto: true } });
    expect(checkBatteryConfig({ enabled: false }, ACCOUNTS, { ...current, auto: true })).toEqual({ ok: true, config: { enabled: false, order: current.order, auto: true } });
    expect(checkBatteryConfig({ auto: false }, ACCOUNTS, { ...current, auto: true })).toEqual({ ok: true, config: { ...current, auto: false } });
    expect(checkBatteryConfig({ order: { claudeAgent: ["claude-b"] } }, ACCOUNTS, current)).toEqual({ ok: true, config: { enabled: true, order: { claudeAgent: ["claude-b"] } } });
    expect(checkBatteryConfig({ order: { claudeAgent: ["nobody"] } }, ACCOUNTS, current)).toMatchObject({ ok: false, error: expect.stringContaining("nobody") });
    expect(checkBatteryConfig({ auto: true }, ACCOUNTS)).toEqual({ ok: true, config: { enabled: true, order: {}, auto: true } });
  });
});

describe("most available first", () => {
  const closed = { available: false, usedPercent: null, remainingPercent: null, resetsAt: null };
  const open = (used: number, resetsAt: string) => ({ available: true, usedPercent: used, remainingPercent: 100 - used, resetsAt });
  const reading = (id: string, fiveHour: number | null, weekly: number | null, extra: { fiveHourResets?: string; ok?: boolean } = {}): PlanProviderRow => ({
    id, name: id, driver: "claude", plan: "Max", ok: extra.ok ?? true, error: null,
    fiveHour: fiveHour === null ? closed : open(fiveHour, extra.fiveHourResets ?? at(2 * HOUR)),
    weekly: weekly === null ? closed : open(weekly, at(72 * HOUR)),
    extra: [], models: [],
  });
  const AUTO: AccountBatteryConfig = { ...ON, auto: true };

  it("reads what is left as the tighter of the 5-hour and weekly windows, counting a window that has reset as full", () => {
    expect(percentLeft(reading("claude", 30, 80), NOW)).toBe(20);
    expect(percentLeft(reading("claude", 90, 10), NOW)).toBe(10);
    expect(percentLeft(reading("claude", 90, null), NOW)).toBe(10);
    expect(percentLeft(reading("claude", 90, 10, { fiveHourResets: at(-1) }), NOW)).toBe(90);
    expect(percentLeft(reading("claude", null, null), NOW)).toBeUndefined();
    expect(percentLeft(reading("claude", 30, 80, { ok: false }), NOW)).toBeUndefined();
    expect(percentLeft(undefined, NOW)).toBeUndefined();
  });

  it("ranks by what is left, resting accounts last and unknown usage after known, with the saved order breaking ties", () => {
    const accounts = [...ACCOUNTS, account("claude-d"), account("claude-e")];
    const saved = { ...AUTO, order: { claudeAgent: ["claude-b", "claude", "claude-c", "claude-d", "claude-e"] } };
    const readings: Record<string, PlanProviderRow> = {
      claude: reading("claude", 20, 30), "claude-b": reading("claude-b", 70, 10), "claude-c": reading("claude-c", 10, 30), "claude-e": reading("claude-e", 0, 0),
    };
    const order = (config: AccountBatteryConfig) =>
      effectiveOrder({ config, accounts, resting: { "claude-e": rest(HOUR) }, now: NOW, usage: (id) => readings[id] }).claudeAgent;
    expect(order(saved)).toEqual(["claude", "claude-c", "claude-b", "claude-d", "claude-e"]);
    expect(order({ ...saved, auto: false })).toEqual(saved.order.claudeAgent);
    expect(order({ ...saved, enabled: false })).toEqual(saved.order.claudeAgent);
    expect(effectiveOrder({ config: saved, accounts, resting: {}, now: NOW }).claudeAgent).toEqual(saved.order.claudeAgent);
  });

  it("still runs on the pick while it can, then on the account with the most left", () => {
    const readings: Record<string, PlanProviderRow> = {
      claude: reading("claude", 50, 50), "claude-b": reading("claude-b", 90, 20), "claude-c": reading("claude-c", 40, 10),
    };
    const usage = (id: string) => readings[id];
    expect(route({ config: AUTO, usage })).toBe(SELECTION);
    expect(route({ config: AUTO, usage, resting: { claude: rest(HOUR) } }).instanceId).toBe("claude-c");
    expect(route({ config: ON, usage, resting: { claude: rest(HOUR) } }).instanceId).toBe("claude-c");
  });

  it("keeps a turn on its account until that account is nearly empty", () => {
    const readings: Record<string, PlanProviderRow> = {
      claude: reading("claude", 40, 94), "claude-b": reading("claude-b", 100, 0), "claude-c": reading("claude-c", 30, 21),
    };
    const instance = new AccountBattery({ config: () => ON, now: () => NOW, usage: (id) => readings[id] });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-low")).toBe(SELECTION);
    expect(instance.arrive("thread-low", SELECTION, "claude", ACCOUNTS)).toBeUndefined();
    readings["claude-c"] = reading("claude-c", 90, 21);
    expect(instance.route(SELECTION, ACCOUNTS, "thread-low")).toBe(SELECTION);
    readings["claude-c"] = reading("claude-c", 30, 21);
    readings.claude = reading("claude", 40, 99);
    expect(new AccountBattery({ config: () => ({ ...ON, enabled: false }), now: () => NOW, usage: (id) => readings[id] }).route(SELECTION, ACCOUNTS, "thread-low")).toBe(SELECTION);
    expect(instance.route(SELECTION, ACCOUNTS, "thread-low").instanceId).toBe("claude-c");
  });

  it("brings back an account it only guessed was out once a newer reading shows room, and keeps a known reset or a reading that agrees", () => {
    let now = NOW;
    const readings: Record<string, PlanProviderRow> = {};
    const readAt: Record<string, number> = {};
    const instance = new AccountBattery({ config: () => ON, now: () => now, usage: (id) => readings[id], usageAt: (id) => readAt[id] });
    const routed = (selection = SELECTION) => instance.route(selection, ACCOUNTS, "thread-guess").instanceId;
    instance.markExhausted("claude");
    readings.claude = reading("claude", 10, 56);
    readAt.claude = NOW - 1;
    expect(routed()).toBe("claude-b");
    now = NOW + 60_000;
    readAt.claude = now;
    readings.claude = reading("claude", 100, 56);
    expect(routed()).toBe("claude-b");
    readings.claude = reading("claude", 10, 56);
    expect(routed()).toBe("claude");
    expect(instance.status(ACCOUNTS).resting).not.toHaveProperty("claude");
    instance.markExhausted("claude", { resetsAt: at(2 * HOUR), kind: "session" });
    now = NOW + 120_000;
    readAt.claude = now;
    expect(routed()).toBe("claude-b");
    instance.recovered("claude", now);
    instance.markExhausted("claude", { kind: "opus" });
    now = NOW + 180_000;
    readAt.claude = now;
    expect(routed({ ...SELECTION, model: "claude-opus-5" })).toBe("claude-b");
  });

  it("accepts a fresh weekly reset and keeps an unchanged lagging reading after another quota refusal", () => {
    let now = NOW;
    let row = reading("claude", 0, 100);
    let readAt = NOW - 1;
    const file = join(scratch(), "battery.json");
    const options = { file, config: () => ON, now: () => now, usage: () => row, usageAt: () => readAt };
    const battery = new AccountBattery(options);
    battery.markExhausted("claude", { resetsAt: at(72 * HOUR), kind: "weekly" });
    row = reading("claude", 0, 0);
    expect(battery.status(ACCOUNTS).resting).toHaveProperty("claude");
    now += 60_000;
    readAt = now;
    battery.noteReadings(ACCOUNTS);
    expect(battery.status(ACCOUNTS).resting).not.toHaveProperty("claude");
    expect(battery.route(SELECTION, ACCOUNTS, "reset")).toBe(SELECTION);
    expect(new AccountBattery(options).status(ACCOUNTS).resting).not.toHaveProperty("claude");

    battery.markExhausted("claude", { resetsAt: at(72 * HOUR), kind: "weekly" });
    now += 60_000;
    readAt = now;
    battery.noteReadings(ACCOUNTS);
    expect(battery.status(ACCOUNTS).resting).toHaveProperty("claude");
    expect(new AccountBattery(options).status(ACCOUNTS).resting).toHaveProperty("claude");
  });

  it("reconciles a saved legacy hold after a newer reset reading and preserves a still-exhausted account", () => {
    const file = join(scratch(), "battery.json");
    writeFileSync(file, JSON.stringify({ version: 1, resting: {
      claude: rest(72 * HOUR, { kind: "weekly" }),
      "claude-b": rest(5 * HOUR, { kind: "session" }),
    } }));
    const rows = { claude: reading("claude", 0, 0), "claude-b": reading("claude-b", 100, 44) };
    const battery = new AccountBattery({ file, config: () => ON, now: () => NOW + 1, usage: (id) => rows[id as keyof typeof rows], usageAt: () => NOW + 1 });
    battery.noteReadings(ACCOUNTS);
    expect(battery.status(ACCOUNTS).resting).not.toHaveProperty("claude");
    expect(battery.status(ACCOUNTS).resting["claude-b"].kind).toBe("session");
    expect(JSON.parse(readFileSync(file, "utf8")).resting).not.toHaveProperty("claude");
  });

  it("recognizes newly available credits without clearing setup or model-specific holds", () => {
    let now = NOW;
    let row = reading("claude", 100, 100);
    const battery = new AccountBattery({ config: () => ON, now: () => now, usage: () => row, usageAt: () => now });
    battery.markExhausted("claude", { resetsAt: at(72 * HOUR), kind: "weekly" });
    battery.markExhausted("claude-b", { resetsAt: at(72 * HOUR), kind: "opus" });
    battery.needsSetup("claude-c");
    now += 1;
    row = { ...row, credits: { unlimited: false, balance: "49.5" } };
    battery.noteReadings(ACCOUNTS);
    const resting = battery.status(ACCOUNTS).resting;
    expect(resting).not.toHaveProperty("claude");
    expect(resting).not.toHaveProperty("claude-b");
    expect(battery.restOf(account("claude-b"), ACCOUNTS, "claude-opus-5")).toMatchObject({ kind: "opus", model: "Opus" });
    expect(resting["claude-c"].kind).toBe("setup");
  });

  it.each([
    ["zero", { unlimited: false, balance: "0" }, false],
    ["negative", { unlimited: false, balance: "-3" }, false],
    ["no", undefined, false],
    ["unknown", { unlimited: false, balance: null }, true],
    ["positive", { unlimited: false, balance: "12.5" }, true],
    ["unlimited", { unlimited: true, balance: null }, true],
  ] as const)("keeps a weekly hold unless the %s credits on a used-up account are spendable", (_, credits, spendable) => {
    let now = NOW;
    let row = reading("claude", 100, 100);
    const battery = new AccountBattery({ config: () => ON, now: () => now, usage: () => row, usageAt: () => now });
    battery.markExhausted("claude", { resetsAt: at(72 * HOUR), kind: "weekly" });
    now += 1;
    row = { ...row, ...(credits ? { credits: { ...credits } } : {}) };
    battery.noteReadings(ACCOUNTS);
    expect(battery.status(ACCOUNTS).resting.claude?.kind).toBe(spendable ? undefined : "weekly");
    expect(usedUpRest(row, now)?.kind).toBe(spendable ? undefined : "weekly");
  });

  it("reports the order it will use and moves a turn that ran out to the account with the most left", () => {
    const readings: Record<string, PlanProviderRow> = {
      claude: reading("claude", 100, 40), "claude-b": reading("claude-b", 90, 20), "claude-c": reading("claude-c", 40, 10),
    };
    const instance = new AccountBattery({ config: () => AUTO, now: () => NOW, usage: (id) => readings[id] });
    expect(instance.status(ACCOUNTS)).toMatchObject({ enabled: true, auto: true, order: { claudeAgent: ["claude-c", "claude-b", "claude"] } });
    instance.trackTurn("thread-1", { generation: "g1", instanceId: "claude", requestMessageId: "m1", rerun: vi.fn(async () => undefined) });
    instance.markExhausted("claude", { resetsAt: at(HOUR), kind: "session" });
    expect(instance.nextAccount({ threadId: "thread-1", generation: "g1", stopReason: "usage_limit", ranOn: "claude", selection: SELECTION, accounts: ACCOUNTS }))
      .toMatchObject({ from: { instanceId: "claude" }, to: { instanceId: "claude-c" } });
    readings["claude-b"] = reading("claude-b", 0, 0);
    expect(instance.status(ACCOUNTS).order.claudeAgent).toEqual(["claude-b", "claude-c", "claude"]);
  });

  describe("when an account runs out", () => {
    const abel = account("claude", { displayName: "abel" });
    const avery = account("claude-avery", { displayName: "avery" });
    const daniel = account("claude-daniel", { displayName: "daniel" });
    const jacob = account("claude-jacob", { displayName: "jacob" });
    const accounts = [abel, avery, daniel, jacob];
    const sequence = ["claude", "claude-jacob", "claude-avery", "claude-daniel"];
    const config = (auto: boolean): AccountBatteryConfig => ({ enabled: true, order: { claudeAgent: sequence }, sequence, auto });
    const onDaniel = { ...SELECTION, instanceId: "claude-daniel" };
    const ranOut = (instance: AccountBattery) => {
      instance.trackTurn("olivia", { generation: "g1", instanceId: "claude-daniel", requestMessageId: "m1", rerun: vi.fn(async () => undefined) });
      instance.markExhausted("claude-jacob", { resetsAt: at(30 * HOUR), kind: "weekly" });
      instance.markExhausted("claude-daniel", { resetsAt: at(HOUR), kind: "session" });
      return instance.nextAccount({ threadId: "olivia", generation: "g1", stopReason: "usage_limit", ranOn: "claude-daniel", selection: onDaniel, accounts })?.to.instanceId;
    };

    it("moves the chat to the account with the most left, never one that is almost empty, whatever the saved order", () => {
      const readings: Record<string, PlanProviderRow> = { claude: reading("claude", 99, 40), "claude-avery": reading("claude-avery", 20, 30) };
      for (const auto of [true, false]) {
        expect(ranOut(new AccountBattery({ config: () => config(auto), now: () => NOW, usage: (id) => readings[id] }))).toBe("claude-avery");
      }
      readings["claude-avery"] = reading("claude-avery", 97, 30);
      expect(ranOut(new AccountBattery({ config: () => config(true), now: () => NOW, usage: (id) => readings[id] }))).toBe("claude-avery");
    });

    it("ranks an account it has no reading for ahead of one known to be almost empty", () => {
      const readings: Record<string, PlanProviderRow> = { claude: reading("claude", 99, 40) };
      expect(ranOut(new AccountBattery({ config: () => config(true), now: () => NOW, usage: (id) => readings[id] }))).toBe("claude-avery");
    });

    it("reads usage again before choosing when its readings are missing or old, rather than going by the saved order", async () => {
      const readings: Record<string, PlanProviderRow> = {};
      const readAt: Record<string, number> = {};
      const refreshUsage = vi.fn(async () => {
        readings.claude = reading("claude", 99, 40);
        readings["claude-avery"] = reading("claude-avery", 20, 30);
        for (const id of Object.keys(readings)) readAt[id] = NOW;
      });
      const instance = new AccountBattery({ config: () => config(true), now: () => NOW, usage: (id) => readings[id], usageAt: (id) => readAt[id], refreshUsage });
      await instance.freshenUsage(accounts);
      expect(refreshUsage).toHaveBeenCalledTimes(1);
      expect(ranOut(instance)).toBe("claude-avery");
      await instance.freshenUsage(accounts);
      expect(refreshUsage).toHaveBeenCalledTimes(1);
    });

    it("starts reading usage again as soon as an account runs out, and gives up waiting on a reading that hangs", async () => {
      vi.useFakeTimers();
      try {
        const refreshUsage = vi.fn(() => new Promise<void>(() => undefined));
        const instance = new AccountBattery({ config: () => config(true), now: () => NOW, usage: () => undefined, refreshUsage });
        instance.trackTurn("olivia", { generation: "g1", instanceId: "claude-daniel", requestMessageId: "m1", rerun: vi.fn(async () => undefined) });
        instance.nextAccount({ threadId: "olivia", generation: "g1", stopReason: "usage_limit", ranOn: "claude-daniel", selection: onDaniel, accounts });
        expect(refreshUsage).toHaveBeenCalledTimes(1);
        const waited = instance.freshenUsage(accounts);
        await vi.advanceTimersByTimeAsync(USAGE_REFRESH_WAIT_MS);
        await expect(waited).resolves.toBeUndefined();
        expect(refreshUsage).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("tells the app when new readings change the order it shows, and only then", () => {
    const readings: Record<string, PlanProviderRow> = {
      claude: reading("claude", 50, 50), "claude-b": reading("claude-b", 90, 20), "claude-c": reading("claude-c", 40, 10),
    };
    let config: AccountBatteryConfig = AUTO;
    const onChange = vi.fn();
    const instance = new AccountBattery({ config: () => config, now: () => NOW, usage: (id) => readings[id], onChange });
    instance.status(ACCOUNTS);
    instance.noteReadings(ACCOUNTS);
    expect(onChange).not.toHaveBeenCalled();
    readings.claude = reading("claude", 95, 95);
    instance.noteReadings(ACCOUNTS);
    expect(onChange).toHaveBeenCalledTimes(1);
    instance.status(ACCOUNTS);
    instance.noteReadings(ACCOUNTS);
    expect(onChange).toHaveBeenCalledTimes(1);
    config = { ...AUTO, auto: false };
    readings.claude = reading("claude", 0, 0);
    instance.noteReadings(ACCOUNTS);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("AccountBattery", () => {
  const battery = (options: Partial<ConstructorParameters<typeof AccountBattery>[0]> = {}) => {
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, now: () => now, ...options });
    return { instance, advance: (ms: number) => { now += ms; } };
  };

  it("rests an account until its reported reset, saves it privately and survives a restart", () => {
    const file = join(scratch(), "account-battery.json");
    const onChange = vi.fn();
    const { instance } = battery({ file, onChange });
    const resting = instance.markExhausted("claude-b", { resetsAt: at(2 * HOUR), kind: "session" });
    expect(resting).toEqual({ until: at(2 * HOUR), kind: "session", since: at(0), why: "usage" });
    expect(onChange).toHaveBeenCalledOnce();
    expect(instance.route(SELECTION, ACCOUNTS).instanceId).toBe("claude");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const restarted = new AccountBattery({ config: () => ON, file, now: () => NOW });
    expect(restarted.route(SELECTION, ACCOUNTS).instanceId).toBe("claude");
    expect(restarted.status(ACCOUNTS).resting).toEqual({ "claude-b": resting });
  });

  it("estimates five hours when nothing says, and asks the provider only while the battery is on", async () => {
    const planReset = vi.fn(async () => at(3 * HOUR));
    const { instance } = battery({ planReset });
    expect(instance.markExhausted("claude-b")).toEqual({ until: at(DEFAULT_REST_MS), estimated: true, since: at(0), why: "usage" });
    await vi.waitFor(() => expect(instance.status(ACCOUNTS).resting["claude-b"]).toEqual({ until: at(3 * HOUR), since: at(0), why: "usage" }));
    expect(planReset).toHaveBeenCalledWith("claude-b", undefined);
    const off = new AccountBattery({ config: () => ({ ...ON, enabled: false }), now: () => NOW, planReset });
    off.markExhausted("claude", { kind: "weekly" });
    expect(planReset).toHaveBeenCalledOnce();
    expect(instance.markExhausted("claude", { resetsAt: at(-HOUR) }).estimated).toBe(true);
  });

  it("ends a rest when the account finishes a turn begun since, when its reset passes, or when it is removed", () => {
    const { instance, advance } = battery();
    instance.markExhausted("claude-b", { resetsAt: at(HOUR) });
    expect(instance.recovered("claude-b", NOW - 1_000)).toBe(false);
    expect(instance.recovered("claude-b")).toBe(false);
    expect(instance.recovered("claude-b", NOW + 1_000)).toBe(true);
    expect(instance.recovered("claude-b", NOW + 1_000)).toBe(false);
    instance.markExhausted("claude-c");
    expect(instance.recovered("claude-c")).toBe(true);
    instance.markExhausted("claude-b", { resetsAt: at(HOUR) });
    const onB = { ...SELECTION, instanceId: "claude-b" };
    expect(instance.route(onB, ACCOUNTS).instanceId).toBe("claude");
    advance(HOUR + 1);
    expect(instance.route(onB, ACCOUNTS).instanceId).toBe("claude-b");
    expect(instance.status(ACCOUNTS).resting).toEqual({});
    instance.markExhausted("claude-c", { resetsAt: at(3 * HOUR) });
    instance.noteSwitch("thread-1", "claude-c", "claude");
    instance.forget("claude-c");
    expect(instance.status(ACCOUNTS).resting).toEqual({});
    expect(instance.takeBack("thread-1", "claude-c")).toBe(false);
  });

  it("shows a login's shared rest on every account signed in to it", () => {
    const twins = [account("claude", { email: "me@example.test" }), account("claude-b"), account("claude-c", { email: "me@example.test" })];
    const { instance } = battery();
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    expect(instance.status(twins)).toEqual({
      enabled: true,
      auto: false,
      sequence: ["claude-b", "claude", "claude-c"],
      order: { claudeAgent: ["claude-b", "claude", "claude-c"], codex: [] },
      resting: { claude: { until: at(HOUR), since: at(0), why: "usage" }, "claude-c": { until: at(HOUR), since: at(0), sharedWith: "claude", why: "usage" } },
      modelResting: {},
      routed: {},
      fromNextMessage: {},
      ranModel: {},
      troubles: {},
    });
  });

  it("offers one run on the next account for a turn that ran out of usage, and only for that turn", () => {
    const { instance } = battery();
    const rerun = vi.fn(async () => undefined);
    instance.trackTurn("thread-1", { generation: "g1", instanceId: "claude-b", requestMessageId: "m1", rerun });
    const ask = (overrides: Partial<Parameters<AccountBattery["nextAccount"]>[0]> = {}) => instance.nextAccount({
      threadId: "thread-1", generation: "g1", stopReason: "usage_limit", ranOn: "claude-b", selection: { ...SELECTION, instanceId: "claude-b" }, accounts: ACCOUNTS, ...overrides,
    });
    expect(ask()).toMatchObject({ from: { instanceId: "claude-b" }, to: { instanceId: "claude" }, rest: { estimated: true } });
    expect(ask({ selection: SELECTION })).toMatchObject({ from: { instanceId: "claude-b" }, to: { instanceId: "claude" } });
    instance.markExhausted("claude-b", { resetsAt: at(HOUR), kind: "session" });
    expect(ask()).toMatchObject({ from: { instanceId: "claude-b" }, to: { instanceId: "claude" }, rest: { until: at(HOUR), kind: "session" } });
    expect(ask({ stopReason: "end_turn" })).toBeNull();
    expect(ask({ generation: "g2" })).toBeNull();
    expect(ask({ selection: { instanceId: "codex", model: "gpt" } })).toBeNull();
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.markExhausted("claude-c", { resetsAt: at(HOUR) });
    expect(ask()).toBeNull();
    expect(instance.recovered("claude", NOW + 1)).toBe(true);
    expect(ask()).toMatchObject({ to: { instanceId: "claude" } });
    expect(instance.keptTurn("thread-1", "g2")).toBeUndefined();
    expect(instance.keptTurn("thread-1", "g1")?.rerun).toBe(rerun);
    expect(instance.takeTurn("thread-1", "g2")).toBeUndefined();
    expect(instance.takeTurn("thread-1", "g1")?.rerun).toBe(rerun);
    expect(instance.takeTurn("thread-1", "g1")).toBeUndefined();
    expect(instance.keptTurn("thread-1", "g1")).toBeUndefined();
    expect(ask()).toBeNull();
    instance.trackTurn("thread-2", { generation: "g3", instanceId: "claude-b" });
    expect(ask({ threadId: "thread-2", generation: "g3" })).toBeNull();
  });

  it("tells when a conversation out of usage on every account it can use can run again", () => {
    const { instance, advance } = battery();
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-1")).toBeUndefined();
    instance.markExhausted("claude", { resetsAt: at(3 * HOUR), kind: "session" });
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-1")).toBeUndefined();
    instance.markExhausted("claude-b", { resetsAt: at(HOUR), kind: "session" });
    instance.markExhausted("claude-c", { resetsAt: at(2 * HOUR), kind: "session" });
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-1")).toBe(at(HOUR));
    expect(instance.readyAt(SELECTION, [account("claude"), account("claude-b", { signedIn: false }), account("claude-c")])).toBe(at(2 * HOUR));
    const unusable = [account("claude"), account("claude-b", { models: ["claude-opus-5"] }), account("claude-c", { driverKind: "codex" })];
    expect(instance.readyAt(SELECTION, unusable)).toBe(at(3 * HOUR));
    expect(instance.readyAt(SELECTION, [account("claude", { eligible: false }), account("claude-b"), account("claude-c")])).toBe(at(3 * HOUR));
    expect(instance.readyAt({ ...SELECTION, instanceId: "gone" }, ACCOUNTS)).toBeUndefined();
    advance(HOUR);
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-1")).toBeUndefined();
  });

  it("counts only the conversation's own account, and the one picked for it, while the battery is off", () => {
    const { instance } = battery({ config: () => ({ ...ON, enabled: false }) });
    instance.markExhausted("claude", { resetsAt: at(3 * HOUR) });
    instance.markExhausted("claude-b", { resetsAt: at(HOUR) });
    instance.markExhausted("claude-c", { resetsAt: at(2 * HOUR) });
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-1")).toBe(at(3 * HOUR));
    instance.choose("thread-1", "claude", "claude-c", "claude");
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-1")).toBe(at(2 * HOUR));
    expect(instance.readyAt(SELECTION, ACCOUNTS, "thread-2")).toBe(at(3 * HOUR));
    expect(instance.readyAt({ ...SELECTION, instanceId: "claude-b" }, ACCOUNTS, "thread-1")).toBe(at(HOUR));
  });

  it("says once that a conversation is back on the account it left first", () => {
    const file = join(scratch(), "account-battery.json");
    const instance = new AccountBattery({ config: () => ON, file, now: () => NOW });
    instance.noteSwitch("thread-1", "claude-b", "claude");
    instance.noteSwitch("thread-1", "claude", "claude-c");
    expect(instance.takeBack("thread-1", "claude")).toBe(false);
    expect(new AccountBattery({ config: () => ON, file, now: () => NOW }).takeBack("thread-1", "claude-b")).toBe(true);
    expect(instance.takeBack("thread-2", "claude-b")).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).away).toEqual({});
  });

  it("keeps a conversation on the account the person picked while the one that ran out rests", () => {
    const file = join(scratch(), "account-battery.json");
    const off = () => ({ ...ON, enabled: false });
    let now = NOW;
    const instance = new AccountBattery({ config: off, file, now: () => now });
    expect(instance.routes("thread-1")).toBe(false);
    instance.markExhausted("claude", { resetsAt: at(HOUR), kind: "session" });
    instance.choose("thread-1", "claude", "claude-c", "claude");
    expect(instance.routes("thread-1")).toBe(true);
    expect(instance.routes("thread-2")).toBe(false);
    expect(instance.routes()).toBe(false);
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toEqual({ ...SELECTION, instanceId: "claude-c" });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-2")).toBe(SELECTION);
    expect(instance.route(SELECTION, ACCOUNTS)).toBe(SELECTION);
    expect(new AccountBattery({ config: off, file, now: () => now }).route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-c");
    const unusable = [
      [account("claude"), account("claude-c", { signedIn: false })],
      [account("claude"), account("claude-c", { enabled: false })],
      [account("claude"), account("claude-c", { eligible: false })],
      [account("claude"), account("claude-c", { models: ["claude-opus-5"] })],
      [account("claude", { eligible: false }), account("claude-c")],
      [account("claude")],
    ];
    for (const accounts of unusable) expect(instance.route(SELECTION, accounts, "thread-1").instanceId).toBe("claude");
    expect(instance.chosen("thread-1", { ...SELECTION, instanceId: "codex" }, [...ACCOUNTS, account("codex", { driverKind: "codex" })])).toBeUndefined();
    instance.markExhausted("claude-c", { resetsAt: at(HOUR) });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    expect(instance.recovered("claude-c", NOW + 1)).toBe(true);
    instance.choose("thread-1", "claude", "claude-b", "claude");
    expect(JSON.parse(readFileSync(file, "utf8")).away["thread-1"]).toMatchObject({ from: "claude", to: "claude-b", ranOut: "claude" });
    expect(instance.takeBack("thread-1", "claude-b")).toBe(false);
    now += HOUR + 1;
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-b");
    expect(instance.takeBack("thread-1", "claude")).toBe(true);
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    expect(instance.routes("thread-1")).toBe(false);
  });

  it("holds a pick over the battery's own choice, and keeps the chat on it after the account that ran out is back", () => {
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, now: () => now });
    const onB = { ...SELECTION, instanceId: "claude-b" };
    instance.markExhausted("claude-b", { resetsAt: at(HOUR) });
    expect(instance.route(onB, ACCOUNTS, "thread-1").instanceId).toBe("claude");
    instance.choose("thread-1", "claude-b", "claude-c", "claude-b");
    expect(instance.route(onB, ACCOUNTS, "thread-1").instanceId).toBe("claude-c");
    now += HOUR + 1;
    expect(instance.route(onB, ACCOUNTS, "thread-1").instanceId).toBe("claude-c");
    expect(instance.takeBack("thread-1", "claude-b")).toBe(true);
    expect(instance.route(onB, ACCOUNTS, "thread-1")).toBe(onB);
  });

  it("lets a new pick of an account that can take the turn win over an earlier move", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.choose("thread-1", "claude", "claude-c", "claude");
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-c");
    const picked = { ...SELECTION, instanceId: "claude-b" };
    expect(instance.route(picked, ACCOUNTS, "thread-1")).toBe(picked);
  });

  it("drops a pick when either account in it is removed, and the whole move when the account it left is", () => {
    const off = () => ({ ...ON, enabled: false });
    const instance = new AccountBattery({ config: off, now: () => NOW });
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.choose("thread-1", "claude", "claude-c", "claude");
    instance.forget("claude-c");
    expect(instance.routes("thread-1")).toBe(false);
    expect(instance.takeBack("thread-1", "claude")).toBe(true);
    instance.choose("thread-2", "claude", "claude-b", "claude");
    instance.forget("claude");
    expect(instance.routes("thread-2")).toBe(false);
    expect(instance.takeBack("thread-2", "claude")).toBe(false);
  });

  it("shows where a chat really ran, from the turn running now or the last one that finished, never from the setting alone", () => {
    const file = join(scratch(), "account-battery.json");
    writeFileSync(file, JSON.stringify({ version: 1, resting: {}, away: {}, placed: { "old-spread": { on: "claude-b", at: at(0), from: "claude" } } }));
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, file, now: () => now });
    const choice = (threadId: string) => (threadId === "unknown" ? undefined : SELECTION);
    expect(instance.status(ACCOUNTS, choice).routed).toEqual({});
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.noteRan("finished", "claude-b", "claude-sonnet-5", SELECTION);
    const running: Array<[string, { on: string; model: string }]> = [["working", { on: "claude-c", model: "claude-sonnet-5" }], ["unknown", { on: "claude-b", model: "x" }]];
    instance.arrive("working", SELECTION, "claude-c", ACCOUNTS);
    const covering = instance.status(ACCOUNTS, choice, running);
    expect(covering.routed).toEqual({
      finished: { from: "claude", on: "claude-b", model: "claude-sonnet-5" },
      working: { from: "claude", on: "claude-c", model: "claude-sonnet-5" },
    });
    expect(covering.fromNextMessage).toEqual({});
    expect(new AccountBattery({ config: () => ON, file, now: () => now }).status(ACCOUNTS, choice).routed).toEqual({
      finished: { from: "claude", on: "claude-b", model: "claude-sonnet-5" },
    });
    now += HOUR + 1;
    const back = instance.status(ACCOUNTS, choice, running);
    expect(back.routed).toEqual({ working: { from: "claude", on: "claude-c", model: "claude-sonnet-5" } });
    expect(back.fromNextMessage).toEqual({ finished: { from: "claude", on: "claude-b", model: "claude-sonnet-5" } });
    instance.noteRan("finished", "claude", "claude-sonnet-5", SELECTION);
    expect(instance.status(ACCOUNTS, choice).routed).toEqual({});
    expect(instance.status(ACCOUNTS, choice).fromNextMessage).toEqual({});
    instance.forget("claude");
    expect(JSON.parse(readFileSync(file, "utf8")).ran).toEqual({});
  });

  it("names the account an idle chat will really use when the one it last ran on is used up too", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.noteRan("stand-in", "claude-b", "claude-sonnet-5", SELECTION);
    instance.noteRan("own", "claude", "claude-sonnet-5", SELECTION);
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.markExhausted("claude-b", { resetsAt: at(HOUR) });
    const next = { from: "claude", on: "claude-c", model: "claude-sonnet-5" };
    expect(instance.status(ACCOUNTS, () => SELECTION).routed).toEqual({ "stand-in": next, own: next });
    const working: Array<[string, { on: string; model: string }]> = [["stand-in", { on: "claude-b", model: "claude-sonnet-5" }]];
    expect(instance.status(ACCOUNTS, () => SELECTION, working).routed["stand-in"]).toEqual({ from: "claude", on: "claude-b", model: "claude-sonnet-5" });
    instance.markExhausted("claude-c", { resetsAt: at(HOUR) });
    expect(instance.status(ACCOUNTS, () => SELECTION).routed).toEqual({});
  });

  it("moves an idle chat's label off a stand-in the next message will not use", () => {
    const row = (used: number, credits?: PlanProviderRow["credits"]): PlanProviderRow => ({
      id: "stand-in", name: "stand-in", driver: "claude", plan: null, ok: true, error: null, extra: [], models: [], ...(credits ? { credits } : {}),
      fiveHour: { available: true, usedPercent: used, remainingPercent: 100 - used, resetsAt: at(HOUR) },
      weekly: { available: true, usedPercent: used, remainingPercent: 100 - used, resetsAt: at(24 * HOUR) },
    });
    for (const standIn of [row(97), row(100, { unlimited: false, balance: "25" })]) {
      const rows = new Map([["claude-b", row(20)], ["claude-c", row(20)]]);
      const instance = new AccountBattery({ config: () => ON, now: () => NOW, usage: (id) => rows.get(id) });
      instance.markExhausted("claude", { resetsAt: at(HOUR) });
      instance.noteRan("chat", "claude-b", "claude-sonnet-5", SELECTION);
      rows.set("claude-b", standIn);
      expect(instance.status(ACCOUNTS, () => SELECTION).routed.chat?.on).toBe(instance.route(SELECTION, ACCOUNTS, "chat").instanceId);
    }
  });

  it("shows the model that really ran on the chat's own account when the engine swapped it in", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.noteRan("swapped", "claude", "claude-opus-4-8", SELECTION);
    instance.noteRan("same", "claude", "claude-sonnet-5[1m]", SELECTION);
    const status = instance.status(ACCOUNTS, () => SELECTION, [["running", { on: "claude", model: "claude-opus-4-8", picked: SELECTION }]]);
    expect(status.ranModel).toEqual({ swapped: "claude-opus-4-8", running: "claude-opus-4-8" });
    expect(status.routed).toEqual({});
  });

  it("shows the person's own pick at once on a quiet chat, and only a swap made after it", () => {
    const file = join(scratch(), "account-battery.json");
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, file, now: () => now });
    let picked = SELECTION;
    const choice = () => picked;
    instance.noteRan("chat", "claude", "claude-sonnet-5", SELECTION);
    instance.noteRan("other", "claude-b", "claude-sonnet-5", SELECTION);
    now += 1_000;
    picked = { ...SELECTION, model: "claude-opus-4-8" };
    instance.pin("chat", "claude");
    expect(instance.status(ACCOUNTS, choice).ranModel).toEqual({});
    picked = { ...SELECTION, instanceId: "claude-b" };
    now += 1_000;
    instance.pin("chat", "claude-b");
    expect(instance.status(ACCOUNTS, choice).fromNextMessage).toEqual({});
    expect(instance.status(ACCOUNTS, choice).routed).toEqual({});
    expect(instance.status(ACCOUNTS, choice, [["chat", { on: "claude", model: "claude-sonnet-5" }]]).fromNextMessage)
      .toEqual({ chat: { from: "claude-b", on: "claude", model: "claude-sonnet-5" } });
    instance.noteRan("chat", "claude", "claude-sonnet-5", picked);
    expect(instance.status(ACCOUNTS, choice).fromNextMessage).toEqual({});
    now += 1_000;
    instance.noteRan("chat", "claude-b", "claude-opus-4-8", picked);
    expect(instance.status(ACCOUNTS, choice).ranModel).toEqual({ chat: "claude-opus-4-8" });
    expect(new AccountBattery({ config: () => ON, file, now: () => now }).status(ACCOUNTS, choice).ranModel).toEqual({ chat: "claude-opus-4-8" });
  });

  it("names no model from before a pick, while that turn still runs and after it ends", () => {
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, now: () => now });
    let picked = SELECTION;
    const older = { picked: SELECTION };
    const running: Array<[string, { on: string; model: string; picked: typeof SELECTION }]> = [["working", { on: "claude", model: "claude-sonnet-5", ...older }]];
    now += 1_000;
    picked = { ...SELECTION, model: "claude-opus-4-8" };
    instance.pin("working", "claude");
    const during = instance.status(ACCOUNTS, () => picked, running);
    expect([during.ranModel, during.routed, during.fromNextMessage]).toEqual([{}, {}, {}]);
    now += 1_000;
    instance.noteRan("working", "claude", "claude-sonnet-5", SELECTION);
    const after = instance.status(ACCOUNTS, () => picked);
    expect([after.ranModel, after.routed, after.fromNextMessage]).toEqual([{}, {}, {}]);
  });

  it("names no old model in the dog's other chats once its model changes", () => {
    const file = join(scratch(), "account-battery.json");
    const instance = new AccountBattery({ config: () => ON, file, now: () => NOW });
    instance.noteRan("elsewhere", "claude", "claude-sonnet-5", SELECTION);
    instance.noteRan("covered", "claude-b", "claude-sonnet-5", SELECTION);
    const changed = () => ({ ...SELECTION, model: "claude-opus-4-8" });
    const status = instance.status(ACCOUNTS, changed);
    expect(status.ranModel).toEqual({});
    expect(status.fromNextMessage).toEqual({ covered: { from: "claude", on: "claude-b", model: "" } });
    expect(new AccountBattery({ config: () => ON, file, now: () => NOW }).status(ACCOUNTS, changed).ranModel).toEqual({});
  });

  it("says nothing of a model saved before the pick was recorded with it", () => {
    const file = join(scratch(), "account-battery.json");
    writeFileSync(file, JSON.stringify({ version: 1, ran: { old: { on: "claude", model: "claude-opus-4-8", at: at(0) } } }));
    expect(new AccountBattery({ config: () => ON, file, now: () => NOW }).status(ACCOUNTS, () => SELECTION).ranModel).toEqual({});
  });

  it("keeps a swapped model on screen when only the effort is changed while the turn runs", () => {
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, now: () => now });
    now += 1_000;
    instance.pin("working", "claude");
    expect(instance.status(ACCOUNTS, () => SELECTION, [["working", { on: "claude", model: "claude-opus-4-8", picked: SELECTION }]]).ranModel).toEqual({ working: "claude-opus-4-8" });
  });

  it("still shows a model the engine swapped in under the pick the turn started with", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.noteRan("swapped", "claude", "claude-opus-4-8", SELECTION);
    expect(instance.status(ACCOUNTS, () => SELECTION).ranModel).toEqual({ swapped: "claude-opus-4-8" });
  });

  it("says From the next message at once when the person picks another account while the dog works", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    const picked = { ...SELECTION, instanceId: "claude-b" };
    const status = instance.status(ACCOUNTS, () => picked, [["working", { on: "claude", model: "claude-sonnet-5" }]]);
    expect(status.routed).toEqual({});
    expect(status.fromNextMessage).toEqual({ working: { from: "claude-b", on: "claude", model: "claude-sonnet-5" } });
  });

  it("says once which account a turn runs on and why, then stays there after the picked account's reset until the person moves it", () => {
    const file = join(scratch(), "account-battery.json");
    let now = NOW;
    const instance = new AccountBattery({ config: () => ON, file, now: () => now });
    instance.markExhausted("claude", { resetsAt: at(HOUR), kind: "session" });
    const ranOn = instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId;
    expect(ranOn).toBe("claude-b");
    expect(instance.arrive("thread-1", SELECTION, ranOn, ACCOUNTS))
      .toMatch(/^Running on claude-b — claude hit its 5-hour limit, resets (?:[A-Z][a-z]{2} \d{1,2} )?at \d{1,2}:\d\d [AP]M\.$/);
    expect(instance.arrive("thread-1", SELECTION, ranOn, ACCOUNTS)).toBeUndefined();
    const restarted = new AccountBattery({ config: () => ON, file, now: () => now });
    expect(restarted.arrive("thread-1", SELECTION, "claude-b", ACCOUNTS)).toBeUndefined();
    expect(restarted.arrive("thread-1", SELECTION, "claude-c", ACCOUNTS)).toMatch(/^Running on claude-c — claude hit its 5-hour limit/);
    now += HOUR + 1;
    expect(restarted.route(SELECTION, ACCOUNTS, "thread-1")).toEqual({ ...SELECTION, instanceId: "claude-c" });
    expect(restarted.arrive("thread-1", SELECTION, "claude-c", ACCOUNTS)).toBeUndefined();
    expect(restarted.status(ACCOUNTS, () => SELECTION, [["thread-1", { on: "claude-c", model: "claude-sonnet-5" }]]).routed)
      .toEqual({ "thread-1": { from: "claude", on: "claude-c", model: "claude-sonnet-5" } });
    restarted.pin("thread-1", "claude");
    expect(restarted.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    expect(restarted.arrive("thread-1", SELECTION, "claude", ACCOUNTS)).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8")).away).toEqual({});
  });

  it("goes back to the picked account between turns only when the one it stayed on cannot keep it, and says why", () => {
    let now = NOW;
    const usage: Record<string, PlanProviderRow> = {};
    const instance = new AccountBattery({ config: () => ON, now: () => now, usage: (id) => usage[id] });
    instance.markExhausted("claude", { resetsAt: at(HOUR), kind: "session" });
    instance.arrive("thread-1", SELECTION, "claude-b", ACCOUNTS);
    now += HOUR + 1;
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-b");
    instance.markExhausted("claude-b", { resetsAt: at(5 * HOUR), kind: "weekly" });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    expect(instance.arrive("thread-1", SELECTION, "claude", ACCOUNTS))
      .toMatch(/^Running on claude — claude-b hit its weekly limit, resets (?:[A-Z][a-z]{2} \d{1,2} )?at \d{1,2}:\d\d [AP]M\.$/);
    instance.arrive("thread-2", SELECTION, "claude-c", [account("claude", { enabled: false }), account("claude-b"), account("claude-c")]);
    expect(instance.route(SELECTION, ACCOUNTS, "thread-2")).toBe(SELECTION);
    expect(instance.arrive("thread-2", SELECTION, "claude", ACCOUNTS)).toBe("Running on claude — it's turned on again.");
    instance.markExhausted("claude", { resetsAt: at(2 * HOUR), kind: "session" });
    instance.arrive("thread-3", SELECTION, "claude-c", ACCOUNTS);
    now += 2 * HOUR + 1;
    usage["claude-c"] = { ok: true, fiveHour: { available: true, usedPercent: 98, remainingPercent: 2, resetsAt: at(9 * HOUR) },
      weekly: { available: true, usedPercent: 10, remainingPercent: 90, resetsAt: at(90 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow;
    expect(instance.route(SELECTION, ACCOUNTS, "thread-3")).toBe(SELECTION);
    expect(instance.arrive("thread-3", SELECTION, "claude", ACCOUNTS)).toBe("Running on claude — claude-c is nearly out of usage.");
  });

  it("runs a chat on the account the person picked while its plan reading is used up, until the engine itself refuses", () => {
    let now = NOW;
    const used: PlanProviderRow = { ok: true, fiveHour: { available: true, usedPercent: 100, remainingPercent: 0, resetsAt: at(HOUR) },
      weekly: { available: true, usedPercent: 20, remainingPercent: 80, resetsAt: at(90 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow;
    const instance = new AccountBattery({ config: () => ON, now: () => now, accounts: () => ACCOUNTS, usage: (id) => (id === "claude" ? used : undefined) });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-b");
    instance.pin("thread-1", "claude");
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    expect(instance.route(SELECTION, ACCOUNTS, "thread-2").instanceId).toBe("claude-b");
    now += 1_000;
    instance.markExhausted("claude", { resetsAt: at(HOUR), kind: "session" });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-b");
  });

  it("takes a pick as leave to go past the plan only when the account was past it at that moment, and only until its reset", () => {
    let now = NOW;
    const usage: Record<string, PlanProviderRow> = {};
    const instance = new AccountBattery({ config: () => ON, now: () => now, accounts: () => ACCOUNTS, usage: (id) => usage[id] });
    instance.pin("thread-1", "claude");
    usage.claude = { ok: true, fiveHour: { available: true, usedPercent: 100, remainingPercent: 0, resetsAt: at(HOUR) },
      weekly: { available: true, usedPercent: 20, remainingPercent: 80, resetsAt: at(90 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow;
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-b");
    instance.pin("thread-1", "claude");
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    now += HOUR + 1;
    usage.claude = { ...usage.claude, fiveHour: { available: true, usedPercent: 100, remainingPercent: 0, resetsAt: at(3 * HOUR) } } as PlanProviderRow;
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1").instanceId).toBe("claude-b");
  });

  it("says once per stretch that a turn runs on credits past the account's plan", () => {
    let now = NOW;
    const credited: PlanProviderRow = { ok: true, fiveHour: { available: true, usedPercent: 100, remainingPercent: 0, resetsAt: "2026-10-07T22:00:00.000Z" },
      weekly: { available: true, usedPercent: 40, remainingPercent: 60, resetsAt: at(90 * HOUR) }, extra: [], models: [], credits: { unlimited: false, balance: "42" } } as unknown as PlanProviderRow;
    const usage: Record<string, PlanProviderRow> = { claude: credited };
    const instance = new AccountBattery({ config: () => ON, now: () => now, usage: (id) => usage[id] });
    expect(instance.route(SELECTION, ACCOUNTS, "thread-1")).toBe(SELECTION);
    expect(instance.arrive("thread-1", SELECTION, "claude", ACCOUNTS)).toMatch(/^Using credits on claude — its 5-hour limit is used up until \d{1,2}:\d\d [AP]M\.$/);
    expect(instance.arrive("thread-1", SELECTION, "claude", ACCOUNTS)).toBeUndefined();
    usage.claude = { ...credited, fiveHour: { ...credited.fiveHour, usedPercent: 30, remainingPercent: 70 } };
    expect(instance.arrive("thread-1", SELECTION, "claude", ACCOUNTS)).toBeUndefined();
    usage.claude = credited;
    expect(instance.arrive("thread-1", SELECTION, "claude", ACCOUNTS)).toMatch(/^Using credits on claude/);
  });

  it("does not repeat a switch the conversation was already told about", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.noteSwitch("thread-1", "claude", "claude-b");
    expect(instance.arrive("thread-1", SELECTION, "claude-b", ACCOUNTS)).toBeUndefined();
    instance.choose("thread-2", "claude", "claude-c", "claude");
    expect(instance.arrive("thread-2", SELECTION, "claude-c", ACCOUNTS)).toBeUndefined();
    expect(instance.arrive("thread-3", SELECTION, "claude", ACCOUNTS)).toBeUndefined();
    instance.noteSwitch("thread-1", "claude-b", "claude-c");
    expect(instance.arrive("thread-1", SELECTION, "claude-c", ACCOUNTS)).toBeUndefined();
    expect(instance.takeBack("thread-1", "claude")).toBe(true);
  });

  it("drops the move without a word when a switch lands back on the account it left", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    expect(instance.arrive("thread-1", SELECTION, "claude-b", ACCOUNTS)).toBeDefined();
    instance.noteSwitch("thread-1", "claude-b", "claude");
    expect(instance.arrive("thread-1", SELECTION, "claude", ACCOUNTS)).toBeUndefined();
    expect(instance.status(ACCOUNTS).routed).toEqual({});
  });

  it("names why the picked account was passed over", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    const signedOut = [account("claude", { signedIn: false }), account("claude-b")];
    const off = [account("claude", { enabled: false }), account("claude-b")];
    expect(instance.arrive("thread-1", SELECTION, "claude-b", signedOut)).toBe("Running on claude-b — claude isn't signed in.");
    expect(instance.arrive("thread-2", SELECTION, "claude-b", off)).toBe("Running on claude-b — claude is turned off.");
    expect(instance.arrive("thread-3", SELECTION, "claude-b", ACCOUNTS)).toBe("Running on claude-b instead of claude.");
    expect(instance.status(ACCOUNTS).routed).toEqual({});
  });

  it("says an account is signed out once, not in every conversation, and again after it was signed in", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    const signedOut = [account("claude", { signedIn: false }), account("claude-b")];
    expect(instance.arrive("thread-1", SELECTION, "claude-b", signedOut)).toBe("Running on claude-b — claude isn't signed in.");
    expect(instance.arrive("thread-2", SELECTION, "claude-b", signedOut)).toBeUndefined();
    instance.arrive("thread-3", { ...SELECTION, instanceId: "claude-c" }, "claude-c", ACCOUNTS);
    expect(instance.arrive("thread-4", SELECTION, "claude-b", signedOut)).toBe("Running on claude-b — claude isn't signed in.");
  });

  it("starts a new dog on its maker's account only while that account is signed in", () => {
    expect(passesOnAccount(account("claude-b"), account("claude"), "claude")).toBe(true);
    expect(passesOnAccount(account("claude-b", { signedIn: false }), account("claude"), "claude")).toBe(false);
    expect(passesOnAccount(account("claude-b", { eligible: false }), account("claude"), "claude")).toBe(false);
    expect(passesOnAccount(account("claude-b", { driverKind: "codex" }), account("claude"), "claude")).toBe(false);
    expect(passesOnAccount(account("claude"), account("claude"), "claude")).toBe(false);
  });

  it("keeps the one signed-out notice for a turn that shows it", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    const accounts = [account("claude", { signedIn: false }), account("claude-b")];
    instance.arrive("thread-1", SELECTION, "claude-b", accounts, false);
    expect(instance.arrive("thread-2", SELECTION, "claude-b", accounts)).toMatch(/signed in/);
    expect(instance.arrive("thread-3", SELECTION, "claude-b", accounts)).toBeUndefined();
  });

  it("does not take an effort change on a signed-out account as picking it again", () => {
    const changed = { instanceId: SELECTION.instanceId, model: SELECTION.model, effort: "low" as const };
    expect(adjustsSignedOut(SELECTION, changed, {}, false)).toBe(true);
    expect(adjustsSignedOut(SELECTION, changed, { accountByHand: true }, false)).toBe(false);
    expect(adjustsSignedOut(SELECTION, changed, {}, true)).toBe(false);
    expect(adjustsSignedOut(SELECTION, changed, {}, undefined)).toBe(false);
    expect(adjustsSignedOut(SELECTION, { ...SELECTION, instanceId: "claude-b" }, {}, false)).toBe(false);
  });

  it("forgets where a conversation runs when that account is removed, still owing the move back", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.arrive("thread-1", SELECTION, "claude-b", ACCOUNTS);
    instance.forget("claude-b");
    expect(instance.status(ACCOUNTS).routed).toEqual({});
    expect(instance.arrive("thread-1", SELECTION, "claude-c", ACCOUNTS)).toMatch(/^Running on claude-c/);
    expect(instance.takeBack("thread-1", "claude")).toBe(true);
  });

  it("stops showing a move once a new pick takes the turn itself", () => {
    const instance = new AccountBattery({ config: () => ON, now: () => NOW });
    instance.markExhausted("claude", { resetsAt: at(HOUR) });
    instance.arrive("thread-1", SELECTION, "claude-b", ACCOUNTS);
    const picked = { ...SELECTION, instanceId: "claude-c" };
    expect(instance.arrive("thread-1", picked, "claude-c", ACCOUNTS)).toBeUndefined();
    expect(instance.status(ACCOUNTS).routed).toEqual({});
    expect(instance.takeBack("thread-1", "claude")).toBe(true);
  });

  it("starts empty from a missing or damaged file", () => {
    const dir = scratch();
    expect(new AccountBattery({ config: () => ON, file: join(dir, "missing.json") }).status(ACCOUNTS).resting).toEqual({});
    expect(existsSync(join(dir, "missing.json"))).toBe(false);
  });
});

describe("words and times", () => {
  it("says where the conversation went and until when the other account rests", () => {
    const notice = (resting: Rest | undefined) => switchNotice({ to: "Work", from: "Personal", rest: resting, now: NOW, timeZone: "America/Los_Angeles" });
    expect(notice(rest(Date.parse("2026-10-07T22:00:00Z") - NOW, { kind: "session" })))
      .toBe("Switched to Work — Personal hit its 5-hour limit, resets at 3:00 PM.");
    const weekly = { until: "2026-10-10T00:00:00.000Z", since: at(0) };
    expect(notice({ ...weekly, kind: "weekly" })).toBe("Switched to Work — Personal hit its weekly limit, resets Oct 9 at 5:00 PM.");
    expect(notice({ ...weekly, kind: "opus", estimated: true })).toBe("Switched to Work — Personal hit its Opus limit.");
    expect(notice(weekly)).toBe("Switched to Work — Personal is out of usage until Oct 9, 5:00 PM.");
    expect(notice({ ...weekly, kind: "constructor" })).toBe("Switched to Work — Personal is out of usage until Oct 9, 5:00 PM.");
    expect(notice({ ...weekly, estimated: true })).toBe("Switched to Work — Personal is out of usage for now.");
    expect(notice(undefined)).toBe("Switched to Work — Personal is out of usage for now.");
    const running = (resting: Rest | undefined, why?: "signedOut" | "off") =>
      routedNotice({ to: "Work", from: "Personal", rest: resting, why, now: NOW, timeZone: "America/Los_Angeles" });
    expect(running({ until: "2026-10-07T22:30:00.000Z", since: at(0), kind: "session" })).toBe("Running on Work — Personal hit its 5-hour limit, resets at 3:30 PM.");
    expect(running({ until: "2026-10-07T22:30:00.000Z", since: at(0) })).toBe("Running on Work — Personal is out of usage until 3:30 PM.");
    expect(running({ ...weekly, kind: "weekly" })).toBe("Running on Work — Personal hit its weekly limit, resets Oct 9 at 5:00 PM.");
    expect(running({ until: "2026-10-07T22:30:00.000Z", since: at(0), estimated: true })).toBe("Running on Work — Personal is out of usage for now.");
    expect(running({ until: at(-1), since: at(0) }, "signedOut")).toBe("Running on Work — Personal isn't signed in.");
    expect(running(undefined, "off")).toBe("Running on Work — Personal is turned off.");
    expect(running({ until: "2026-10-07T22:30:00.000Z", since: at(0) }, "off")).toBe("Running on Work — Personal is turned off.");
    expect(running({ until: "2026-10-07T22:30:00.000Z", since: at(0), kind: "setup" }, "signedOut")).toBe("Running on Work — Personal isn't signed in.");
    expect(running(undefined)).toBe("Running on Work instead of Personal.");
    const home = (left?: Parameters<typeof homeNotice>[0]["left"]) => homeNotice({ name: "Personal", left, now: NOW, timeZone: "America/Los_Angeles" });
    expect(home({ why: "limit", stay: "Work", state: "resting", rest: { until: "2026-10-07T22:00:00.000Z", since: at(0), kind: "session" } }))
      .toBe("Running on Personal — Work hit its 5-hour limit, resets at 3:00 PM.");
    expect(home({ why: "limit", stay: "Work", state: "low" })).toBe("Running on Personal — Work is nearly out of usage.");
    expect(home({ why: "limit", stay: "Work", state: "credits" })).toBe("Running on Personal — Work's plan is used up.");
    expect(home({ why: "limit", stay: "Work", state: "off" })).toBe("Running on Personal — Work is turned off.");
    expect(home({ why: "off" })).toBe("Running on Personal — it's turned on again.");
    expect(home({ why: "signedOut" })).toBe("Running on Personal — it's signed in again.");
    expect(home(undefined)).toBe("Running on Personal, this dog's own account.");
    expect(creditsNotice({ name: "ChatGPT", kind: "session", until: "2026-10-07T23:09:00.000Z", now: NOW, timeZone: "America/Los_Angeles" }))
      .toBe("Using credits on ChatGPT — its 5-hour limit is used up until 4:09 PM.");
    expect(creditsNotice({ name: "ChatGPT", kind: "weekly", until: "2026-10-10T00:00:00.000Z", now: NOW, timeZone: "America/Los_Angeles" }))
      .toBe("Using credits on ChatGPT — its weekly limit is used up until Oct 9, 5:00 PM.");
    const window = (usedPercent: number, resetsAt: string) => ({ available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt });
    const row = (fiveHour: number, credits?: PlanProviderRow["credits"]) => ({ ok: true, fiveHour: window(fiveHour, at(HOUR)), weekly: window(10, at(90 * HOUR)),
      extra: [], models: [], ...(credits ? { credits } : {}) }) as unknown as PlanProviderRow;
    expect(pastPlan(row(100, { unlimited: false, balance: "5" }), NOW)).toEqual({ until: at(HOUR), kind: "session" });
    expect(pastPlan(row(100, { unlimited: false, balance: "0" }), NOW)).toBeUndefined();
    expect(pastPlan(row(100), NOW)).toBeUndefined();
    expect(pastPlan(row(60, { unlimited: true, balance: null }), NOW)).toBeUndefined();
    expect(resetLabel("2026-10-07T22:00:00.000Z", NOW, "UTC")).toBe("10:00 PM");
  });

  it("reads the reset of the limit that was hit from a usage reading", () => {
    const window = (usedPercent: number, resetsAt: string | null) => ({ available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt });
    const row: PlanProviderRow = {
      id: "claude", name: "Claude", driver: "claude", plan: "Max", ok: true, error: null,
      fiveHour: window(100, at(2 * HOUR)), weekly: window(40, at(72 * HOUR)), extra: [],
      models: [{ name: "Opus", windows: [{ label: "Weekly", usedPercent: 100, remainingPercent: 0, resetsAt: at(48 * HOUR) }] }],
    };
    expect(planResetAt(row, "session", NOW)).toBe(at(2 * HOUR));
    expect(planResetAt(row, "weekly", NOW)).toBe(at(72 * HOUR));
    expect(planResetAt(row, "opus", NOW)).toBe(at(48 * HOUR));
    expect(planResetAt(row, undefined, NOW)).toBe(at(48 * HOUR));
    expect(planResetAt({ ...row, ok: false }, "session", NOW)).toBeUndefined();
    expect(planResetAt({ ...row, fiveHour: window(20, at(HOUR)), models: [] }, undefined, NOW)).toBeUndefined();
  });
});

describe("the row a switch notice replaces", () => {
  const row = (id: string, role: string, kind: string, tool?: { name: string; ok: boolean }) => ({ id, role, kind, ...(tool ? { tool } : {}) });
  const limit = (id: string) => row(id, "bot", "activity", { name: "error: You've hit your session limit · resets 4am (UTC)", ok: false });

  it("is the failed row the request's attempt left, not an older one", () => {
    const path = [row("q0", "user", "text"), limit("old"), row("q1", "user", "text"), row("t", "bot", "activity", { name: "Bash", ok: true }), limit("new")];
    expect(limitRowToReplace(path, "q1")?.id).toBe("new");
  });

  it("is nothing when the request is gone or left no failed row", () => {
    const path = [row("q0", "user", "text"), limit("old"), row("q1", "user", "text"), row("r", "bot", "activity", { name: "recovery: Back on Claude account 1.", ok: true })];
    expect(limitRowToReplace(path, "q1")).toBeNull();
    expect(limitRowToReplace(path, "missing")).toBeNull();
    expect(limitRowToReplace(path, undefined)).toBeNull();
  });
});


describe("automatic continuation defaults and cross-provider order", () => {
  const codex = account("codex", { driverKind: "codex", models: ["gpt-5.5"], defaultModel: "gpt-5.5", email: "same@example.test" });
  const accounts = [account("claude", { email: "same@example.test" }), codex];
  it("defaults on for two eligible accounts, including different providers, while explicit off wins", () => {
    expect(batteryEnabled(undefined, accounts)).toBe(true);
    expect(batteryEnabled(undefined, accounts.slice(0, 1))).toBe(false);
    expect(batteryEnabled(undefined, [accounts[0]!, { ...codex, eligible: false }])).toBe(false);
    expect(batteryEnabled({ ...ON, enabled: false }, accounts)).toBe(false);
    const battery = new AccountBattery({ config: () => undefined, accounts: () => accounts, now: () => NOW });
    expect(battery.enabled).toBe(true);
    expect(battery.status(accounts).enabled).toBe(true);
    battery.markExhausted("claude", { resetsAt: at(HOUR) });
    expect(battery.route(SELECTION, accounts)).toBe(SELECTION);
    expect(battery.status(accounts).resting.codex).toBeUndefined();
  });

  it("validates and preserves a saved sequence across providers", () => {
    const config = { ...ON, sequence: ["codex", "claude"] };
    expect(batterySequence({ config, accounts, resting: {}, now: NOW })).toEqual(["codex", "claude"]);
    expect(checkBatteryConfig({ sequence: ["codex", "codex", "claude"] }, accounts, ON))
      .toMatchObject({ ok: true, config: { sequence: ["codex", "claude"] } });
    expect(checkBatteryConfig({ sequence: ["missing"] }, accounts, ON).ok).toBe(false);
    expect(withoutAccount(config, "codex")?.sequence).toEqual(["claude"]);
  });
});


describe("keeping going across engines", () => {
  const codex = (instanceId: string, extra: Partial<BatteryAccount> = {}) =>
    account(instanceId, { driverKind: "codex", models: ["gpt-5.5", "gpt-5.5-mini"], defaultModel: "gpt-5.5", ...extra });
  const accounts = [account("claude"), account("claude-b"), codex("chatgpt")];
  const config: AccountBatteryConfig = { enabled: true, order: { claudeAgent: ["claude", "claude-b"], codex: ["chatgpt"] } };
  const dog = { instanceId: "claude", model: "claude-opus-5", effort: "high" as const };

  it("names the two engines the way a person would", () => {
    expect(engineName("claudeAgent")).toBe("Claude");
    expect(engineName("codex")).toBe("Codex");
    expect(engineName("grokAgent")).toBe("grokAgent");
  });

  it("says in one short line that Claude is recharging and the work continues on Codex, only when the engine really changes", () => {
    expect(crossEngineNotice(accounts[0], accounts[2], "Continuing")).toBe("Claude is recharging. Continuing on Codex.");
    expect(crossEngineNotice(accounts[2], accounts[0], "Running")).toBe("Codex is recharging. Running on Claude.");
    expect(crossEngineNotice(accounts[0], accounts[1], "Continuing")).toBeUndefined();
    expect(crossEngineNotice(undefined, accounts[1], "Continuing")).toBeUndefined();
  });

  it("waits on Claude when every Claude account is recharging, with Codex free", () => {
    const resting = { claude: rest(HOUR), "claude-b": rest(HOUR) };
    expect(routeSelection({ config, selection: dog, accounts, resting, now: NOW })).toBe(dog);
  });

  it("uses the model the dog chose for another engine whenever its chat moves there, by hand or because its account is switched off", () => {
    const choice = [{ instanceId: "chatgpt", model: "gpt-5.5-mini" }];
    const second = [...accounts, codex("chatgpt-b")];
    expect(chosenModelOn(second[3]!, second, choice)).toBe("gpt-5.5-mini");
    expect(chosenModelOn(second[1]!, second, choice)).toBeUndefined();
    expect(selectionOnAccount(dog, accounts[1]!, accounts, choice)).toEqual({ ...dog, instanceId: "claude-b" });
    expect(selectionOnAccount(dog, accounts[2]!, accounts, choice)).toEqual({ instanceId: "chatgpt", model: "gpt-5.5-mini" });
    expect(selectionOnAccount(dog, accounts[2]!, accounts, [{ instanceId: "chatgpt", model: "gpt-unknown" }])).toEqual({ instanceId: "chatgpt", model: "gpt-5.5" });
  });

  it("stays put when the switch is off, and when every account in the order is out", () => {
    const resting = { claude: rest(HOUR), "claude-b": rest(HOUR) };
    expect(routeSelection({ config: { ...config, enabled: false }, selection: dog, accounts, resting, now: NOW })).toBe(dog);
    expect(routeSelection({ config, selection: dog, accounts, resting: { ...resting, chatgpt: rest(HOUR) }, now: NOW })).toBe(dog);
  });

  it("asks whether the chat's dog is pinned before carrying it to another engine when its account is switched off", () => {
    const off = accounts.map((candidate) => candidate.driverKind === "claudeAgent" ? { ...candidate, enabled: false } : candidate);
    const pinned = vi.fn((threadId: string) => threadId === "pinned");
    const battery = new AccountBattery({ config: () => config, accounts: () => off, now: () => NOW, pinned });
    expect(battery.route(dog, off, "pinned")).toBe(dog);
    expect(battery.route(dog, off, "free")).toEqual({ instanceId: "chatgpt", model: "gpt-5.5" });
    expect(pinned).toHaveBeenCalledWith("pinned");
  });

  it("says an account switched off is turned off, never recharging, even with a limit hold still live, when the chat runs on the other engine", () => {
    const battery = new AccountBattery({ config: () => config, accounts: () => accounts, now: () => NOW });
    battery.markExhausted("claude", { resetsAt: at(HOUR) });
    const off = accounts.map((candidate) => candidate.driverKind === "claudeAgent" ? { ...candidate, enabled: false } : candidate);
    expect(battery.route(dog, off, "thread-off")).toEqual({ instanceId: "chatgpt", model: "gpt-5.5" });
    const notice = battery.arrive("thread-off", dog, "chatgpt", off);
    expect(notice).toContain("is turned off");
    expect(notice).not.toContain("recharging");
    expect(recharges(off[0], battery.restOf(off[0]!, off, dog.model))).toBe(false);
    expect(recharges(accounts[0], battery.restOf(accounts[0]!, accounts, dog.model))).toBe(true);
    expect(recharges(accounts[0], { until: at(HOUR), since: at(0), kind: "setup" })).toBe(false);
  });

  it("routes with the dog it is given rather than whichever dog the thread last ran, so every route of one turn lands the same", () => {
    const off = accounts.map((candidate) => candidate.driverKind === "claudeAgent" ? { ...candidate, enabled: false } : candidate);
    const own = { preferred: [{ instanceId: "chatgpt", model: "gpt-5.5-mini" }] };
    const battery = new AccountBattery({ config: () => config, accounts: () => off, now: () => NOW, preferred: () => undefined, pinned: () => true });
    expect(battery.route(dog, off, "room")).toBe(dog);
    expect(battery.route(dog, off, "room", own)).toEqual({ instanceId: "chatgpt", model: "gpt-5.5-mini" });
    expect(battery.route(dog, off, "room", { ...own, pinned: true })).toBe(dog);
  });

  it("asks the battery for the dog's chosen model when the person moves it to another engine by hand", () => {
    const choice = [{ instanceId: "chatgpt", model: "gpt-5.5-mini" }];
    const preferred = vi.fn((threadId: string | undefined) => threadId === "thread-1" ? choice : undefined);
    const battery = new AccountBattery({ config: () => config, accounts: () => accounts, now: () => NOW, preferred });
    battery.markExhausted("claude", { resetsAt: at(HOUR) });
    battery.markExhausted("claude-b", { resetsAt: at(HOUR) });
    expect(battery.route(dog, accounts, "thread-1")).toBe(dog);
    const turn = { generation: "g", instanceId: "claude", rerun: async () => undefined };
    battery.trackTurn("thread-1", turn);
    expect(battery.nextAccount({ threadId: "thread-1", generation: "g", stopReason: "usage_limit", ranOn: "claude", selection: dog, accounts })).toBeNull();
    battery.choose("thread-1", "claude", "chatgpt", "claude");
    battery.choose("thread-2", "claude", "chatgpt", "claude");
    expect(battery.route(dog, accounts, "thread-1")).toEqual({ instanceId: "chatgpt", model: "gpt-5.5-mini" });
    expect(battery.route(dog, accounts, "thread-2")).toEqual({ instanceId: "chatgpt", model: "gpt-5.5" });
    expect(battery.arrive("thread-1", dog, "chatgpt", accounts)).toBeUndefined();
  });
});

describe("repeated account failures", () => {
  it("names the kind of trouble from the failure", () => {
    expect(troubleKind({ quota: { kind: "weekly" }, message: "x" })).toBe("usage_limit");
    expect(troubleKind({ setup: true, message: "anything" })).toBe("sign_in");
    expect(troubleKind({ message: "jacob needs signing in again. No prompt was sent." })).toBe("sign_in");
    expect(troubleKind({ message: "API Error: 429 rate_limit_error" })).toBe("rate_limit");
    expect(troubleKind({ message: "API Error: 529 Overloaded" })).toBe("overloaded");
    expect(troubleKind({ message: "The working folder did not answer in time" })).toBeUndefined();
  });

  it("keeps one entry per account and kind with a count and the chats it hit, until the account works again", () => {
    let now = Date.parse("2026-11-29T22:00:00Z");
    const troubles = new AccountTroubles(() => now);
    troubles.note("jacob", "sign_in", "chat-a", "jacob needs signing in again.");
    now += 60_000;
    troubles.note("jacob", "sign_in", "chat-b");
    troubles.note("jacob", "sign_in", "chat-a");
    troubles.note("jacob", "rate_limit", "chat-a");
    troubles.note("daniel", "usage_limit", "chat-c");
    const shown = troubles.shown();
    expect(shown.jacob).toEqual([
      { kind: "sign_in", count: 3, chats: 2, since: "2026-11-29T22:00:00.000Z", last: "2026-11-29T22:01:00.000Z", detail: "jacob needs signing in again." },
      { kind: "rate_limit", count: 1, chats: 1, since: "2026-11-29T22:01:00.000Z", last: "2026-11-29T22:01:00.000Z" },
    ]);
    expect(shown.daniel).toHaveLength(1);
    expect(troubles.clear("jacob")).toBe(true);
    expect(troubles.shown().jacob).toBeUndefined();
    expect(troubles.clear("jacob")).toBe(false);
  });

  it("shows the entries in the battery status and clears them when a turn on that account works", () => {
    const battery = new AccountBattery({ config: () => undefined });
    battery.noteTrouble("jacob", "sign_in", "chat-a");
    battery.noteTrouble("jacob", "sign_in", "chat-b");
    expect(battery.status([]).troubles?.jacob?.[0]).toMatchObject({ kind: "sign_in", count: 2, chats: 2 });
    battery.recovered("jacob");
    expect(battery.status([]).troubles).toEqual({});
  });

  it("folds the chat's earlier line for the same account and kind into the new one with a count", () => {
    const row = (id: string, at: number, tool: object, extra: object = {}) => ({ id, role: "bot", kind: "activity", at, tool, ...extra });
    const limit = row("l1", 100, { name: "error: jacob hit its weekly limit", ok: false, quota: { instanceId: "jacob" } });
    const path = [{ id: "u1", role: "user", kind: "text", at: 90 }, limit, { id: "u2", role: "user", kind: "text", at: 110 }];
    const first = earlierTrouble(path, "jacob", "usage_limit");
    expect(first?.row.id).toBe("l1");
    expect(first?.repeats).toEqual({ count: 2, since: 100, kind: "usage_limit", instanceId: "jacob" });
    const repeated = row("l2", 120, { name: "error: jacob hit its weekly limit", ok: false, repeats: first!.repeats });
    expect(earlierTrouble([...path, repeated], "jacob", "usage_limit")?.repeats).toEqual({ count: 3, since: 100, kind: "usage_limit", instanceId: "jacob" });
    expect(earlierTrouble(path, "daniel", "usage_limit")).toBeUndefined();
    expect(earlierTrouble(path, "jacob", "sign_in")).toBeUndefined();
    const worked = { id: "ok", role: "bot", kind: "text", at: 105, turnSucceeded: true };
    expect(earlierTrouble([path[0]!, limit, worked, path[2]!], "jacob", "usage_limit")).toBeUndefined();
    expect(foldedTroubleTool(limit.tool)).toEqual({ name: "jacob hit its weekly limit", ok: true, statusLine: "folded" });
  });
});

describe("why an account rests", () => {
  it("says a used-up plan, a failed sign-in and a signed-out account apart in the status", () => {
    const battery = new AccountBattery({ config: () => ON, now: () => NOW });
    battery.markExhausted("claude", { resetsAt: at(2 * HOUR), kind: "session" });
    battery.needsSetup("claude-b", { cause: "token-revoked" });
    const { resting } = battery.status([account("claude"), account("claude-b"), account("claude-c", { signedIn: false })]);
    expect(resting.claude).toMatchObject({ kind: "session", why: "usage" });
    expect(resting["claude-b"]).toMatchObject({ kind: "setup", why: "signInFailed", until: at(30 * 60_000) });
    expect(resting["claude-c"]).toMatchObject({ kind: "setup", why: "signedOut" });
    expect(Date.parse(resting["claude-c"].until) - NOW).toBeGreaterThan(29 * 24 * HOUR);
  });

  it("keeps the cause across a restart, loads rests stored before it, and leaves signed out to the live reading", () => {
    const file = join(scratch(), "battery.json");
    writeFileSync(file, JSON.stringify({ version: 1, resting: {
      claude: { until: at(HOUR), kind: "setup", since: at(0) },
      "claude-b": { until: at(HOUR), kind: "weekly", since: at(0) },
      "claude-c": { until: at(HOUR), kind: "setup", since: at(0), why: "somethingNewer" },
      grok: { until: at(30 * 24 * HOUR), kind: "setup", since: at(0), why: "signedOut" },
    } }));
    const before = new AccountBattery({ config: () => ON, now: () => NOW, file });
    const { resting } = before.status([...ACCOUNTS, account("grok")]);
    expect(resting.claude.why).toBe("signInFailed");
    expect(resting["claude-b"].why).toBe("usage");
    expect(resting["claude-c"].why).toBe("signInFailed");
    expect(resting).not.toHaveProperty("grok");
    expect(before.status([account("grok", { signedIn: false })]).resting.grok.why).toBe("signedOut");
  });

  it("reports waitingOnLimit when every same-engine account is already resting or at 100% usage, and clears it once room returns", () => {
    let now = NOW;
    const rows: Record<string, PlanProviderRow> = {
      claude: { ok: true, fiveHour: { available: true, usedPercent: 100, resetsAt: at(2 * HOUR) }, weekly: { available: true, usedPercent: 100, resetsAt: at(72 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow,
      "claude-b": { ok: true, fiveHour: { available: true, usedPercent: 100, resetsAt: at(2 * HOUR) }, weekly: { available: true, usedPercent: 100, resetsAt: at(72 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow,
      "claude-c": { ok: true, fiveHour: { available: true, usedPercent: 100, resetsAt: at(2 * HOUR) }, weekly: { available: true, usedPercent: 100, resetsAt: at(72 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow,
    };
    let readAt = NOW;
    const battery = new AccountBattery({ config: () => ON, now: () => now, usage: (id) => rows[id], usageAt: () => readAt });
    const wait = battery.waitingOnLimit(SELECTION, ACCOUNTS, "routine-thread", undefined, "UTC");
    expect(wait).toMatchObject({ account: { instanceId: "claude" }, until: at(72 * HOUR) });
    expect(wait?.notice).toContain("claude hit its weekly limit");

    rows["claude-b"] = { ok: true, fiveHour: { available: true, usedPercent: 20, resetsAt: at(2 * HOUR) }, weekly: { available: true, usedPercent: 10, resetsAt: at(72 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow;
    expect(battery.waitingOnLimit(SELECTION, ACCOUNTS, "routine-thread", undefined, "UTC")).toBeUndefined();

    rows["claude-b"] = rows.claude!;
    battery.markExhausted("claude", { resetsAt: at(72 * HOUR), kind: "weekly" });
    now += 60_000;
    readAt = now;
    rows.claude = { ok: true, fiveHour: { available: true, usedPercent: 0, resetsAt: at(2 * HOUR) }, weekly: { available: true, usedPercent: 0, resetsAt: at(72 * HOUR) }, extra: [], models: [] } as unknown as PlanProviderRow;
    expect(battery.waitingOnLimit(SELECTION, ACCOUNTS, "routine-thread", undefined, "UTC")).toBeUndefined();
  });
});
