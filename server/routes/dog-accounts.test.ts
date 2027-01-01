import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { BatteryAccount } from "../laterdog/account-battery.ts";
import { type AccountUsageInput } from "../laterdog/account-usage.ts";
import type { BotRecord } from "../store.ts";
import { createDogAccountsRoute, DOG_ACCOUNTS_PATH, matchDogs } from "./dog-accounts.ts";
import { dispatchInternalRoutes } from "./internal.ts";

const NOW = Date.parse("2026-11-07T18:00:00Z");
const account = (instanceId: string, email: string, extra: Partial<BatteryAccount> = {}): BatteryAccount => ({
  instanceId, driverKind: "claudeAgent", displayName: "Claude", email, enabled: true, eligible: true, signedIn: true,
  models: ["claude-opus-5-5"], ...extra,
});
const ACCOUNTS = [account("claude", "abel@example.com"), account("claude-daniel", "daniel@example.com"), account("claude-avery", "avery@example.com")];
const window = (usedPercent: number) => ({ available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: "2026-11-07T20:00:00Z" });
const row = (id: string, session: number, weekly: number) => ({ id, name: "Claude", plan: "max", ok: true, fiveHour: window(session), weekly: window(weekly) }) as never;
const USAGE: AccountUsageInput[] = [
  { account: ACCOUNTS[0]!, row: row("claude", 99, 80), rest: undefined },
  { account: ACCOUNTS[1]!, row: row("claude-daniel", 30, 40), rest: undefined },
  { account: ACCOUNTS[2]!, row: row("claude-avery", 20, 10), rest: undefined },
];
const dog = (id: string, name: string, instanceId: string): BotRecord => ({ id, name, threadId: `${id}-chat`, modelSelection: { instanceId, model: "claude-opus-5-5" } }) as BotRecord;
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.closeAllConnections(); server.close(done); })));
});

async function serve(sender: BotRecord, owner = true) {
  const dogs = [dog("clover", "Clover", "claude-avery"), dog("task", "task", "claude"), dog("nextdoor", "nextdoor", "claude"), dog("olivia", "olivia site", "claude-daniel")];
  const assigned: string[] = [];
  const route = createDogAccountsRoute({
    active: () => true,
    ownerActing: () => owner,
    mainBotId: () => "clover",
    dogs: () => dogs,
    accounts: () => ACCOUNTS,
    usage: () => USAGE,
    refresh: async () => undefined,
    runsOn: (bot) => (bot.id === "nextdoor" ? "claude-avery" : undefined),
    busy: (bot) => bot.id === "task",
    assign: (bot, to) => {
      assigned.push(`${bot.id}->${to.instanceId}`);
      const index = dogs.indexOf(bot);
      dogs[index] = { ...bot, modelSelection: { ...bot.modelSelection, instanceId: to.instanceId }, accountPinned: true };
      return { ok: true };
    },
    timeZone: () => "America/Los_Angeles",
    now: () => NOW,
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await dispatchInternalRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", json, sender, threadId: `${sender.id}-chat`, capability: {}, readBody: () => readBody(req) })) return;
    json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${DOG_ACCOUNTS_PATH}`;
  const call = async (body?: unknown) => {
    const answer = await fetch(base, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: answer.status, body: await answer.json() as { text?: string; error?: string; moved?: string[] } };
  };
  return { call, assigned, dogs };
}

describe("the main dog sees and assigns every dog's account", () => {
  it("shows every dog's account, where it runs now, and each account's session and weekly usage", async () => {
    const { call } = await serve(dog("clover", "Clover", "claude-avery"));
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.text).toContain("- daniel [id: claude-daniel, Claude]: ready; 5-hour 30% used");
    expect(body.text).toContain("7-day 40% used");
    expect(body.text).toContain("- task [id: task, working]: abel");
    expect(body.text).toContain("- nextdoor [id: nextdoor]: abel, running on avery for now");
    expect(body.text).toContain("- Clover [id: clover, main dog]: avery");
  });

  it("puts task and nextdoor on daniel, pinned, and shows them there", async () => {
    const { call, assigned } = await serve(dog("clover", "Clover", "claude-avery"));
    const { status, body } = await call({ dogs: ["task", "nextdoor"], account: "daniel" });
    expect(status).toBe(200);
    expect(assigned).toEqual(["task->claude-daniel", "nextdoor->claude-daniel"]);
    expect(body.moved).toEqual(["task", "nextdoor"]);
    expect(body.text).toMatch(/^Put task, nextdoor on daniel, pinned\./);
    expect(body.text).toContain("- task [id: task, pinned, working]: daniel");
  });

  it("names a dog or account it can't find instead of guessing", async () => {
    const { call, assigned } = await serve(dog("clover", "Clover", "claude-avery"));
    expect((await call({ dogs: ["nobody"], account: "daniel" })).body.text).toContain('No dog called "nobody".');
    expect((await call({ dogs: ["task"], account: "bob" })).status).toBe(404);
    expect(assigned).toEqual([]);
    expect(matchDogs(["olivia"], [dog("olivia", "olivia site", "claude")]).found.map((each) => each.id)).toEqual(["olivia"]);
  });

  it("lets any of the owner's dogs put another dog on an account, so a broken dog is fixed instead of duplicated", async () => {
    const { call, assigned } = await serve(dog("task", "task", "claude"));
    const { status, body } = await call({ dogs: ["olivia site"], account: "daniel" });
    expect(status).toBe(200);
    expect(assigned).toEqual(["olivia->claude-daniel"]);
    expect(body.text).toMatch(/^Put olivia site on daniel, pinned\./);
  });

  it("refuses a dog that isn't working for the owner in the owner's home", async () => {
    const { call, assigned } = await serve(dog("task", "task", "claude"), false);
    expect((await call()).status).toBe(403);
    expect((await call({ dogs: ["nextdoor"], account: "daniel" })).status).toBe(403);
    expect(assigned).toEqual([]);
  });

  it("includes a structured error reason on 409 when no dog was moved", async () => {
    const dogs = [dog("loopie", "Loopie", "claude")];
    const route = createDogAccountsRoute({
      active: () => true,
      ownerActing: () => true,
      mainBotId: () => "loopie",
      dogs: () => dogs,
      accounts: () => ACCOUNTS,
      usage: () => USAGE,
      refresh: async () => undefined,
      runsOn: () => undefined,
      busy: () => false,
      assign: () => ({ ok: false, error: "the change is waiting for the owner's confirmation" }),
      timeZone: () => "America/Los_Angeles",
      now: () => NOW,
    });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (await dispatchInternalRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", json, sender: dogs[0]!, threadId: "loopie-chat", capability: {}, readBody: () => readBody(req) })) return;
      json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${DOG_ACCOUNTS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dogs: ["Loopie"], account: "daniel" }),
    });
    const body = await answer.json() as { error?: string; problems?: string[]; text?: string; moved?: string[] };
    expect(answer.status).toBe(409);
    expect(body.moved).toEqual([]);
    expect(body.error).toContain("Loopie stays where it is: the change is waiting for the owner's confirmation");
    expect(body.problems).toEqual(["Loopie stays where it is: the change is waiting for the owner's confirmation"]);
    expect(body.text).toContain("Loopie stays where it is: the change is waiting for the owner's confirmation");
  });
});

describe("dogs know nothing about usage", () => {
  it("builds no account or usage section into any dog's instructions", () => {
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index).not.toMatch(/id: "account"/);
    expect(index).not.toContain("accountPromptFor");
    expect(index).not.toContain("accountTurnPrompt");
  });

  it("offers usage only through the tool, for when the person asks", () => {
    const catalog = readFileSync(new URL("../drivers/agents-catalog.ts", import.meta.url), "utf8");
    expect(catalog).not.toContain("Check before heavy runs or near a limit");
    expect(catalog).toContain("Use it only when the person asks about usage or accounts");
    expect(catalog).not.toMatch(/runs your own CLI work \(tests, scripts\) on the roomiest/);
  });
});
