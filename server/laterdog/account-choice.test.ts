import { describe, expect, it } from "vitest";
import type { PlanProviderRow } from "../plan-usage.ts";
import type { BatteryAccount, Rest } from "./account-battery.ts";
import { choiceReadyAt, decideAccount, leavesBetweenSteps, roomOf, shownRoute, type AccountChoiceInput } from "./account-choice.ts";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const HOUR = 3600_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();

const claude = (instanceId: string, extra: Partial<BatteryAccount> = {}): BatteryAccount => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, eligible: true, signedIn: true,
  models: ["claude-fable-5-2", "claude-opus-5-5"], defaultModel: "claude-opus-5-5", ...extra,
});
const chatgpt = (instanceId: string, extra: Partial<BatteryAccount> = {}): BatteryAccount => ({
  instanceId, driverKind: "codex", displayName: instanceId, enabled: true, eligible: true, signedIn: true,
  models: ["gpt-6.1-sol"], defaultModel: "gpt-6.1-sol", ...extra,
});
const ACCOUNTS = [claude("jacob"), claude("adam"), claude("anthony"), claude("daniel"), chatgpt("chatgpt")];
const ON_DANIEL = { instanceId: "daniel", model: "claude-fable-5-2", effort: "high" as const };
const ON_CHATGPT = { instanceId: "chatgpt", model: "gpt-6.1-sol", effort: "medium" as const };

const window = (usedPercent: number, resetsAt = at(4 * HOUR)) => ({ available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt });
const reading = (id: string, fiveHour: number, weekly = 10, credits?: PlanProviderRow["credits"]): PlanProviderRow => ({
  id, name: id, driver: "claude", plan: "Max", ok: true, error: null, fiveHour: window(fiveHour), weekly: window(weekly, at(96 * HOUR)),
  extra: [], models: [], ...(credits ? { credits } : {}),
});
const hold = (offset: number, extra: Partial<Rest> = {}): Rest => ({ until: at(offset), since: at(0), ...extra });

const decide = (overrides: Partial<AccountChoiceInput> = {}) => decideAccount({
  chosen: ON_DANIEL, accounts: ACCOUNTS, keepGoing: true, resting: {}, now: NOW, ...overrides,
});
const readings = (left: Record<string, number>) => (id: string) => left[id] === undefined ? undefined : reading(id, 100 - left[id]!);

describe("the person's choice is a pin", () => {
  it("runs on the chosen account while it has more than a few percent left, whatever the others have", () => {
    const usage = readings({ daniel: 6, adam: 90, anthony: 80, jacob: 70 });
    const choice = decide({ usage });
    expect(choice).toEqual({ kind: "chosen", run: ON_DANIEL });
    expect(choice.run).toBe(ON_DANIEL);
  });

  it("is left alone for an account the battery does not manage", () => {
    const api = { instanceId: "api", model: "claude-opus-5-5" };
    expect(decide({ chosen: api, accounts: [...ACCOUNTS, claude("api", { eligible: false })], resting: { api: hold(HOUR) } })).toEqual({ kind: "chosen", run: api });
  });

  it("keeps the chosen account when it has no reading yet or its sign-in is not checked yet", () => {
    expect(decide({ accounts: [claude("daniel", { signedIn: undefined }), claude("adam")] }).run.instanceId).toBe("daniel");
  });
});

describe("an account that is nearly empty when a turn is about to start", () => {
  const usage = readings({ daniel: 3, adam: 90, anthony: 80 });
  const early = (instanceId: string) => ({ kind: "spreading", run: { ...ON_DANIEL, instanceId }, chosen: "daniel", early: true });

  it("moves to the same-engine account with the most plan left", () => {
    expect(decide({ usage })).toEqual(early("adam"));
  });

  it("moves even though the chat ran a moment ago", () => {
    expect(decide({ usage, warm: true, spread: "thread" })).toEqual(early("adam"));
  });

  it("stays where it last moved while that still has plan room", () => {
    expect(decide({ usage, current: "anthony" })).toEqual(early("anthony"));
  });

  it("leaves a stand-in that is running out too", () => {
    expect(decide({ usage: readings({ daniel: 3, adam: 2, anthony: 80 }), stay: "adam", current: "adam" })).toEqual(early("anthony"));
  });

  it("stays on an account the person picked by hand", () => {
    expect(decide({ usage, personPicked: ["daniel"] })).toEqual({ kind: "chosen", run: ON_DANIEL });
  });

  it("still leaves an account the app moved the chat to, though the person picked another", () => {
    const low = readings({ daniel: 3, adam: 2, anthony: 80 });
    expect(decide({ usage: low, stay: "adam", current: "adam", personPicked: ["daniel"] })).toEqual(early("anthony"));
  });

  it("does not place an idle chat away from an account the person picked", () => {
    const usage = readings({ daniel: 40, adam: 90 });
    const spread = ["a", "b", "c", "d", "e", "f", "g", "h"].find((thread) => decide({ usage, spread: thread }).kind === "spreading")!;
    expect(spread).toBeDefined();
    expect(decide({ usage, spread, personPicked: ["daniel"] })).toEqual({ kind: "chosen", run: ON_DANIEL });
  });

  it.each([
    ["the dog is pinned", { pinned: true }],
    ["the person picked running past the plan", { pastPlan: true }],
    ["keep going is off", { keepGoing: false }],
  ] as const)("stays when %s", (_why, extra) => {
    expect(decide({ usage, ...extra })).toEqual({ kind: "chosen", run: ON_DANIEL });
  });

  it("stays when no account of its engine has plan room", () => {
    expect(decide({ usage: readings({ daniel: 3, adam: 2, anthony: 1, jacob: 4, chatgpt: 90 }) })).toEqual({ kind: "chosen", run: ON_DANIEL });
  });

  it("leaves between two steps only for an account known to have plan room", () => {
    const input = { chosen: ON_DANIEL, accounts: ACCOUNTS, keepGoing: true, resting: {}, now: NOW };
    expect(leavesBetweenSteps({ ...input, usage }, "daniel")).toBe("adam");
    expect(leavesBetweenSteps({ ...input, usage }, "adam")).toBeUndefined();
    expect(leavesBetweenSteps({ ...input, usage: readings({ daniel: 3 }) }, "daniel")).toBeUndefined();
    expect(leavesBetweenSteps({ ...input, usage, pinned: true }, "daniel")).toBeUndefined();
    expect(leavesBetweenSteps({ ...input, usage, personPicked: ["daniel"] }, "daniel")).toBeUndefined();
    expect(leavesBetweenSteps({ ...input, usage, personPicked: ["anthony"] }, "daniel")).toBe("adam");
  });

  it("stays while paid credits would let the turn finish", () => {
    const rows: Record<string, PlanProviderRow> = {
      daniel: reading("daniel", 97, 10, { unlimited: false, balance: "20" }),
      adam: reading("adam", 10),
    };
    expect(decide({ usage: (id) => rows[id] })).toEqual({ kind: "chosen", run: ON_DANIEL });
  });
});

describe("when the chosen account cannot run", () => {
  const usage = readings({ adam: 1, anthony: 60, jacob: 40 });

  it.each([
    ["limit", { resting: { daniel: hold(2 * HOUR) } }],
    ["signedOut", { accounts: ACCOUNTS.map((account) => account.instanceId === "daniel" ? { ...account, signedIn: false } : account) }],
    ["off", { accounts: ACCOUNTS.map((account) => account.instanceId === "daniel" ? { ...account, enabled: false } : account) }],
    ["signIn", { resting: { daniel: hold(HOUR, { kind: "setup" }) } }],
  ] as const)("moves to the same-engine account with the most left (%s)", (blocked, extra) => {
    const choice = decide({ usage, ...extra });
    expect(choice.kind).toBe("covering");
    expect(choice.run).toEqual({ ...ON_DANIEL, instanceId: "anthony" });
    expect(choice).toMatchObject({ chosen: "daniel", blocked });
  });

  it("says until when the chosen account is out", () => {
    expect(decide({ usage, resting: { daniel: hold(2 * HOUR) } })).toMatchObject({ until: at(2 * HOUR) });
  });

  it("waits on the chosen account with Keep going off", () => {
    expect(decide({ usage, keepGoing: false, resting: { daniel: hold(2 * HOUR) } })).toEqual({
      kind: "waiting", run: ON_DANIEL, chosen: "daniel", blocked: "limit", until: at(2 * HOUR),
    });
  });

  it("never picks an account under 5% while another has more, and an unknown reading only after known room", () => {
    const resting = { daniel: hold(HOUR) };
    expect(decide({ resting, usage: readings({ adam: 1, anthony: 30 }) }).run.instanceId).toBe("anthony");
    expect(decide({ resting, usage: readings({ adam: 1, anthony: 30, jacob: 60 }) }).run.instanceId).toBe("jacob");
    expect(decide({ resting, usage: readings({ adam: 4, anthony: 2 }) }).run.instanceId).toBe("jacob");
    expect(decide({ resting, usage: readings({ adam: 4, anthony: 2, jacob: 3 }), accounts: ACCOUNTS }).run.instanceId).toBe("adam");
  });

  it("uses the binding window, session or week", () => {
    const resting = { daniel: hold(HOUR) };
    const usage = (id: string) => ({ adam: reading("adam", 10, 97), anthony: reading("anthony", 50, 20), jacob: reading("jacob", 80, 5) } as Record<string, PlanProviderRow>)[id];
    expect(decide({ resting, usage }).run.instanceId).toBe("anthony");
  });

  it("never covers on paid credits by itself: an account past its plan stands in only when the person picks it", () => {
    const resting = { daniel: hold(HOUR) };
    const credited = reading("adam", 100, 100, { unlimited: false, balance: "42" });
    expect(roomOf(credited, NOW)).toEqual({ left: 0, credits: true });
    expect(roomOf(reading("adam", 100, 100, { unlimited: false, balance: "0" }), NOW).credits).toBe(false);
    expect(decide({ resting, usage: (id) => id === "adam" ? credited : reading(id, 99) }).run.instanceId).toBe("jacob");
    expect(decide({ resting, usage: (id) => id === "adam" ? credited : id === "jacob" ? reading(id, 50) : reading(id, 99) }).run.instanceId).toBe("jacob");
    const pair = [claude("daniel"), claude("adam")];
    const onlyCredits = { accounts: pair, resting, usage: (id: string) => id === "adam" ? credited : undefined };
    expect(decide(onlyCredits)).toMatchObject({ kind: "waiting", blocked: "limit", run: ON_DANIEL });
    expect(decide({ ...onlyCredits, handPicked: "adam" })).toMatchObject({ kind: "covering", byHand: true, run: { instanceId: "adam" } });
  });

  describe("which account covers, and when the one covering is left", () => {
    const resting = { daniel: hold(HOUR) };
    const creditsOnly = (id: string) => reading(id, 100, 100, { unlimited: false, balance: "40" });
    const rows = (byId: Record<string, PlanProviderRow>) => (id: string) => byId[id];
    const accounts = [claude("daniel"), claude("adam"), claude("anthony"), claude("jacob")];
    const cover = (byId: Record<string, PlanProviderRow>, current?: string) => decide({ accounts, resting, usage: rows(byId), ...(current ? { current } : {}) }).run.instanceId;

    it("chooses known plan room, then no reading, then nearly empty, and never an account on paid credits only", () => {
      expect(cover({ adam: creditsOnly("adam"), anthony: reading("anthony", 99), jacob: reading("jacob", 50) })).toBe("jacob");
      expect(cover({ adam: creditsOnly("adam"), anthony: reading("anthony", 99) })).toBe("jacob");
      expect(cover({ adam: creditsOnly("adam"), anthony: reading("anthony", 99), jacob: reading("jacob", 98) })).toBe("jacob");
    });

    it("leaves a cover that is on paid credits only, for any account that can run on its plan", () => {
      expect(cover({ adam: creditsOnly("adam"), anthony: reading("anthony", 5, 10), jacob: reading("jacob", 99) }, "adam")).toBe("anthony");
      expect(cover({ adam: creditsOnly("adam"), anthony: reading("anthony", 99) }, "adam")).toBe("jacob");
    });

    it("after a restart, keeps a cover with no reading while readings arrive as paid credits only, or even with room", () => {
      expect(cover({}, "anthony")).toBe("anthony");
      expect(cover({ adam: creditsOnly("adam") }, "anthony")).toBe("anthony");
      expect(cover({ adam: reading("adam", 10) }, "anthony")).toBe("anthony");
    });

    it("leaves a nearly empty cover only for a better group, and never for paid credits", () => {
      expect(cover({ adam: reading("adam", 98), anthony: reading("anthony", 96), jacob: reading("jacob", 97) }, "adam")).toBe("adam");
      expect(cover({ adam: reading("adam", 98), anthony: creditsOnly("anthony"), jacob: reading("jacob", 97) }, "adam")).toBe("adam");
    });
  });

  it("never picks a disabled, signed-out, not-yet-checked, held or model-less account", () => {
    const accounts = [
      claude("daniel"), claude("adam", { enabled: false }), claude("anthony", { signedIn: false }), claude("jacob", { signedIn: undefined }),
      claude("beth", { models: ["claude-opus-5-5"] }), claude("cara"), chatgpt("chatgpt"),
    ];
    const usage = readings({ adam: 90, anthony: 90, jacob: 90, beth: 90, cara: 20 });
    expect(decide({ accounts, usage, resting: { daniel: hold(HOUR) } }).run.instanceId).toBe("cara");
    expect(decide({ accounts, usage, resting: { daniel: hold(HOUR), cara: hold(HOUR) } }).kind).toBe("waiting");
  });

  it("stays on the account already covering while it is as good a tier, so the chat does not hop", () => {
    const resting = { daniel: hold(HOUR) };
    expect(decide({ resting, current: "jacob", usage: readings({ jacob: 40, anthony: 60 }) }).run.instanceId).toBe("jacob");
    expect(decide({ resting, current: "adam", usage: readings({ adam: 2, anthony: 60 }) }).run.instanceId).toBe("anthony");
  });

  it("goes back to the chosen account as soon as it can run again when nothing moved the chat for a limit", () => {
    expect(decide({ current: "anthony", resting: { daniel: hold(-1) } })).toEqual({ kind: "chosen", run: ON_DANIEL });
  });

  it("runs on an account the person picked by hand for this chat while the chosen one is out, on any engine", () => {
    const choice = decide({ resting: { daniel: hold(HOUR) }, handPicked: "chatgpt" });
    expect(choice).toMatchObject({ kind: "covering", byHand: true, run: { instanceId: "chatgpt", model: "gpt-6.1-sol" } });
  });
});

describe("a chat moved for a limit stays where it runs", () => {
  const without = (id: string, extra: Partial<BatteryAccount>) => ACCOUNTS.map((account) => account.instanceId === id ? { ...account, ...extra } : account);

  it("keeps running on the account that covered once the chosen account is back, while that account has plan room", () => {
    expect(decide({ stay: "anthony", usage: readings({ anthony: 60, daniel: 90 }) })).toEqual({ kind: "staying", run: { ...ON_DANIEL, instanceId: "anthony" }, chosen: "daniel" });
    expect(decide({ stay: "anthony" }).run.instanceId).toBe("anthony");
    expect(decide({ stay: "anthony", accounts: without("anthony", { signedIn: undefined }) }).kind).toBe("staying");
  });

  it("goes back to the chosen account when the one it stays on rests, is off, is signed out, would spend credits or is nearly out while the chosen has more", () => {
    const home = { kind: "chosen", run: ON_DANIEL };
    expect(decide({ stay: "anthony", resting: { anthony: hold(HOUR) } })).toEqual(home);
    expect(decide({ stay: "anthony", accounts: without("anthony", { enabled: false }) })).toEqual(home);
    expect(decide({ stay: "anthony", accounts: without("anthony", { signedIn: false }) })).toEqual(home);
    expect(decide({ stay: "anthony", usage: (id) => id === "anthony" ? reading(id, 100, 100, { unlimited: false, balance: "9" }) : undefined })).toEqual(home);
    expect(decide({ stay: "anthony", usage: readings({ anthony: 2, daniel: 80 }) })).toEqual(home);
    expect(decide({ stay: "anthony", usage: readings({ anthony: 2, daniel: 3 }) }).kind).toBe("staying");
  });

  it("never stays on another engine, and covers as before while the chosen account still cannot run", () => {
    expect(decide({ stay: "chatgpt" })).toEqual({ kind: "chosen", run: ON_DANIEL });
    expect(decide({ stay: "anthony", resting: { daniel: hold(HOUR) }, usage: readings({ anthony: 60, jacob: 80 }), current: "anthony" }))
      .toMatchObject({ kind: "covering", run: { instanceId: "anthony" }, blocked: "limit" });
  });
});

describe("an account the person picked although its plan reading is used up", () => {
  it("runs there, so a paid allowance the reading cannot see gets its chance, and still honours off and signed out", () => {
    const resting = { daniel: hold(HOUR, { kind: "session" }) };
    expect(decide({ resting, pastPlan: true })).toEqual({ kind: "chosen", run: ON_DANIEL });
    expect(decide({ resting, pastPlan: true, accounts: ACCOUNTS.map((account) => account.instanceId === "daniel" ? { ...account, enabled: false } : account) }).kind)
      .toBe("covering");
  });

  it("counts an account on paid credits only by its plan reset when a waiting chat asks when it can run", () => {
    const resting = { daniel: hold(3 * HOUR), adam: hold(5 * HOUR), jacob: hold(5 * HOUR) };
    const usage = (id: string) => id === "anthony" ? reading(id, 100, 10, { unlimited: true, balance: null }) : undefined;
    const input = { chosen: ON_DANIEL, accounts: ACCOUNTS, keepGoing: true, resting, now: NOW, usage };
    expect(decideAccount(input).kind).toBe("waiting");
    expect(choiceReadyAt(input)).toBe(at(3 * HOUR));
    expect(choiceReadyAt({ ...input, resting: { ...resting, daniel: hold(6 * HOUR) } })).toBe(at(4 * HOUR));
  });
});

describe("never crossing engines by itself on a limit", () => {
  it("waits for usage when no Claude account can run, even with ChatGPT free", () => {
    const resting = Object.fromEntries(["jacob", "adam", "anthony", "daniel"].map((id) => [id, hold(id === "adam" ? HOUR : 3 * HOUR)]));
    const choice = decide({ resting, usage: readings({ chatgpt: 100 }) });
    expect(choice).toMatchObject({ kind: "waiting", run: ON_DANIEL, blocked: "limit" });
    expect(choiceReadyAt({ chosen: ON_DANIEL, accounts: ACCOUNTS, keepGoing: true, resting, now: NOW })).toBe(at(HOUR));
  });

  it("keeps a ChatGPT dog on ChatGPT and waits when that is the only ChatGPT account", () => {
    const choice = decide({ chosen: ON_CHATGPT, resting: { chatgpt: hold(2 * HOUR) }, usage: readings({ adam: 100 }) });
    expect(choice).toMatchObject({ kind: "waiting", run: ON_CHATGPT });
  });

  it("knows when a waiting chat can run: the soonest reset among the accounts it may use, and never while one can run", () => {
    const resting = { daniel: hold(3 * HOUR), adam: hold(HOUR), anthony: hold(2 * HOUR), jacob: hold(4 * HOUR) };
    const input = { chosen: ON_DANIEL, accounts: ACCOUNTS, keepGoing: true, resting, now: NOW };
    expect(choiceReadyAt(input)).toBe(at(HOUR));
    expect(choiceReadyAt({ ...input, keepGoing: false })).toBe(at(3 * HOUR));
    expect(choiceReadyAt({ ...input, resting: { daniel: hold(HOUR) } })).toBeUndefined();
  });
});

describe("an account the person switched off, with nothing on its own engine to stand in", () => {
  const onlyChatgptOff = [claude("jacob"), claude("adam"), claude("anthony"), claude("daniel"), chatgpt("chatgpt", { enabled: false }), chatgpt("plan", { signedIn: false })];
  const usage = readings({ jacob: 30, adam: 5, anthony: 70, daniel: 50 });

  it("carries a ChatGPT dog on with the Claude account with the most left, instead of holding its messages", () => {
    const choice = decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff, usage });
    expect(choice).toMatchObject({ kind: "covering", chosen: "chatgpt", blocked: "off", run: { instanceId: "anthony", model: "claude-opus-5-5" } });
  });

  it.each([
    ["signedOut", { signedIn: false }, "waiting"],
    ["off", { enabled: false }, "covering"],
  ] as const)("crosses engines only for an account switched off, never for one that is %s", (blocked, extra, kind) => {
    const accounts = [claude("jacob"), chatgpt("chatgpt", extra)];
    expect(decide({ chosen: ON_CHATGPT, accounts, usage: readings({ jacob: 40 }) })).toMatchObject({ kind, blocked, run: { instanceId: kind === "waiting" ? "chatgpt" : "jacob" } });
  });

  it("waits on a sign-in setup hold, which can be wrong for a whole engine, even with the other engine free", () => {
    const accounts = [claude("jacob"), chatgpt("chatgpt")];
    expect(decide({ chosen: ON_CHATGPT, accounts, usage: readings({ jacob: 40 }), resting: { chatgpt: hold(HOUR, { kind: "setup" }) } }))
      .toMatchObject({ kind: "waiting", blocked: "signIn", run: ON_CHATGPT });
  });

  it("waits for an account on its own engine that is only resting on a limit, since it will be back at its reset", () => {
    const accounts = [claude("jacob"), chatgpt("chatgpt", { enabled: false }), chatgpt("plan")];
    expect(decide({ chosen: ON_CHATGPT, accounts, usage: readings({ jacob: 90 }), resting: { plan: hold(HOUR) } }))
      .toMatchObject({ kind: "waiting", blocked: "off", run: ON_CHATGPT });
  });

  it("waits for an account on its own engine whose sign-in is not read yet, as after a restart, instead of crossing", () => {
    const chatgptFirst = [claude("jacob"), chatgpt("chatgpt", { enabled: false }), chatgpt("plan", { signedIn: undefined })];
    expect(decide({ chosen: ON_CHATGPT, accounts: chatgptFirst, usage: readings({ jacob: 90 }) })).toMatchObject({ kind: "waiting", blocked: "off", run: ON_CHATGPT });
    const claudeFirst = [claude("daniel", { enabled: false }), claude("adam", { signedIn: undefined }), chatgpt("chatgpt")];
    expect(decide({ accounts: claudeFirst, usage: readings({ chatgpt: 90 }) })).toMatchObject({ kind: "waiting", blocked: "off", run: ON_DANIEL });
  });

  it("keeps a dog pinned to its account on its own engine and waits, with the other engine free", () => {
    expect(decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff, usage, pinned: true })).toMatchObject({ kind: "waiting", blocked: "off", run: ON_CHATGPT });
  });

  it("takes the dog's own preferred model on the other engine when it has one", () => {
    const choice = decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff, usage, preferred: [{ instanceId: "jacob", model: "claude-fable-5-2" }] });
    expect(choice.run).toMatchObject({ instanceId: "anthony", model: "claude-fable-5-2" });
  });

  it("stays on the other-engine account already covering while it is as good a tier, so the chat does not hop", () => {
    expect(decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff, usage, current: "daniel" }).run.instanceId).toBe("daniel");
  });

  it("still prefers an account on its own engine when one can stand in", () => {
    const accounts = [claude("jacob"), chatgpt("chatgpt", { enabled: false }), chatgpt("plan")];
    expect(decide({ chosen: ON_CHATGPT, accounts, usage: readings({ jacob: 90, plan: 20 }) }).run.instanceId).toBe("plan");
  });

  it("waits, as before, when Keep going is off, when no account on any engine can run, or when the account only ran out", () => {
    expect(decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff, usage, keepGoing: false }).kind).toBe("waiting");
    const allOut = onlyChatgptOff.map((account) => account.driverKind === "claudeAgent" ? { ...account, enabled: false } : account);
    expect(decide({ chosen: ON_CHATGPT, accounts: allOut, usage })).toMatchObject({ kind: "waiting", blocked: "off" });
    expect(decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff.map((account) => ({ ...account, enabled: true })), usage, resting: { chatgpt: hold(HOUR) } }).kind).toBe("waiting");
    const resting = Object.fromEntries(["jacob", "adam", "anthony"].map((id) => [id, hold(HOUR)]));
    expect(decide({ chosen: ON_CHATGPT, accounts: onlyChatgptOff, usage, resting: { ...resting, daniel: hold(HOUR) } }).kind).toBe("waiting");
  });
});

describe("what the picker shows", () => {
  it("shows nothing extra when the turn ran on the chosen account", () => {
    expect(shownRoute(decide(), ON_DANIEL, { on: "daniel", model: "claude-fable-5-2" })).toBeUndefined();
    expect(shownRoute(decide(), ON_DANIEL, undefined)).toBeUndefined();
  });

  it("shows where it is running, with the model that ran, while the chosen account is out", () => {
    const choice = decide({ resting: { daniel: hold(HOUR) }, usage: readings({ anthony: 60 }) });
    expect(shownRoute(choice, ON_DANIEL, { on: "anthony", model: "claude-fable-5-2" })).toEqual({ from: "daniel", on: "anthony", model: "claude-fable-5-2" });
  });

  it("says From the next message when the person picks while the dog works, or when the chosen account is back", () => {
    expect(shownRoute(decide(), ON_DANIEL, { on: "adam", model: "claude-fable-5-2" })).toEqual({ from: "daniel", on: "adam", model: "claude-fable-5-2", next: true });
  });

  it("never says From the next message when the chosen account is out and the next run would only move between other accounts", () => {
    const choice = decide({ resting: { daniel: hold(HOUR) }, usage: readings({ anthony: 90, adam: 40 }) });
    expect(choice).toMatchObject({ kind: "covering", run: { instanceId: "anthony" } });
    expect(shownRoute(choice, ON_DANIEL, { on: "adam", model: "claude-fable-5-2" })).toEqual({ from: "daniel", on: "adam", model: "claude-fable-5-2" });
  });

  it("never says From the next message while nothing can run", () => {
    const resting = Object.fromEntries(["jacob", "adam", "anthony", "daniel"].map((id) => [id, hold(HOUR)]));
    const choice = decide({ resting });
    expect(choice.kind).toBe("waiting");
    expect(shownRoute(choice, ON_DANIEL, { on: "adam", model: "claude-fable-5-2" })).toEqual({ from: "daniel", on: "adam", model: "claude-fable-5-2" });
  });
});

describe("the dated incidents", () => {
  it("11-03: a ChatGPT account is never shown running a Claude model, because a Claude dog never lands on ChatGPT", () => {
    const resting = Object.fromEntries(["jacob", "adam", "anthony", "daniel"].map((id) => [id, hold(HOUR)]));
    expect(decide({ resting }).run).toEqual(ON_DANIEL);
  });

  it("11-04 and 11-06: selecting daniel runs on daniel, and the line says From the next message while the old turn finishes", () => {
    const picked = decide({ usage: readings({ daniel: 50, adam: 90 }) });
    expect(picked.run.instanceId).toBe("daniel");
    expect(shownRoute(picked, ON_DANIEL, { on: "adam", model: "claude-fable-5-2" })?.next).toBe(true);
  });

  it("11-06: with jacob out, a dog moves to anthony with the most left, not to adam at 1%", () => {
    const choice = decide({ chosen: { ...ON_DANIEL, instanceId: "jacob" }, resting: { jacob: hold(HOUR) }, usage: readings({ adam: 1, anthony: 70, daniel: 30 }) });
    expect(choice.run.instanceId).toBe("anthony");
  });

  it("11-07 and 11-10: a reading that shows room again, or paid credits, keeps the dog on its account", () => {
    const credited = (id: string) => id === "chatgpt" ? { ...reading(id, 100, 100, { unlimited: true, balance: null }), driver: "codex" } : undefined;
    expect(decide({ chosen: ON_CHATGPT, usage: credited }).run).toEqual(ON_CHATGPT);
  });

  it("11-09 and 11-10: a Fable dog on Claude never ends up on ChatGPT, it waits instead", () => {
    const resting = Object.fromEntries(["jacob", "adam", "anthony", "daniel"].map((id) => [id, hold(HOUR)]));
    expect(decide({ resting }).kind).toBe("waiting");
    expect(decide({ chosen: ON_CHATGPT, resting: { chatgpt: hold(HOUR) } }).kind).toBe("waiting");
  });
});
