import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";

it("after two failed rebuilds, offers to start fresh from a summary instead of a plain failure, and the fresh start carries the request on", async () => {
  const session = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_OVERFLOW_UNTIL_FRESH: "1",
    FAKE_CLAUDE_API_ERROR: "API Error: 400 prompt is too long: 1000412 tokens > 1000000 maximum" });
  try {
    const cli = async (...args: string[]) => await runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as any;
    const api = async (path: string, body?: unknown, method = "POST") =>
      await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
    const bot = (await cli("new-bot", "--name", "Big reader")).bot;
    const thread = bot.activeTaskId;
    await api(`/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6" } }, "PATCH");
    const rows = async () => (await api(`/api/threads/${thread}/messages?limit=200`, undefined, "GET")).messages as any[];
    await cli("send", "--bot", bot.id, "--task", thread, "--text", "Read the whole archive and tell me the last line");

    await expect.poll(async () => (await rows()).find((m) => m.tool?.startFresh), { timeout: 90_000, interval: 500 }).toBeTruthy();
    expect(["settled", "failed"]).toContain((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status);
    const before = await rows();
    const card = before.find((m) => m.tool?.startFresh);
    const ask = before.find((m) => m.role === "user");
    expect(card.tool).toMatchObject({ ok: false, name: expect.stringMatching(/^error: This chat outgrew the model's context, even after it was summarized twice/),
      startFresh: { requestMessageId: ask.id }, detail: expect.stringMatching(/prompt is too long/) });
    expect(before.filter((m) => m.kind === "activity" && m.tool?.ok === false)).toHaveLength(1);
    expect(before.filter((m) => m.kind === "activity" && /summarized it and carried on/.test(m.tool?.name ?? ""))).toHaveLength(2);

    expect((await api(`/api/bots/${bot.id}/start-fresh`, { threadId: thread, messageId: ask.id }).catch((error: Error) => error.message))).toMatch(/nothing to start fresh/);
    expect(await api(`/api/bots/${bot.id}/start-fresh`, { threadId: thread, messageId: card.id })).toEqual({ ok: true, threadId: thread });
    await expect.poll(async () => (await rows()).some((m) => m.role === "bot" && m.kind === "text" && m.turnSucceeded === true), { timeout: 60_000, interval: 500 }).toBe(true);
    expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");
    const after = await rows();
    expect(after.find((m) => m.id === card.id).tool).toEqual({ name: "recovery: Starting fresh from a summary of this chat.", ok: true });
    expect(after.filter((m) => m.kind === "compaction")).toHaveLength(1);
    expect(after.filter((m) => m.role === "user")).toHaveLength(1);
    const reply = after.findLast((m) => m.role === "bot" && m.kind === "text");
    expect(reply.requestMessageId).toBe(ask.id);
    expect(after.filter((m) => m.kind === "activity" && m.tool?.ok === false)).toEqual([]);
    expect((await api(`/api/bots/${bot.id}/start-fresh`, { threadId: thread, messageId: card.id }).catch((error: Error) => error.message))).toMatch(/nothing to start fresh/);
  } finally {
    await session.close();
  }
}, 180_000);
