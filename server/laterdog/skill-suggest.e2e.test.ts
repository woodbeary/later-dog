import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import type { WireBot, WireMessage } from "../../shared/wire.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { SKILL_SUGGEST_MARKER } from "./skill-suggest.ts";

const QUIET_MS = 1_000;
const ASKING = "skill suggestions: asking the writer";
const SKILL = "---\nname: weekly-report\ndescription: Files the weekly report the way it was done before.\n---\n\n1. Open the portal.\n2. Export the report.\n";
const LONG = JSON.stringify(Array.from({ length: 7 }, (_, index) => ({ name: "Bash", input: { command: `step ${index}` }, output: "ok" })));

async function fixtureWith(env: Record<string, string>) {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-skill-suggest-"));
  const routes = join(scratch, "routes.json");
  writeFileSync(routes, JSON.stringify({ [SKILL_SUGGEST_MARKER]: SKILL }));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, ...env });
  const api = async <T = any>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status, `${method} ${path}`).toBe(status);
    return response.json() as Promise<T>;
  };
  const control = (...args: string[]) => runControlLaterDog([...args, "--url", fixture.info.url]);
  const turn = async (bot: WireBot, text: string) => {
    await control("send", "--bot", bot.id, "--task", bot.threadId, "--text", text);
    expect(await control("wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
  };
  const newDog = async (name: string) => {
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name }, 201);
    await api(`/api/bots/${bot.id}`, "PATCH", { memoryUpkeep: false });
    return bot;
  };
  const messages = async (bot: WireBot) => (await api<{ messages: WireMessage[] }>(`/api/threads/${bot.threadId}/messages`)).messages;
  const cards = async (bot: WireBot) => (await messages(bot)).filter((message) => message.card?.skillRequest);
  const asked = () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter((line) => line.includes(ASKING)).length;
  const state = join(fixture.info.dataDir, "skill-suggest.json");
  const close = async () => {
    await fixture.close();
    await removeTempDir(scratch);
  };
  await api("/api/config", "PUT", { memory: { captureQuietMs: QUIET_MS } }).catch(async (error: unknown) => {
    await close();
    throw error;
  });
  return { api, turn, newDog, cards, messages, asked, state, close };
}

const afterQuiet = () => new Promise((resolve) => setTimeout(resolve, QUIET_MS * 4));
const respond = (card: WireMessage, behavior: "allow" | "deny") => ({
  threadId: card.card!.skillRequest!.threadId,
  requestId: card.card!.requestId,
  behavior,
  ...(behavior === "allow" ? { reviewedSha256: card.card!.skillRequest!.sha256 } : {}),
});

describe("skill suggestions on the fake engine", () => {
  it("offers one quiet card after a long chat, lists it on Enable and never brings back a denied name", async () => {
    const fixture = await fixtureWith({ FAKE_CLAUDE_TOOL_CALLS: LONG });
    const { api, turn, newDog, cards, asked } = fixture;
    try {
      const dog = await newDog("Sorter");
      await turn(dog, "Do the weekly report");
      await afterQuiet();
      expect(asked()).toBe(0);
      expect(await cards(dog)).toEqual([]);

      await api("/api/config", "PUT", { features: { skillSuggestions: true } });
      await turn(dog, "Do the weekly report again");
      await expect.poll(async () => (await cards(dog)).length, { timeout: 20_000 }).toBe(1);
      await turn(dog, "And once more");
      await afterQuiet();
      const [card] = await cards(dog);
      expect(await cards(dog)).toHaveLength(1);
      expect(asked()).toBe(1);
      expect(card!.card).toMatchObject({ options: ["Enable", "Deny"], skillRequest: { name: "weekly-report", suggested: true } });
      expect(card!.card!.answered).toBeUndefined();
      expect((await api(`/api/bots/${dog.id}/skills`)).skills).toEqual([]);
      const shown = (await api<{ bots: WireBot[] }>("/api/bots?messages=0")).bots.find((bot) => bot.id === dog.id)!;
      expect(shown.activity).not.toBe("waiting-on-you");
      expect(shown.tasks?.find((task) => task.threadId === dog.threadId)?.work?.kind).not.toBe("needs-you");

      await api(`/api/bots/${dog.id}/respond`, "POST", respond(card!, "allow"));
      expect((await api(`/api/bots/${dog.id}/skills`)).skills).toMatchObject([{ name: "weekly-report", enabled: true }]);

      const other = await newDog("Filer");
      await turn(other, "Do the weekly report");
      await expect.poll(async () => (await cards(other)).length, { timeout: 20_000 }).toBe(1);
      await api(`/api/bots/${other.id}/respond`, "POST", respond((await cards(other))[0]!, "deny"));
      const kept = JSON.parse(readFileSync(fixture.state, "utf8"));
      expect(kept.bots[other.id].denied).toEqual(["weekly-report"]);
      kept.bots[other.id].askedAt = 0;
      writeFileSync(fixture.state, JSON.stringify(kept));
      await turn(other, "Do the weekly report once more");
      await expect.poll(asked, { timeout: 20_000 }).toBe(3);
      await afterQuiet();
      expect(await cards(other)).toHaveLength(1);
      expect((await api(`/api/bots/${other.id}/skills`)).skills).toEqual([]);
    } finally {
      await fixture.close();
    }
  }, 180_000);

  it("makes no model call for a short chat with the switch on", async () => {
    const fixture = await fixtureWith({});
    try {
      await fixture.api("/api/config", "PUT", { features: { skillSuggestions: true } });
      const dog = await fixture.newDog("Quick");
      await fixture.turn(dog, "Say hello");
      await afterQuiet();
      expect(fixture.asked()).toBe(0);
      expect(await fixture.cards(dog)).toEqual([]);
    } finally {
      await fixture.close();
    }
  }, 90_000);
});
