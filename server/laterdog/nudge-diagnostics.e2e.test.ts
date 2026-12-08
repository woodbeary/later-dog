import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";

const REPLIES = [
  "The battle tested checks ran: 146 of 300 passed.",
  "Nothing else is running.",
  "The other 154 passed too.",
  "That is all of it.",
];

it.skipIf(process.platform === "win32")("records the person's well? and continue as nudges, counted by dog, and never a send from local tools", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-nudge-"));
  const fixture = await launchVerificationServer({
    FAKE_CLAUDE_MODE: "happy",
    FAKE_CLAUDE_REPLIES: JSON.stringify(REPLIES),
    FAKE_CLAUDE_REPLY_STATE: join(scratch, "reply-state"),
  });
  const { url } = fixture.info;
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, {
      method,
      headers: { "content-type": "application/json", origin: url, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const control = (...args: string[]) => runControlLaterDog([...args, "--url", url]) as Promise<any>;
  try {
    const { bot } = await control("new-bot", "--name", "Heloc");
    const thread = bot.activeTaskId as string;
    const opened = await api("POST", "/api/auth/pairing", { label: "Phone fixture", scopes: ["client", "admin"] });
    const phone = (await api("POST", "/api/auth/pair", { code: opened.body.code })).body.token as string;
    const idle = () => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
      .find((entry: { id: string }) => entry.id === bot.id)?.busy, { timeout: 30_000, interval: 200 }).toBe(false);
    const replies = async () => (await api("GET", `/api/threads/${thread}/messages?limit=200`)).body.messages
      .filter((message: { role: string; kind: string }) => message.role === "bot" && message.kind === "text").length;
    const answered = async (count: number) => {
      await expect.poll(replies, { timeout: 30_000, interval: 200 }).toBe(count);
      await idle();
    };
    const fromPhone = async (text: string, count: number) => {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: thread }, { authorization: `Bearer ${phone}` })).status).toBe(202);
      await answered(count);
    };
    const nudges = async () => {
      const read = await api("GET", "/api/diagnostics?kind=nudge&since=1h", undefined, { authorization: `Bearer ${phone}` });
      expect(read.status).toBe(200);
      return read.body.entries as Array<{ kind: string; botId?: string; threadId?: string; fields?: Record<string, unknown> }>;
    };

    await fromPhone("Run the battle tested checks", 1);
    expect(await nudges()).toEqual([]);

    await fromPhone("well?", 2);
    await fromPhone("continue", 3);
    await control("send", "--bot", bot.id, "--task", thread, "--text", "well?");
    await answered(4);

    await expect.poll(async () => (await nudges()).length, { timeout: 10_000 }).toBe(2);
    const [carryOn, status] = await nudges();
    expect(status).toMatchObject({ kind: "nudge", botId: bot.id, threadId: thread, fields: { ask: "status", words: "well?", dogAsked: false, turnRunning: false, helpersRunning: 0 } });
    expect(carryOn).toMatchObject({ kind: "nudge", botId: bot.id, threadId: thread, fields: { ask: "continue", words: "continue", turnRunning: false } });
    for (const entry of [status, carryOn]) {
      expect(typeof entry!.fields!.quietMs).toBe("number");
      expect(typeof entry!.fields!.sinceAskMs).toBe("number");
    }
  } finally {
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
