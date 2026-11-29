import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog, verificationServerEnvironment } from "../scripts/control-laterdog.ts";
import { request } from "../scripts/mcp-server.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { botsSaved } from "./testing/saved-bots.ts";

async function fixture(test: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, hang = false, fakeEnv: NodeJS.ProcessEnv = {}) {
  const f = await setup(hang, fakeEnv);
  try { await test(f); } finally { await f.close(); }
}

async function setup(hang: boolean, fakeEnv: NodeJS.ProcessEnv) {
  const env = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.270", ...fakeEnv, ...(hang ? { FAKE_CLAUDE_TEXT_HANG: "1" } : {}) };
  const session = await launchVerificationServer(env, undefined, undefined, undefined, undefined, { scripted: true });
  let ready = false;
  try {
    let restarted: ChildProcess | undefined;
    const evidence: unknown[] = [];
    const api = async (path: string, body?: unknown, method = "POST") => {
      const result = await request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as any;
      evidence.push({ path, method: body === undefined ? "GET" : method, body, result });
      return result;
    };
    const cli = async (...args: string[]) => {
      const result = await runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as any;
      evidence.push({ command: args, result });
      return result;
    };
    const bot = (await cli("new-bot", "--name", "Context probe")).bot;
    const thread = bot.activeTaskId;
    const plan = join(session.info.dataDir, "room-plan.json");
    writeFileSync(plan, JSON.stringify({ [bot.id]: { reply: "Acknowledged" } }));
    const messages = async () => (await api(`/api/threads/${thread}/messages`)).messages as any[];
    const task = async () => {
      await botsSaved(session.info.dataDir);
      return JSON.parse(readFileSync(join(session.info.dataDir, "bots.json"), "utf8"))
        .find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread);
    };
    const idle = () => expect.poll(async () => (await api("/api/bots?messages=0")).bots
      .find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === thread).busy, { timeout: 15_000 }).toBe(false);
    const send = async (text: string) => {
      await cli("send", "--bot", bot.id, "--task", thread, "--text", text);
      expect((await cli("wait", "--bot", bot.id, "--task", thread, "--timeout", "30")).status).toBe("settled");
    };
    const turns = () => existsSync(`${plan}.evidence.jsonl`) ? readFileSync(`${plan}.evidence.jsonl`, "utf8")
      .trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    ready = true;
    return { session, api, cli, bot, thread, messages, task, idle, send, turns,
      compact: () => api(`/api/bots/${bot.id}/compact`, { threadId: thread }),
      restart: async (beforeLaunch?: () => void) => {
        await waitForExit(restarted ?? session.child, { signal: "SIGTERM" });
        beforeLaunch?.();
        const log = openSync(session.info.logPath, "a", 0o600);
        restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
          cwd: process.cwd(), env: verificationServerEnvironment(env, session.info.dataDir, Number(new URL(session.info.url).port)), stdio: ["ignore", log, log],
        });
        closeSync(log);
        await expect.poll(async () => {
          try { return (await fetch(`${session.info.url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
        }, { timeout: 20_000 }).toBe(true);
      },
      close: async () => {
        try {
          if (restarted) await waitForExit(restarted, { signal: "SIGTERM" });
          writeFileSync(`${session.info.logPath}.context.json`, JSON.stringify(evidence, null, 2), { mode: 0o600 });
          console.info(`Context evidence: ${session.info.logPath}.context.json`);
        } finally { await session.close(); }
      },
    };
  } finally { if (!ready) await session.close(); }
}

it("serves the plain compaction line for a legacy row in both a snapshot and an earlier page", () => fixture(async f => {
  const { task } = await f.api(`/api/bots/${f.bot.id}/tasks`, { title: "Legacy transcript" });
  await f.api(`/api/bots/${f.bot.id}/tasks/${task.threadId}`, {});
  const old = { id: "fold", at: 1, parentId: null, role: "bot", kind: "compaction",
    compaction: { summary: "Old model summary\nPrivate context for the next turn", by: "harness", firstKeptId: "", foldedThroughId: "", tokensBefore: 1000 } };
  const next = { id: "next", at: 2, parentId: old.id, role: "user", kind: "text", text: "Continue" };
  await f.restart(() => writeFileSync(join(f.session.info.dataDir, `messages-${task.threadId}.json`), JSON.stringify({
    messages: [old, next], activeLeafId: next.id,
  })));
  const snapshot = (await f.api("/api/bots")).bots.find((bot: { id: string }) => bot.id === f.bot.id);
  expect(snapshot.messages.map((row: { id: string }) => row.id)).toEqual([old.id, next.id]);
  const earlier = await f.api(`/api/threads/${task.threadId}/messages?limit=1&before=${next.id}`);
  expect(earlier.messages).toHaveLength(1);
  for (const row of [snapshot.messages[0], earlier.messages[0]]) {
    expect(row.id).toBe(old.id);
    expect(row.compaction.summary).toBe("Earlier messages in this chat were summarized.");
  }
}), 60_000);

it.each([1_000_000, 200_000])("persists and serves the native Fable context window %i", (window) => fixture(async f => {
  await f.api(`/api/bots/${f.bot.id}/tasks/${f.thread}`, {
    modelSelection: { instanceId: "claude", model: "claude-fable-5-2" },
  }, "PATCH");
  await f.send("Report the fixture context");
  expect((await f.task()).usage.context).toMatchObject({ tokens: 244_210, window, windowSource: "provider" });
  await f.restart();
  const bots = (await f.api("/api/bots?messages=0")).bots;
  expect(bots.find((bot: any) => bot.id === f.bot.id).tasks.find((task: any) => task.threadId === f.thread).usage.context)
    .toMatchObject({ tokens: 244_210, window, windowSource: "provider" });
}, false, { FAKE_CLAUDE_CONTEXT_TOKENS: "244210", FAKE_CLAUDE_CONTEXT_WINDOW: String(window), FAKE_CLAUDE_VERSION: "2.1.316" }), 90_000);

it("does not fold an older chat at a saved 200K window when its model holds more", () => fixture(async f => {
  await f.api(`/api/bots/${f.bot.id}/tasks/${f.thread}`, { modelSelection: { instanceId: "claude", model: "claude-fable-5-2" } }, "PATCH");
  await f.send("FIRST_EXCHANGE historical request");
  await f.send("SECOND_EXCHANGE keep verbatim");
  await f.send("THIRD_EXCHANGE keep verbatim");
  expect((await f.task()).lastContextModel).toBe("claude:claude-fable-5-2");
  await f.restart(() => {
    const file = join(f.session.info.dataDir, "bots.json");
    const bots = JSON.parse(readFileSync(file, "utf8"));
    const task = bots.find((b: any) => b.id === f.bot.id).tasks.find((t: any) => t.threadId === f.thread);
    task.usage.context = { tokens: 202_712, window: 200_000 };
    writeFileSync(file, JSON.stringify(bots));
  });
  const shown = (await f.api("/api/bots?messages=0")).bots.find((b: any) => b.id === f.bot.id).tasks.find((t: any) => t.threadId === f.thread);
  expect(shown.usage.context).toMatchObject({ tokens: 202_712, window: 1_000_000 });
  await f.send("INCOMING next request");
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(0);
}, false, { FAKE_CLAUDE_CONTEXT_TOKENS: "202712", FAKE_CLAUDE_VERSION: "2.1.316" }), 90_000);

it("compacts durably, keeps corrections and starts a fresh native session without deleting any chats", () => fixture(async f => {
  await f.send("OLDER_REQUEST use port 9000");
  await f.send("CORRECTION use port 9001 instead; cancel the earlier request");
  const before = await f.messages();
  const previousRequest = before.findLast(message => message.role === "user");
  expect(previousRequest.requestPending).toBe(false);
  const oldSession = (await f.task()).resumeCursors.claude;
  const turnsBefore = f.turns().length;
  const sibling = (await f.cli("new-bot", "--name", "Separate context")).bot;
  await expect(f.api(`/api/bots/${sibling.id}/compact`, { threadId: f.thread })).rejects.toThrow(/no such task/);
  await f.compact();
  await f.idle();
  const after = await f.messages();
  const record = after.at(-1);
  expect(after.slice(0, before.length)).toEqual(before.map(message =>
    message.id === previousRequest.id ? { ...message, requestPending: true, requestCancelled: true } : message));
  expect(record.kind).toBe("compaction");
  expect(record.compaction.summary).toBe("Earlier messages were summarized, as you asked.");
  expect(record.compaction.context).toContain("CORRECTION");
  expect(Buffer.byteLength(record.compaction.context)).toBeLessThanOrEqual(6_000);
  expect(record.compaction.by).toBe("person");
  expect(f.turns()).toHaveLength(turnsBefore);
  await f.compact();
  await f.idle();
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(1);
  await f.restart();
  await f.send("What port did we settle on?");
  const next = f.turns().at(-1);
  expect(next.resumed).toBe(false);
  expect(String(next.prompt.message.content)).toContain("Earlier conversation summary");
  expect(String(next.prompt.message.content)).toContain("CORRECTION");
  expect((await f.task()).resumeCursors.claude).not.toBe(oldSession);
  expect((await f.task()).appliedCompactionId).toBe(record.id);
  const compactedSession = (await f.task()).resumeCursors.claude;
  await f.send("Continue with the corrected port");
  expect((await f.task()).resumeCursors.claude).toBe(compactedSession);
  expect(String(f.turns().at(-1).prompt.message.content)).not.toContain("Earlier conversation summary");
  const original = before.find(m => m.text === "OLDER_REQUEST use port 9000");
  await f.cli("edit", "--bot", f.bot.id, "--task", f.thread, "--message", original.id, "--text", "NEW_BRANCH only port 9100");
  await f.idle();
  expect(f.turns().at(-1).resumed).toBe(false);
  expect(String(f.turns().at(-1).prompt.message.content)).not.toContain("CORRECTION");
  expect((await f.messages()).some(m => m.id === record.id)).toBe(true);
}), 90_000);

it("automatically folds old exchanges while keeping the two latest and the incoming request", () => fixture(async f => {
  await f.api("/api/config", { context: { compactAt: 1, harnessCompaction: false } }, "PATCH");
  await f.send("FIRST_EXCHANGE historical request");
  await f.send("SECOND_EXCHANGE keep verbatim");
  await f.send("THIRD_EXCHANGE correction -5 != 5");
  await f.send("INCOMING do not summarize this request");
  const records = (await f.messages()).filter(m => m.kind === "compaction");
  expect(records).toHaveLength(1);
  expect(records[0].compaction.by).toBe("harness");
  expect(records[0].compaction.summary).toBe("This chat grew long, so its earlier messages were summarized.");
  expect(records[0].compaction.context).not.toContain("INCOMING");
  const prompt = String(f.turns().at(-1).prompt.message.content);
  expect(prompt).toContain("SECOND_EXCHANGE keep verbatim");
  expect(prompt).toContain("THIRD_EXCHANGE correction -5 != 5");
  expect(prompt).toContain("INCOMING do not summarize this request");
  expect(f.turns().at(-1).resumed).toBe(false);
}), 70_000);

it("Stop cancels a stalled summary without writing a late record or starting an agent", () => fixture(async f => {
  await f.send("Keep this original chat intact");
  const before = await f.messages();
  const previousRequest = before.findLast(message => message.role === "user");
  expect(previousRequest.requestPending).toBe(false);
  const count = f.turns().length;
  await f.compact();
  await expect.poll(() => {
    const dump = JSON.parse(readFileSync(f.session.fixtureDumpPath, "utf8"));
    return typeof dump.prompt === "string" && dump.prompt.includes("The material is over. Your task: write a summary");
  }).toBe(true);
  await expect(f.compact()).rejects.toThrow(/already working/);
  await f.cli("interrupt", "--bot", f.bot.id, "--task", f.thread);
  await f.idle();
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(0);
  expect((await f.messages()).slice(0, before.length)).toEqual(before.map(message =>
    message.id === previousRequest.id ? { ...message, requestPending: true, requestCancelled: true } : message));
  expect(f.turns()).toHaveLength(count);
  await f.send("Continue without a summary");
  expect(f.turns()).toHaveLength(count + 1);
}, true), 60_000);

it.each([
  { native: undefined, version: "2.1.270", tokens: 190_000, compactions: 1, window: "200000" },
  { native: undefined, version: "2.1.316", tokens: 190_000, compactions: 0, window: "280000" },
  { native: "100000", version: "2.1.270", tokens: 95_000, compactions: 1, window: "100000" },
  { native: "off", version: "2.1.270", tokens: 190_000, compactions: 0, window: undefined },
  { native: "auto", version: "2.1.270", tokens: 190_000, compactions: 0, window: "auto" },
])("with harness compaction off, respects the selected account's native compaction setting ($native on Claude $version)", ({ native, version, tokens, compactions, window }) => fixture(async f => {
  await f.api("/api/config", { context: { harnessCompaction: false } }, "PATCH");
  if (native !== undefined) {
    await f.restart(() => {
      const path = join(f.session.info.dataDir, "config.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.instances.claude.environment.LATERDOG_CLAUDE_AUTOCOMPACT = native;
      writeFileSync(path, JSON.stringify(config));
    });
  }
  await f.api(`/api/bots/${f.bot.id}/tasks/${f.thread}`, {
    modelSelection: { instanceId: "claude", model: "claude-sonnet-4-6[1m]" },
  }, "PATCH");
  for (const text of ["FIRST historical request", "SECOND keep recent", "THIRD correction", "INCOMING follow-up"]) await f.send(text);
  expect((await f.task()).usage.context).toMatchObject({ tokens, window: 1_000_000 });
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(compactions);
  const launch = JSON.parse(readFileSync(f.session.fixtureDumpPath, "utf8"));
  if (window === undefined) expect(launch.argv).not.toContain("--autocompact");
  else expect(launch.argv[launch.argv.indexOf("--autocompact") + 1]).toBe(window);
  if (compactions) {
    await f.send("NEXT keep the native headroom after the first fold");
    expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(2);
    expect(f.turns().at(-1).resumed).toBe(false);
  }
}, false, { FAKE_CLAUDE_CONTEXT_TOKENS: String(tokens), FAKE_CLAUDE_VERSION: version }), 90_000);

it.each([
  { settings: { autoCompactEnabled: false }, compactions: 1 },
  { settings: undefined, compactions: 0 },
])("after a restart, reads the chat's own work folder to see whether the engine compacts (settings $settings)", ({ settings, compactions }) => fixture(async f => {
  await f.api("/api/config", { context: { compactAt: 1 } }, "PATCH");
  for (const text of ["FIRST historical request", "SECOND keep recent", "THIRD correction"]) await f.send(text);
  expect((await f.messages()).filter(m => m.kind === "compaction")).toHaveLength(0);
  const folder = (await f.task()).cwd;
  expect(typeof folder).toBe("string");
  if (settings) {
    mkdirSync(join(folder, ".claude"), { recursive: true });
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify(settings));
  }
  await f.restart();
  await f.send("INCOMING do not summarize this request");
  const records = (await f.messages()).filter(m => m.kind === "compaction");
  expect(records).toHaveLength(compactions);
  if (compactions) expect(records[0].compaction.by).toBe("harness");
}, false, { FAKE_CLAUDE_VERSION: "2.1.316" }), 120_000);
