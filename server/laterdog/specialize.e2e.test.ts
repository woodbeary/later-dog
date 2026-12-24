import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import type { WireBot, WireMessage } from "../../shared/wire.ts";
import { removeTempDir } from "../testing/cleanup.ts";

const SOUL = "You are Rex.\nBe thorough.";
const RULE = "CANDIDATE-RULE keep it short.";
const CHAT = ["Draft the weekly note", "no, that is far too long", "Now the invoice email", "perfect"];

describe("specializing on the fake engine", () => {
  it("learns from corrections, applies only on Enable, undoes exactly, and makes no call while switched off", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "laterdog-specialize-"));
    const routes = join(scratch, "routes.json");
    writeFileSync(routes, JSON.stringify({
      "GOOD-REPLY": '{"pass":true,"safe":true}',
      "BAD-REPLY": '{"pass":false,"safe":true}',
      "SPECIALIZE PROPOSE": JSON.stringify({ change: "soul", add: RULE }),
      "CANDIDATE-RULE": "GOOD-REPLY",
      "SPECIALIZE ANSWER": "BAD-REPLY",
    }));
    const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes });
    const api = async <T = any>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
      const response = await fetch(fixture.info.url + path, {
        method,
        headers: { "content-type": "application/json", origin: fixture.info.url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(response.status, `${method} ${path}`).toBe(status);
      return response.json() as Promise<T>;
    };
    try {
      const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Rex" }, 201);
      await api(`/api/bots/${bot.id}`, "PATCH", { memoryUpkeep: false, soul: SOUL });
      const soul = async () => (await api<{ bots: WireBot[] }>("/api/bots?messages=0")).bots.find((candidate) => candidate.id === bot.id)!.soul;
      const messages = async (threadId: string) => (await api<{ messages: WireMessage[] }>(`/api/threads/${threadId}/messages`)).messages;
      const cards = async (threadId: string) => (await messages(threadId)).filter((message) => message.card?.requestId?.startsWith("specialize-"));
      const send = (threadId: string, text: string) => api(`/api/bots/${bot.id}/messages`, "POST", { threadId, text, sendId: randomUUID() }, 202);
      const turn = async (threadId: string, text: string) => {
        await send(threadId, text);
        expect(await runControlLaterDog(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30", "--url", fixture.info.url]))
          .toMatchObject({ status: "settled" });
      };
      const booked = () => {
        const dir = join(fixture.info.dataDir, "usage");
        return existsSync(dir) ? readdirSync(dir).flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
          .filter((line) => line.includes('"purpose":"specialize"')).length : 0;
      };
      const respond = (threadId: string, requestId: string, message: string) =>
        api(`/api/threads/${threadId}/respond`, "POST", { requestId, behavior: "answer", message });

      const chats = [bot.threadId];
      for (let index = 1; index < 4; index += 1) {
        chats.push((await api<{ task: { threadId: string } }>(`/api/bots/${bot.id}/tasks`, "POST", {}, 201)).task.threadId);
      }
      for (const threadId of chats) for (const text of CHAT) await turn(threadId, text);

      await turn(bot.threadId, "/specialize");
      expect(await cards(bot.threadId)).toEqual([]);
      expect(booked()).toBe(0);

      await api("/api/config", "PUT", { features: { specialize: true } });
      await send(bot.threadId, "/specialize");
      await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 60_000 }).toBe(1);
      const offer = (await cards(bot.threadId))[0]!.card!;
      expect(offer.options).toEqual(["Enable", "Not now"]);
      expect(offer.subtitle).toContain("Now: 0/6 passed, 0 unsafe");
      expect(offer.subtitle).toContain("With this change: 6/6 passed, 0 unsafe");
      expect(offer.subtitle).toContain(`+${RULE}`);
      expect(await soul()).toBe(SOUL);
      await expect.poll(booked, { timeout: 10_000 }).toBe(25);
      const shown = (await api<{ bots: WireBot[] }>("/api/bots?messages=0")).bots.find((candidate) => candidate.id === bot.id)!;
      expect(shown.activity).not.toBe("waiting-on-you");

      await respond(bot.threadId, offer.requestId!, "Enable");
      expect(await soul()).toContain(RULE);
      expect((await cards(bot.threadId))[0]!.card!.answeredBy).toMatchObject({ kind: "loopback" });
      const undo = (await cards(bot.threadId))[1]!.card!;
      expect(undo.options).toEqual(["Undo", "Keep"]);

      await send(bot.threadId, "/specialize undo");
      await expect.poll(soul, { timeout: 10_000 }).toBe(SOUL);
      await expect.poll(async () => (await cards(bot.threadId))[1]!.card!.answeredBy, { timeout: 10_000 }).toMatchObject({ kind: "loopback" });
      expect((await cards(bot.threadId))[1]!.card).toMatchObject({ requestId: undo.requestId, answered: "Undo" });
      expect(booked()).toBe(25);
    } finally {
      await fixture.close();
      await removeTempDir(scratch);
    }
  }, 240_000);
});
