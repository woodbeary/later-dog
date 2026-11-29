import { describe, expect, it } from "vitest";
import type { PlanProviderRow } from "../plan-usage.ts";
import { AccountBattery, type AccountBatteryConfig, type BatteryAccount } from "./account-battery.ts";
import { spreadPick } from "./account-spread.ts";

const NOW = Date.parse("2026-11-28T23:00:00Z");
const HOUR = 3600_000;
const MODEL = "claude-opus-5-5";
const at = (offset: number) => new Date(NOW + offset).toISOString();
const claude = (instanceId: string, signedIn: boolean | null = true): BatteryAccount => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, eligible: true,
  ...(signedIn === null ? {} : { signedIn }), models: [MODEL], defaultModel: MODEL,
});
const window = (usedPercent: number) => ({ available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: at(48 * HOUR) });
const reading = (id: string, weekly: number): PlanProviderRow => ({
  id, name: id, driver: "claude", plan: "Max", ok: true, error: null, fiveHour: window(5), weekly: window(weekly), extra: [], models: [],
});
const on = (instanceId: string) => ({ instanceId, model: MODEL });

function battery(accounts: BatteryAccount[], used: Record<string, number>, auto = true) {
  const config: AccountBatteryConfig = { enabled: true, auto, order: { claudeAgent: accounts.map((account) => account.instanceId) } };
  let now = NOW;
  const kept = new AccountBattery({ config: () => config, accounts: () => accounts, now: () => now, usage: (id) => used[id] === undefined ? undefined : reading(id, used[id]!) });
  return { kept, later: (ms: number) => { now += ms; } };
}

const chats = Array.from({ length: 200 }, (_, index) => `chat-${index}`);

describe("spreading new chats across healthy accounts", () => {
  it("places chats on each account in proportion to the room it has left instead of draining one", () => {
    const accounts = [claude("jacob"), claude("daniel"), claude("anthony")];
    const { kept } = battery(accounts, { jacob: 70, daniel: 10, anthony: 10 });
    const counts = new Map<string, number>();
    for (const chat of chats) {
      const run = kept.route(on("jacob"), accounts, chat).instanceId;
      counts.set(run, (counts.get(run) ?? 0) + 1);
    }
    expect(counts.get("jacob")).toBeGreaterThan(10);
    expect(counts.get("jacob")).toBeLessThan(60);
    expect(counts.get("daniel")).toBeGreaterThan(55);
    expect(counts.get("anthony")).toBeGreaterThan(55);
  });

  it("keeps every chat on its own account when the room is within the gap", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    const { kept } = battery(accounts, { jacob: 40, daniel: 30 });
    expect(chats.filter((chat) => kept.route(on("jacob"), accounts, chat).instanceId !== "jacob")).toHaveLength(0);
  });

  it("starts a chat whose own account is nearly empty on a roomier one, and says why once", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    const { kept } = battery(accounts, { jacob: 97, daniel: 20 });
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("daniel");
    expect(kept.arrive("dog", on("jacob"), "daniel", accounts)).toBe("Running on daniel — it has more usage left than jacob, so work is spread across your accounts.");
    expect(kept.arrive("dog", on("jacob"), "daniel", accounts)).toBeUndefined();
  });

  it("never moves a chat that ran in the last half hour, so its warm session and cache stay", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    const { kept, later } = battery(accounts, { jacob: 97, daniel: 20 });
    kept.trackTurn("dog", { generation: "g1", instanceId: "jacob" });
    later(10 * 60_000);
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("jacob");
    later(25 * 60_000);
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("daniel");
  });

  it("stays on the account a chat was spread to until its own account is clearly roomier", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    const used = { jacob: 97, daniel: 20 };
    const { kept } = battery(accounts, used);
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("daniel");
    kept.arrive("dog", on("jacob"), "daniel", accounts);
    used.jacob = 60;
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("daniel");
  });

  it("does not spread when automatic order is off, when the dog is pinned, or onto accounts that are not known signed in or have no reading", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    expect(battery(accounts, { jacob: 97, daniel: 20 }, false).kept.route(on("jacob"), accounts, "dog").instanceId).toBe("jacob");
    expect(battery(accounts, { jacob: 97, daniel: 20 }).kept.route(on("jacob"), accounts, "dog", { pinned: true }).instanceId).toBe("jacob");
    const unknown = [claude("jacob"), claude("daniel", null)];
    expect(battery(unknown, { jacob: 97, daniel: 20 }).kept.route(on("jacob"), unknown, "dog").instanceId).toBe("jacob");
    expect(battery(accounts, { jacob: 97 }).kept.route(on("jacob"), accounts, "dog").instanceId).toBe("jacob");
  });

  it("picks the same account for a chat every time for the same rooms", () => {
    const rooms = [{ id: "jacob", left: 50 }, { id: "daniel", left: 70 }];
    expect(new Set(Array.from({ length: 5 }, () => spreadPick("chat-1", rooms))).size).toBe(1);
  });
});

describe("a chat moved off a signed-out account", () => {
  it("stays on the cover while its own account's sign-in is unknown, and goes home once it is confirmed", () => {
    const signedOut = [claude("jacob", false), claude("daniel")];
    const { kept } = battery(signedOut, {}, false);
    expect(kept.route(on("jacob"), signedOut, "dog").instanceId).toBe("daniel");
    kept.arrive("dog", on("jacob"), "daniel", signedOut);
    const unknown = [claude("jacob", null), claude("daniel")];
    expect(kept.route(on("jacob"), unknown, "dog").instanceId).toBe("daniel");
    const back = [claude("jacob", true), claude("daniel")];
    expect(kept.route(on("jacob"), back, "dog").instanceId).toBe("jacob");
    expect(kept.arrive("dog", on("jacob"), "jacob", back)).toBe("Running on jacob — it's signed in again.");
  });

  it("drops a sign-in rest the moment the account signs in again instead of benching it for half an hour", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    const { kept } = battery(accounts, {}, false);
    kept.needsSetup("jacob");
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("daniel");
    expect(kept.signedInAgain("jacob")).toBe(true);
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("jacob");
    expect(kept.signedInAgain("jacob")).toBe(false);
  });

  it("keeps a usage-limit rest when the account signs in again", () => {
    const accounts = [claude("jacob"), claude("daniel")];
    const { kept } = battery(accounts, {}, false);
    kept.markExhausted("jacob", { resetsAt: at(2 * HOUR), kind: "session" });
    expect(kept.signedInAgain("jacob")).toBe(false);
    expect(kept.route(on("jacob"), accounts, "dog").instanceId).toBe("daniel");
  });
});
