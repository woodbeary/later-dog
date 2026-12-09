import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AccountBattery, type AccountBatteryConfig, type BatteryAccount } from "./account-battery.ts";
import { accountSignedIn, withSignInReading } from "./account-signed-in.ts";
import { createClaudeSignInRefresh, type ClaudeAccountRenewal } from "./claude-sign-in-refresh.ts";
import type { ProviderSnapshot } from "../contracts.ts";

const HOUR = 3600_000;
const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

function savedSignIn() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-signed-in-")));
  scratch.push(base);
  const config = join(base, "config");
  mkdirSync(config, { recursive: true });
  const file = join(config, ".credentials.json");
  const save = (expiresAt: number) => writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "access", refreshToken: "refresh", expiresAt } }));
  const renewal: ClaudeAccountRenewal = { command: "/nonexistent/claude", env: { HOME: base, CLAUDE_CONFIG_DIR: config, PATH: "/usr/bin:/bin" } };
  return { file, save, renewal };
}

const ON: AccountBatteryConfig = { enabled: true, order: { claudeAgent: ["anthony", "adam"] } };
const SIGNED_IN: ProviderSnapshot = { state: "available", authenticated: true };
const SELECTION = { instanceId: "anthony", model: "claude-sonnet-5", effort: "high" as const };

function batteryAccount(instanceId: string, signedIn: { signedIn?: boolean }): BatteryAccount {
  return { instanceId, driverKind: "claudeAgent", displayName: instanceId, enabled: true, eligible: true, models: ["claude-sonnet-5"], ...signedIn };
}

describe("an account that needs signing in", () => {
  it("rests as signed out once its own refresh ends signed out with the saved sign-in gone, is skipped, and clears after a sign-in", async () => {
    const anthony = savedSignIn();
    anthony.save(Date.now() - 60_000);
    const refresh = createClaudeSignInRefresh({ run: async () => { rmSync(anthony.file); } });
    const battery = new AccountBattery({ config: () => ON });
    const accounts = () => [
      batteryAccount("anthony", accountSignedIn({ snapshot: SIGNED_IN, refreshFoundSignedOut: refresh.signedOut("anthony"), keeperFoundSignedOut: false })),
      batteryAccount("adam", accountSignedIn({ snapshot: SIGNED_IN, refreshFoundSignedOut: false, keeperFoundSignedOut: false })),
    ];
    expect(await refresh.ensure("anthony", anthony.renewal)).toBe("signed-out");
    expect(battery.status(accounts()).resting.anthony).toMatchObject({ kind: "setup", why: "signedOut" });
    expect(battery.status(accounts()).troubles).toEqual({});
    expect(battery.route(SELECTION, accounts()).instanceId).toBe("adam");

    anthony.save(Date.now() + 8 * HOUR);
    expect(await refresh.ensure("anthony", anthony.renewal)).toBe("fresh");
    expect(battery.status(accounts()).resting).not.toHaveProperty("anthony");
    expect(battery.route(SELECTION, accounts())).toBe(SELECTION);
  });

  it("reads an account that was never signed in as needing signing in", () => {
    const battery = new AccountBattery({ config: () => ON });
    const never = batteryAccount("anthony", accountSignedIn({ snapshot: { state: "available", authenticated: false }, refreshFoundSignedOut: false, keeperFoundSignedOut: false }));
    expect(never.signedIn).toBe(false);
    expect(battery.status([never]).resting.anthony.why).toBe("signedOut");
  });

  it("takes signed out from any of the three readings, and leaves an unknown reading unknown", () => {
    expect(accountSignedIn({ snapshot: SIGNED_IN, refreshFoundSignedOut: false, keeperFoundSignedOut: true })).toEqual({ signedIn: false });
    expect(accountSignedIn({ snapshot: SIGNED_IN, refreshFoundSignedOut: true, keeperFoundSignedOut: false })).toEqual({ signedIn: false });
    expect(accountSignedIn({ snapshot: SIGNED_IN, refreshFoundSignedOut: false, keeperFoundSignedOut: false })).toEqual({ signedIn: true });
    expect(accountSignedIn({ refreshFoundSignedOut: false, keeperFoundSignedOut: false })).toEqual({});
  });

  it("shows signing in over a used-up plan, and the plan's own rest again once signed in", () => {
    const battery = new AccountBattery({ config: () => ON });
    battery.markExhausted("anthony", { resetsAt: new Date(Date.now() + 2 * HOUR).toISOString(), kind: "session" });
    expect(battery.status([batteryAccount("anthony", { signedIn: false })]).resting.anthony).toMatchObject({ kind: "setup", why: "signedOut" });
    expect(battery.status([batteryAccount("anthony", { signedIn: true })]).resting.anthony).toMatchObject({ kind: "session", why: "usage" });
  });
});

describe("an engine outside the battery", () => {
  const grok = { instanceId: "grok", driverKind: "grokAgent", snapshot: SIGNED_IN };

  it("lists the engine signed out when the keeper found its sign-in expired, though the engine still reports a saved one", () => {
    expect(withSignInReading(grok, { refreshFoundSignedOut: false, keeperFoundSignedOut: true }).snapshot).toEqual({ state: "available", authenticated: false });
  });

  it("leaves the engine's own reading alone when nothing found it signed out", () => {
    expect(withSignInReading(grok, { refreshFoundSignedOut: false, keeperFoundSignedOut: false })).toBe(grok);
    const noKey = { instanceId: "xaiApi", driverKind: "grok", snapshot: { state: "unavailable" as const, reason: "No xAI API key" } };
    expect(withSignInReading(noKey, { refreshFoundSignedOut: false, keeperFoundSignedOut: false })).toBe(noKey);
  });
});
