import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { AccountBattery, CONTINUE_AFTER_RESET, SETUP_REST_MS, type AccountBatteryConfig, type BatteryAccount } from "./account-battery.ts";
import { accountCause, errorClass, signInCause } from "./account-journal.ts";
import { createAccountKeeper } from "./account-keeper.ts";
import { claudeSignedInAtHome, freshSignInRetryText, retriesOnSameAccount } from "./claude-fresh-sign-in.ts";
import { createClaudeSignInRefresh } from "./claude-sign-in-refresh.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics, type DiagnosticEntry } from "./diagnostics-journal.ts";
import { TURN_FAILED_KIND, TurnRecords } from "./turn-record.ts";

const NOW = Date.parse("2026-12-06T21:13:00Z");
const made: string[] = [];
const bound = () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-account-journal-"));
  made.push(dir);
  bindDiagnostics(dir);
  return dir;
};
const entries = async (dir: string, kind = ""): Promise<DiagnosticEntry[]> => {
  await flushDiagnostics(dir);
  return (await readDiagnostics(dir, { since: 0, limit: 500, ...(kind ? { kind } : {}) })).reverse();
};
afterEach(() => {
  bindDiagnostics(null);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const claude = (instanceId: string): BatteryAccount => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, eligible: true, signedIn: true, models: ["claude-opus-5"],
});
const ACCOUNTS = [claude("adam"), claude("daniel")];
const CONFIG: AccountBatteryConfig = { enabled: true, order: { claudeAgent: ["adam", "daniel"] } };
const DOG = { instanceId: "adam", model: "claude-opus-5" };

describe("account trouble causes", () => {
  it("tells a busy refresh lock, a revoked sign-in, a missing sign-in and any other rejection apart", () => {
    expect(signInCause("Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh")).toBe("refresh-lock-busy");
    expect(signInCause("OAuth token revoked · Please run /login")).toBe("token-revoked");
    expect(signInCause("Not logged in · Please run /login")).toBe("sign-in-missing");
    expect(signInCause("API Error: 401 unauthorized")).toBe("sign-in-rejected");
  });

  it("accepts only known cause codes from an event", () => {
    expect(accountCause("refresh-lock-busy")).toBe("refresh-lock-busy");
    expect(accountCause("usage-limit")).toBe("usage-limit");
    expect(accountCause("something else")).toBeUndefined();
    expect(accountCause(7)).toBeUndefined();
  });

  it("reduces an error to a short class with none of its words", () => {
    expect(errorClass("OAuth token revoked · Please run /login")).toBe("auth");
    expect(errorClass("API Error: 529 Overloaded")).toBe("overloaded");
    expect(errorClass("another Claude Code process is refreshing it")).toBe("refresh_lock");
    expect(errorClass(undefined)).toBe("none");
  });
});

describe("a sign-in error on an account the home still holds", () => {
  const token = (expiresAt: number) => () => ({ kind: "token" as const, expiresAt, refreshable: true });
  const home = { platform: "linux" as const, now: () => NOW, signedOut: () => false };
  const env = { HOME: "/home/dog", CLAUDE_CONFIG_DIR: "/home/dog/accounts/adam" };

  it("counts the account signed in when its saved sign-in has time left and no check marked it signed out", () => {
    expect(claudeSignedInAtHome("adam", env, { ...home, read: token(NOW + 60 * 60_000) })).toBe(true);
  });

  it("does not count it signed in when the saved sign-in is gone, nearly over, marked signed out, behind an API key, or on a Mac", () => {
    expect(claudeSignedInAtHome("adam", env, { ...home, read: () => ({ kind: "none" }) })).toBe(false);
    expect(claudeSignedInAtHome("adam", env, { ...home, read: token(NOW + 60_000) })).toBe(false);
    expect(claudeSignedInAtHome("adam", env, { ...home, read: token(NOW + 60 * 60_000), signedOut: () => true })).toBe(false);
    expect(claudeSignedInAtHome("adam", { ...env, ANTHROPIC_API_KEY: "sk-test" }, { ...home, read: token(NOW + 60 * 60_000) })).toBe(false);
    expect(claudeSignedInAtHome("adam", env, { ...home, platform: "darwin", read: token(NOW + 60 * 60_000) })).toBe(false);
  });

  it("retries once on the same account after the refresh lock stays busy, or when the home says signed in, and never twice", () => {
    expect(retriesOnSameAccount({ cause: "refresh-lock-busy", alreadyRetried: false, signedInAtHome: () => false })).toBe(true);
    expect(retriesOnSameAccount({ cause: "token-revoked", alreadyRetried: false, signedInAtHome: () => true })).toBe(true);
    expect(retriesOnSameAccount({ cause: "token-revoked", alreadyRetried: false, signedInAtHome: () => false })).toBe(false);
    expect(retriesOnSameAccount({ cause: "refresh-lock-busy", alreadyRetried: true, signedInAtHome: () => true })).toBe(false);
    expect(retriesOnSameAccount({ cause: "token-revoked", alreadyRetried: true, signedInAtHome: () => true })).toBe(false);
  });

  it("sends the first message again when nothing ran yet, and a carry-on note once the turn had started work", () => {
    expect(freshSignInRetryText("Check the rates", false)).toBe("Check the rates");
    expect(freshSignInRetryText("Check the rates", true)).toBe(CONTINUE_AFTER_RESET);
  });
});

describe("the account journal", () => {
  it("notes a sign-in bench with its cause, rest, dog, chat and error class, then the switch", async () => {
    const dir = bound();
    const battery = new AccountBattery({ config: () => CONFIG, accounts: () => ACCOUNTS, now: () => NOW });
    battery.trackTurn("heloc-chat", { generation: "g", instanceId: "adam", requestMessageId: "ask", rerun: async () => undefined });
    const next = battery.nextAccount({ threadId: "heloc-chat", generation: "g", stopReason: "setup", ranOn: "adam", selection: DOG, accounts: ACCOUNTS,
      why: { cause: "token-revoked", errorClass: "auth", botId: "heloc" } });
    expect(next).toMatchObject({ from: { instanceId: "adam" }, to: { instanceId: "daniel" }, reason: "setup" });
    battery.noteSwitch("heloc-chat", "adam", "daniel", "signIn");
    const found = await entries(dir, "account.");
    expect(found.map((entry) => entry.kind)).toEqual(["account.needs-setup", "account.benched", "account.switched"]);
    expect(found[1]).toMatchObject({ source: "home", kind: "account.benched", threadId: "heloc-chat", botId: "heloc",
      fields: { account: "adam", cause: "token-revoked", restMinutes: SETUP_REST_MS / 60_000, errorClass: "auth" } });
    expect(found[2]).toMatchObject({ threadId: "heloc-chat", fields: { account: "adam", fromAccount: "adam", toAccount: "daniel", why: "signIn" } });
  });

  it("notes a usage-limit bench, its recovery and a sign-in that came back", async () => {
    const dir = bound();
    const battery = new AccountBattery({ config: () => CONFIG, accounts: () => ACCOUNTS, now: () => NOW });
    battery.markExhausted("adam", { resetsAt: new Date(NOW + 90 * 60_000).toISOString() }, undefined, { threadId: "t1", botId: "heloc" });
    battery.recovered("adam", NOW + 1);
    battery.needsSetup("daniel", { cause: "sign-in-missing" });
    battery.signedInAgain("daniel", "account-keeper");
    const found = await entries(dir, "account.");
    expect(found.map((entry) => [entry.kind, entry.fields?.account])).toEqual([
      ["account.benched", "adam"], ["account.recovered", "adam"], ["account.needs-setup", "daniel"], ["account.benched", "daniel"], ["account.signed-in-again", "daniel"],
    ]);
    expect(found[0]).toMatchObject({ threadId: "t1", botId: "heloc", fields: { cause: "usage-limit", restMinutes: 90, estimated: false } });
    expect(found[4]!.fields).toEqual({ account: "daniel", via: "account-keeper" });
  });

  it("keeps message text, sign-in values and emails out of every entry", async () => {
    const dir = bound();
    const battery = new AccountBattery({ config: () => CONFIG, accounts: () => ACCOUNTS, now: () => NOW });
    battery.needsSetup("adam", { cause: signInCause("OAuth token revoked for jacob@example.com"), errorClass: errorClass("OAuth token revoked for jacob@example.com") });
    const shown = JSON.stringify(await entries(dir));
    expect(shown).not.toContain("example.com");
    expect(shown).not.toContain("OAuth");
  });

  it("notes a sign-in check by the account keeper when it finds something new, with what it found and the minutes left", async () => {
    const dir = bound();
    let expiresAt = NOW + 3 * 60 * 60_000;
    const keeper = createAccountKeeper({ now: () => NOW, accounts: () => [{ instanceId: "adam", kind: "claude", handedOver: false, read: () => ({ expiresAt, refreshable: true }) }] });
    await keeper.check();
    await keeper.check();
    await keeper.check();
    expiresAt = NOW - 60_000;
    await keeper.check();
    await keeper.check();
    const checked = await entries(dir, "account.sign-in-checked");
    expect(checked.map((entry) => entry.fields)).toEqual([
      { account: "adam", by: "account-keeper", engine: "claude", ok: true, found: "fresh", ran: false, failures: 0, setAside: false, expiresInMinutes: 180 },
      { account: "adam", by: "account-keeper", engine: "claude", ok: false, found: "signed-out", ran: false, failures: 0, setAside: false, expiresInMinutes: -1 },
    ]);
  });

  it("notes every renewal the account keeper runs, even when it finds the same state again", async () => {
    const dir = bound();
    let renewals = 0;
    const keeper = createAccountKeeper({ now: () => NOW, accounts: () => [{
      instanceId: "adam", kind: "claude", handedOver: false,
      read: () => ({ expiresAt: NOW + 60 * 60_000, refreshable: true }),
      renew: async () => { renewals += 1; },
    }] });
    await keeper.check();
    await keeper.check();
    const checked = await entries(dir, "account.sign-in-checked");
    expect(renewals).toBe(2);
    expect(checked.map((entry) => [entry.fields?.found, entry.fields?.ran])).toEqual([["fresh", true], ["fresh", true]]);
  });

  it("notes each renewal by the Claude sign-in refresh, and a sign-in found missing", async () => {
    const dir = bound();
    let saved: { kind: "token"; expiresAt: number; refreshable: boolean } | { kind: "none" } = { kind: "token", expiresAt: NOW + 60_000, refreshable: true };
    const refresh = createClaudeSignInRefresh({
      now: () => NOW,
      read: () => saved,
      run: async () => { saved = { kind: "token", expiresAt: NOW + 8 * 60 * 60_000, refreshable: true }; },
    });
    expect(await refresh.ensure("adam", { command: "claude", env: { HOME: "/home/dog" } })).toBe("renewed");
    saved = { kind: "none" };
    expect(await refresh.ensure("adam", { command: "claude", env: { HOME: "/home/dog" } })).toBe("signed-out");
    const found = await entries(dir, "account.sign-in-checked");
    expect(found.map((entry) => entry.fields)).toEqual([
      { account: "adam", by: "sign-in-refresh", ok: true, found: "renewed", ran: true, expiresInMinutes: 480 },
      { account: "adam", by: "sign-in-refresh", ok: false, found: "signed-out", ran: false, expiresInMinutes: null },
    ]);
  });
});

describe("the turn record", () => {
  const event = (fields: Record<string, unknown>) => ({ eventId: "e", provider: "claudeAgent", providerInstanceId: "adam", threadId: "heloc-chat", turnId: "turn-1", createdAt: "", ...fields }) as unknown as RuntimeEvent;

  it("writes one entry for a failed turn with its account, model, time, first output, tool calls and error class, and no message text", () => {
    let now = NOW;
    const noted: Array<{ kind: string; details: unknown }> = [];
    const records = new TurnRecords((kind, details) => noted.push({ kind, details }), () => now);
    const context = () => ({ botId: "heloc", model: "claude-opus-5" });
    records.observe(event({ type: "turn.started" }), context);
    now += 1_200;
    records.observe(event({ type: "content.delta", streamKind: "assistant_text", delta: "Rates today are" }), context);
    records.observe(event({ type: "item.started", itemType: "tool", itemId: "a", title: "Bash" }), context);
    records.observe(event({ type: "item.started", itemType: "tool", itemId: "b", title: "Read" }), context);
    records.observe(event({ type: "runtime.error", message: "adam needs signing in again.", setup: true, cause: "refresh-lock-busy" }), context);
    now += 3_800;
    records.observe(event({ type: "turn.completed", ok: false, stopReason: "auth_required" }), context);
    expect(noted).toEqual([{ kind: TURN_FAILED_KIND, details: { threadId: "heloc-chat", botId: "heloc", fields: {
      account: "adam", model: "claude-opus-5", stopReason: "auth_required", totalMs: 5_000, firstOutputMs: 1_200, toolCalls: 2, errorClass: "refresh-lock-busy",
    } } }]);
    expect(JSON.stringify(noted)).not.toContain("Rates today");
    expect(records.openTurns()).toBe(0);
  });

  it("names how the engine ended when it stopped before its result with nothing the classifier knows in its output", () => {
    const noted: Array<{ kind: string; details: { fields?: Record<string, unknown> } }> = [];
    const records = new TurnRecords((kind, details) => noted.push({ kind, details }), () => NOW);
    const context = () => ({});
    const fail = (turnId: string, message: string) => {
      records.observe(event({ type: "turn.started", turnId }), context);
      records.observe(event({ type: "runtime.error", turnId, message }), context);
      records.observe(event({ type: "turn.completed", turnId, ok: false, stopReason: "exit_before_result" }), context);
    };
    fail("ended-by-signal", "claude exited null before result");
    fail("killed", "claude exited 137 before result: Killed");
    fail("codex-signal", "codex exited null (signal SIGKILL) before turn/completed");
    fail("helper", "acp exited 1 before the prompt result: something nobody expected");
    fail("known", "claude exited 1 before result: API Error: 529 Overloaded");
    fail("other", "something nobody has seen");
    expect(noted.map((entry) => entry.details.fields?.errorClass)).toEqual(["exit_null", "exit_137", "exit_null", "exit_1", "overloaded", "unknown"]);
  });

  it("leaves finished and stopped turns to the reply timings, so the journal's default view shows only what went wrong", () => {
    const noted: string[] = [];
    const records = new TurnRecords((kind) => noted.push(kind), () => NOW);
    const context = () => ({});
    records.observe(event({ type: "turn.started" }), context);
    records.observe(event({ type: "turn.completed", ok: true, stopReason: "end_turn" }), context);
    records.observe(event({ type: "turn.started", turnId: "turn-2" }), context);
    records.observe(event({ type: "turn.completed", turnId: "turn-2", ok: false, stopReason: "interrupted" }), context);
    records.observe(event({ type: "turn.started", turnId: "turn-3" }), context);
    records.observe(event({ type: "turn.completed", turnId: "turn-3", ok: false, stopReason: "error" }), context);
    expect(noted).toEqual([TURN_FAILED_KIND]);
    expect(records.openTurns()).toBe(0);
  });
});
