import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";

type Call = { pid: number; method: string; params: any };

it("summarizes a nearly full Codex chat while it is idle only with the switch on, with the engine's own compaction or else later.dog's fold", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-codex-idle-compact-"));
  const callsLog = join(scratch, "calls.log");
  const session = await launchVerificationServer({
    ...process.env,
    FAKE_CODEX_CALLS_LOG: callsLog,
    FAKE_CODEX_MODE: "resume",
    FAKE_CODEX_CONTEXT_TOKENS: "247839",
    FAKE_CODEX_IDLE_COMPACT_MS: "1500",
    LATERDOG_IDLE_COMPACT_AFTER_MS: "1000",
    LATERDOG_IDLE_COMPACT_TICK_MS: "1000",
  }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  try {
    const cli = async (...args: string[]) => await runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as any;
    const api = async (path: string, body?: unknown, method = "POST") =>
      await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
    const calls = () => existsSync(callsLog) ? readJsonLines<Call>(callsLog) : [];
    const called = (method: string) => calls().filter((call) => call.method === method);
    const chat = async (name: string) => {
      const bot = (await cli("new-bot", "--name", name)).bot;
      const thread = bot.activeTaskId;
      await api(`/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default" } }, "PATCH");
      const send = async (text: string) => {
        await cli("send", "--bot", bot.id, "--task", thread, "--text", text);
        expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");
      };
      const rows = async () => (await api(`/api/threads/${thread}/messages?limit=100`, undefined, "GET")).messages as any[];
      return { thread, send, rows };
    };
    const pastDue = () => new Promise((wake) => setTimeout(wake, 4_000));
    const summaries = (rows: any[]) => rows.filter((row) => row.kind === "compaction" || row.tool?.compaction === true);

    const native = await chat("Drawer");
    await native.send("FIRST: read the big log");
    await pastDue();
    expect(called("thread/compact/start")).toEqual([]);
    expect(summaries(await native.rows())).toEqual([]);

    await api("/api/config", { features: { codexIdleCompaction: true } }, "PATCH");
    await native.send("SECOND: and the rest of it");
    await expect.poll(() => called("thread/compact/start").length, { timeout: 30_000, interval: 250 }).toBe(1);
    await expect.poll(async () => summaries(await native.rows())[0]?.tool.ok, { timeout: 30_000, interval: 250 }).toBe(true);
    await native.send("THIRD: what did it say");

    const order = calls().filter((call) => call.method === "turn/start" || call.method === "thread/compact/start");
    expect(order.map((call) => call.method)).toEqual(["turn/start", "turn/start", "thread/compact/start", "turn/start"]);
    expect(order[1]!.pid).toBe(order[2]!.pid);
    expect(order[3]!.pid).toBe(order[2]!.pid);
    const nativeRows = await native.rows();
    expect(summaries(nativeRows)).toHaveLength(1);
    expect(summaries(nativeRows)[0].tool.output).toMatch(/Before: 247,839 tokens[\s\S]*After: 12,209 tokens/);
    const asked = nativeRows.findIndex((row) => row.role === "user" && row.text === "THIRD: what did it say");
    expect(nativeRows.indexOf(summaries(nativeRows)[0])).toBeLessThan(asked);
    expect(nativeRows.filter((row) => row.kind === "activity" && row.tool?.ok === false)).toEqual([]);

    await api("/api/config", { features: { codexIdleCompaction: false }, context: { harnessCompaction: false, autoCompact: true } }, "PATCH");
    const folded = await chat("Folder");
    await folded.send("ONE: note the first thing");
    await folded.send("TWO: note the second thing");
    await pastDue();
    expect(summaries(await folded.rows())).toEqual([]);

    await api("/api/config", { features: { codexIdleCompaction: true } }, "PATCH");
    await folded.send("THREE: note the third thing");
    await expect.poll(async () => summaries(await folded.rows()).length, { timeout: 30_000, interval: 250 }).toBe(1);
    const foldedRows = await folded.rows();
    expect(summaries(foldedRows)[0]).toMatchObject({ kind: "compaction", compaction: { by: "harness" } });
    const third = foldedRows.findIndex((row) => row.role === "user" && row.text === "THREE: note the third thing");
    const answered = foldedRows.findIndex((row, index) => index > third && row.role === "bot" && row.kind === "text");
    expect(foldedRows.indexOf(summaries(foldedRows)[0])).toBeGreaterThan(answered);
    expect(answered).toBeGreaterThan(third);
    expect(called("thread/compact/start")).toHaveLength(1);
  } finally {
    await session.close();
    await removeTempDir(scratch);
  }
}, 180_000);

it("stops an idle summary for a new message or for Stop, without a failed row, and books what it had spent", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "laterdog-codex-idle-stop-"));
  const callsLog = join(scratch, "calls.log");
  const session = await launchVerificationServer({
    ...process.env,
    FAKE_CODEX_CALLS_LOG: callsLog,
    FAKE_CODEX_MODE: "resume",
    FAKE_CODEX_CONTEXT_TOKENS: "247839",
    FAKE_CODEX_IDLE_COMPACT: "hang",
    FAKE_CODEX_IDLE_COMPACT_SPENDS: "1",
    LATERDOG_IDLE_COMPACT_AFTER_MS: "1000",
    LATERDOG_IDLE_COMPACT_TICK_MS: "1000",
  }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  try {
    const cli = async (...args: string[]) => await runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as any;
    const api = async (path: string, body?: unknown, method = "POST") =>
      await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
    const called = (method: string) => existsSync(callsLog) ? readJsonLines<Call>(callsLog).filter((call) => call.method === method) : [];
    await api("/api/config", { features: { codexIdleCompaction: true } }, "PATCH");

    const summarizing = async (name: string, requestsSoFar: number) => {
      const bot = (await cli("new-bot", "--name", name)).bot;
      const thread = bot.activeTaskId;
      await api(`/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "codex", model: "gpt-fake-default" } }, "PATCH");
      const send = async (text: string) => {
        await cli("send", "--bot", bot.id, "--task", thread, "--text", text);
      };
      const settled = async () => expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "40")).status).toBe("settled");
      const rows = async () => (await api(`/api/threads/${thread}/messages?limit=100`, undefined, "GET")).messages as any[];
      const summaries = async () => (await rows()).filter((row) => row.tool?.compaction === true);
      await send("FIRST: read the big log");
      await settled();
      await send("SECOND: and the rest of it");
      await settled();
      await expect.poll(() => called("thread/compact/start").length, { timeout: 30_000, interval: 250 }).toBe(requestsSoFar + 1);
      await expect.poll(async () => (await summaries()).length, { timeout: 10_000, interval: 250 }).toBe(1);
      return { bot, thread, send, settled, rows, summaries };
    };
    const skipped = { tool: { ok: true, summary: "Skipped compacting the conversation" } };
    const booked = async (thread: string) => (await (await fetch(`${session.info.url}/api/usage.csv`, { headers: { origin: session.info.url } })).text())
      .split("\n").filter((line) => line.includes(thread) && line.includes(",200,50,"));

    const written = await summarizing("Writer", 0);
    await written.send("THIRD: are you there");
    await written.settled();
    expect(called("turn/interrupt")).toHaveLength(1);
    expect(called("turn/start")).toHaveLength(3);
    expect((await written.summaries())[0]).toMatchObject(skipped);
    expect(await booked(written.thread)).toHaveLength(1);

    const stopped = await summarizing("Stopper", 1);
    await cli("interrupt", "--bot", stopped.bot.id, "--task", stopped.thread);
    await expect.poll(async () => (await stopped.summaries())[0], { timeout: 20_000, interval: 250 }).toMatchObject(skipped);
    await expect.poll(() => booked(stopped.thread), { timeout: 10_000, interval: 250 }).toHaveLength(1);
  } finally {
    await session.close();
    await removeTempDir(scratch);
  }
}, 180_000);
