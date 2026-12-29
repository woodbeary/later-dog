import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { leasePortBlock } from "../testing/ports.ts";
import { openSse } from "../testing/sse.ts";

const SERVER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const TESTING_DIR = join(SERVER_DIR, "testing");
const HELPER_LABEL = "Sort the scanned albums";
const OPENING = "Starting on the photo archive now.";
const REPORT = "Your photo archive is sorted: 1,200 pictures filed, and 3 possible duplicates are left for you to check.";
const PROGRESS = ["The first 400 pictures are filed.", "800 pictures are filed now."];
const ROOM = "Which day is the rehearsal room free?";
const CHAIRS = "How many folding chairs are in the store room?";
const BAKERY = "What time does the bakery open on Saturday?";
const ANSWERS: Record<string, string> = {
  [ROOM]: "The rehearsal room is free on Thursday.",
  [CHAIRS]: "There are 42 folding chairs in the store room.",
  [BAKERY]: "The bakery opens at seven on Saturday.",
};
const RESUMED = "Your downstream room requests have settled.";
const UNANSWERED = "has had no answer yet";
const LONG_TASK = "Sort my whole photo archive.";
const PERSON_ASIDE = "How is it going so far?";
const WITHDRAWAL = "Never mind the folding chairs, we do not need that count any more.";
const ENGINE_FAULT = "The disk of this computer is read-only, so nothing more could be written.";

const SCRIPTED_ENGINE = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const after = (flag) => { const at = argv.indexOf(flag); return at === -1 ? undefined : argv[at + 1]; };
const testing = (file) => pathToFileURL(join(process.env.SCRIPTED_TESTING_DIR, file)).href;

if (after("--input-format") !== "stream-json") {
  await import(testing("fake-claude-cli.ts"));
} else {
  const { callDogTool } = await import(testing("fake-claude-asks.ts"));
  const dir = process.env.SCRIPTED_DIR;
  const answers = Object.entries(JSON.parse(process.env.SCRIPTED_ANSWERS));
  const agents = Object.values(JSON.parse(readFileSync(after("--mcp-config"), "utf8")).mcpServers).find((server) => server.env?.LATERDOG_BOT_ID);
  const sessionId = after("--resume") ?? after("--session-id") ?? "scripted-" + process.pid;
  const model = after("--model") ?? "claude-fake";
  let serial = 0;
  const out = (event) => process.stdout.write(JSON.stringify(event) + "\n");
  const log = (file, value) => appendFileSync(join(dir, file), JSON.stringify(value) + "\n");
  const textOf = (line) => {
    const content = line?.message?.content;
    if (typeof content === "string") return content;
    return Array.isArray(content) ? content.filter((block) => block.type === "text").map((block) => block.text).join(" ") : "";
  };
  const init = () => out({ type: "system", subtype: "init", session_id: sessionId, model, permissionMode: after("--permission-mode") ?? "default", tools: ["Bash", "Read", "Agent"] });
  const replay = (line) => {
    if (argv.includes("--replay-user-messages")) out({ type: "user", message: line.message, uuid: line.uuid ?? "scripted-replay-" + ++serial, session_id: sessionId, parent_tool_use_id: null, isReplay: true });
  };
  const assistant = (content) => {
    serial += 1;
    out({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, uuid: "scripted-" + serial, message: { id: "scripted-message-" + serial, role: "assistant", model, content, usage: { input_tokens: 40, output_tokens: 8 } } });
  };
  const say = (text) => assistant([{ type: "text", text }]);
  const result = (text, extra) => out({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: text, session_id: sessionId, num_turns: 1, total_cost_usd: 0.001, usage: { input_tokens: 40, output_tokens: 8 }, ...extra });

  let taken = 0;
  let performing = false;
  let finished = false;
  const perform = async (command) => {
    if (command.op === "say") say(command.text);
    if (command.op === "send") log("sent.jsonl", { answer: await callDogTool(agents, "send_message", { text: command.text }) });
    if (command.op === "endRound") result("");
    if (command.op === "fail") {
      finished = true;
      out({ type: "system", subtype: "task_updated", task_id: "scripted-helper-task", session_id: sessionId, patch: { status: "completed" } });
      out({ type: "result", subtype: "error_during_execution", is_error: true, errors: [command.text], session_id: sessionId, num_turns: 1, total_cost_usd: 0.001, usage: { input_tokens: 40, output_tokens: 8 } });
    }
    if (command.op === "finish") {
      finished = true;
      out({ type: "system", subtype: "task_updated", task_id: "scripted-helper-task", session_id: sessionId, patch: { status: "completed" } });
      say(command.text);
      result(command.text, { origin: { kind: "task-notification" } });
    }
  };
  const poll = () => setInterval(async () => {
    const file = join(dir, "commands.jsonl");
    if (performing || !existsSync(file)) return;
    const command = readFileSync(file, "utf8").split("\n").filter(Boolean)[taken];
    if (!command) return;
    performing = true;
    taken += 1;
    await perform(JSON.parse(command));
    log("done.jsonl", { taken });
    performing = false;
  }, 20);

  let started = false;
  const busyDog = (line) => {
    const text = textOf(line);
    log("read.jsonl", { text });
    if (text.includes("Addressed teammate request") && !text.includes(process.env.SCRIPTED_LONG) && (finished || !started)) {
      const [, answer] = answers.toSorted(([one], [other]) => text.lastIndexOf(other) - text.lastIndexOf(one))[0];
      init();
      replay(line);
      say(answer);
      result(answer);
      return;
    }
    replay(line);
    if (started && !finished) return;
    if (!text.includes(process.env.SCRIPTED_LONG)) {
      init();
      say("Noted.");
      result("Noted.");
      return;
    }
    started = true;
    init();
    say(process.env.SCRIPTED_OPENING);
    const invocation = "scripted-helper-call";
    assistant([{ type: "tool_use", id: invocation, name: "Agent", input: { description: process.env.SCRIPTED_HELPER, prompt: "Sort them.", run_in_background: true } }]);
    out({ type: "system", subtype: "task_started", task_id: "scripted-helper-task", run_id: "scripted-helper-run", tool_use_id: invocation, task_type: "local_agent", description: process.env.SCRIPTED_HELPER, prompt: "Sort them.", is_backgrounded: true, session_id: sessionId });
    out({ type: "user", parent_tool_use_id: null, session_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: invocation, content: "Async agent launched successfully." }] } });
    result(process.env.SCRIPTED_OPENING);
    poll();
  };

  const askingDog = async (line) => {
    const text = textOf(line);
    const resumed = text.includes(process.env.SCRIPTED_RESUMED);
    init();
    replay(line);
    log("prompts.jsonl", { resumed, text });
    let reply = "Noted.";
    const planned = join(dir, "next-ask.json");
    if (!resumed && existsSync(planned)) {
      const ask = JSON.parse(readFileSync(planned, "utf8"));
      rmSync(planned);
      log("asked.jsonl", { answer: await callDogTool(agents, "coordinate_bots", ask) });
      reply = "Asked.";
    }
    say(reply);
    result(reply);
  };

  let queue = Promise.resolve();
  createInterface({ input: process.stdin }).on("line", (raw) => {
    let line;
    try { line = JSON.parse(raw); } catch { return; }
    if (line.type === "control_request") {
      out({ type: "control_response", response: { subtype: "error", request_id: line.request_id, error: "Unsupported control request subtype" } });
      return;
    }
    if (line.type !== "user") return;
    if (process.env.SCRIPTED_ROLE === "busy") busyDog(line);
    else queue = queue.then(() => askingDog(line));
  }).on("close", () => process.exit(0));
}
`;

type Who = "atlas" | "scout" | "nova";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function startHome() {
  const port = await leasePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const home = mkdtempSync(join(tmpdir(), "laterdog-own-answer-"));
  mkdirSync(join(home, ".laterdog"), { recursive: true });
  const engine = join(home, "scripted-engine.mjs");
  writeFileSync(engine, SCRIPTED_ENGINE);
  chmodSync(engine, 0o755);
  const dirs: Record<Who, string> = { atlas: join(home, "atlas"), scout: join(home, "scout"), nova: join(home, "nova") };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  const instances = Object.fromEntries(Object.entries(dirs).map(([who, dir]) => [who, {
    driver: "claudeAgent",
    environment: {
      SCRIPTED_DIR: dir, SCRIPTED_ROLE: who === "nova" ? "busy" : "asker", SCRIPTED_TESTING_DIR: TESTING_DIR, SCRIPTED_RESUMED: RESUMED,
      SCRIPTED_OPENING: OPENING, SCRIPTED_HELPER: HELPER_LABEL, SCRIPTED_LONG: LONG_TASK, SCRIPTED_ANSWERS: JSON.stringify(ANSWERS), FAKE_CLAUDE_VERSION: "2.1.316",
    },
    config: { cli: engine, fullAuto: true },
  }]));
  writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({ instances }));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, LATERDOG_SERVER_PORT: String(port), PATH: process.env.PATH ?? "" };
  let output = "";
  const child: ChildProcess = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr!.on("data", (chunk) => (output += chunk));
  child.stdout!.on("data", (chunk) => (output += chunk));
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    const answer = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(answer)}\n${output}`);
    return answer;
  };
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. output:\n${output}`);
    await pause(150);
  }
  const dog = async (name: string, instanceId: Who) => {
    const created = (await api("POST", "/api/bots", { name })).bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId, model: "claude-sonnet-5-5" } });
    return (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === created.id);
  };
  const dogs: Record<Who, any> = { atlas: await dog("Atlas", "atlas"), scout: await dog("Scout", "scout"), nova: await dog("Nova", "nova") };
  const lines = (who: Who, file: string): any[] => {
    const path = join(dirs[who], file);
    return existsSync(path) ? readJsonLines(path) : [];
  };
  const requests = (): any[] => {
    const file = join(home, ".laterdog", "room-handoffs.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  const rows = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages`)).messages;
  const busy = async (who: Who) => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === dogs[who].id).busy;
  const idle = (who: Who) => expect.poll(() => busy(who), { timeout: 30_000, interval: 100 }).toBe(false);
  let sends = 0;
  const tell = (who: Who, text: string) => api("POST", `/api/bots/${dogs[who].id}/messages`, { text, sendId: `send-own-answer-${String(++sends).padStart(6, "0")}` });
  const request = (question: string) => requests().find((node) => node.parentId && node.botId === dogs.nova.id && node.text === question);
  const ask = async (who: Who, question: string, extra: Record<string, unknown> = {}) => {
    writeFileSync(join(dirs[who], "next-ask.json"), JSON.stringify({ bot_ids: [dogs.nova.id], message: question, ...extra }));
    await tell(who, `Ask Nova this for me: ${question}`);
    await expect.poll(() => request(question)?.status, { timeout: 40_000, interval: 100 }).toBeTruthy();
    await idle(who);
  };
  let commands = 0;
  const read = (): string[] => lines("nova", "read.jsonl").map((line) => String(line.text));
  const helperRunning = () => expect.poll(async () => (await api("GET", `/api/threads/${dogs.nova.threadId}/runs`))?.runs.flatMap((run: any) => run.actors).find((actor: any) => actor.label === HELPER_LABEL)?.state, { timeout: 30_000, interval: 100 }).toBe("running");
  return {
    dogs, requests, request, rows, ask, lines, read, tell, idle, helperRunning,
    events: () => openSse(`${base}/api/events`),
    async startLongTurn() {
      await tell("nova", LONG_TASK);
      await helperRunning();
    },
    async askIntoTheTurn(who: Who, question: string) {
      await ask(who, question);
      await expect.poll(() => lines("nova", "read.jsonl").some((read) => String(read.text).includes(question)), { timeout: 40_000, interval: 100 }).toBe(true);
      expect(request(question)).toMatchObject({ status: "running", joined: true });
    },
    async command(command: Record<string, unknown>) {
      appendFileSync(join(dirs.nova, "commands.jsonl"), `${JSON.stringify(command)}\n`);
      const wanted = ++commands;
      await expect.poll(() => lines("nova", "done.jsonl").length, { timeout: 20_000, interval: 50 }).toBeGreaterThanOrEqual(wanted);
    },
    async resultsGiven(who: Who, answer: string) {
      const resumes = () => lines(who, "prompts.jsonl").filter((prompt) => prompt.resumed).map((prompt) => String(prompt.text)).join("\n");
      await expect.poll(resumes, { timeout: 40_000, interval: 100 }).toContain(answer);
      await idle(who);
      return resumes();
    },
    async fromNova(who: Who) {
      const link = (await rows(dogs[who].threadId)).find((row) => row.comm?.withBotId === dogs.nova.id)?.comm;
      return (await rows(link.threadId)).filter((row) => row.kind === "text" && row.from?.botId === dogs.nova.id).map((row) => String(row.text)).sort();
    },
    async stop() {
      await waitForExit(child, { signal: "SIGTERM" });
      await removeTempDir(home);
    },
  };
}

describe.skipIf(process.platform === "win32")("questions read into a dog's long turn of its own work", () => {
  let home: Awaited<ReturnType<typeof startHome>> | undefined;

  afterEach(async () => {
    await home?.stop();
    home = undefined;
  });

  it("are given no part of that turn, and each then runs as a turn of its own whose reply is the answer", async () => {
    home = await startHome();
    await home.startLongTurn();
    await home.askIntoTheTurn("atlas", ROOM);
    await home.askIntoTheTurn("scout", CHAIRS);
    await home.ask("atlas", BAKERY);
    expect(home.request(BAKERY)).toMatchObject({ status: "queued" });

    for (const [index, text] of PROGRESS.entries()) {
      await home.command({ op: index ? "send" : "say", text });
      await home.command({ op: "endRound" });
      await expect.poll(async () => (await home!.rows(home!.dogs.nova.threadId)).some((row) => row.text === text), { timeout: 20_000, interval: 100 }).toBe(true);
    }
    await pause(1_500);
    expect([ROOM, CHAIRS, BAKERY].map((question) => [home!.request(question).status, home!.request(question).result])).toEqual([
      ["running", ""], ["running", ""], ["queued", ""],
    ]);
    await home.command({ op: "finish", text: REPORT });

    await expect.poll(() => [ROOM, CHAIRS, BAKERY].map((question) => home!.request(question).status), { timeout: 60_000, interval: 100 }).toEqual(["completed", "completed", "completed"]);
    for (const [who, question] of [["atlas", ROOM], ["scout", CHAIRS], ["atlas", BAKERY]] as const) {
      expect(home.request(question).result).toBe(ANSWERS[question]);
      const told = await home.resultsGiven(who, ANSWERS[question]);
      for (const own of [REPORT, ...PROGRESS]) expect(told).not.toContain(own);
    }
    expect(await home.fromNova("atlas")).toEqual([ANSWERS[BAKERY], ANSWERS[ROOM]].sort());
    expect(await home.fromNova("scout")).toEqual([ANSWERS[CHAIRS]]);
    const ownTurns = home.lines("nova", "read.jsonl").map((read) => String(read.text)).filter((text) => text.includes(UNANSWERED));
    expect(ownTurns).toHaveLength(2);
    for (const [question, asker] of [[ROOM, "Atlas"], [CHAIRS, "Scout"]]) {
      expect(ownTurns.filter((text) => text.includes(question) && text.includes(`Your final reply to this turn goes back to ${asker}.`))).toHaveLength(1);
    }
  }, 180_000);

  it("are each answered by their own part of one message that names both dogs, and run no turn afterwards", async () => {
    home = await startHome();
    await home.startLongTurn();
    await home.askIntoTheTurn("atlas", ROOM);
    await home.askIntoTheTurn("scout", CHAIRS);
    await home.command({ op: "say", text: `@Atlas ${ANSWERS[ROOM]}\n\n@Scout ${ANSWERS[CHAIRS]}` });
    await expect.poll(() => [ROOM, CHAIRS].map((question) => home!.request(question).status), { timeout: 40_000, interval: 100 }).toEqual(["completed", "completed"]);
    await home.command({ op: "finish", text: REPORT });

    for (const [who, question] of [["atlas", ROOM], ["scout", CHAIRS]] as const) {
      expect(home.request(question).result).toBe(ANSWERS[question]);
      expect(await home.resultsGiven(who, ANSWERS[question])).not.toContain(who === "atlas" ? ANSWERS[CHAIRS] : ANSWERS[ROOM]);
      expect(await home.fromNova(who)).toEqual([ANSWERS[question]]);
    }
    await pause(2_000);
    expect(home.lines("nova", "read.jsonl").filter((read) => String(read.text).includes(UNANSWERED))).toEqual([]);
  }, 180_000);

  it.each([
    ["folds into one line when all of it is the answer", `@Atlas ${ANSWERS[ROOM]}`, false, true],
    ["stays open when it also asks the person something", `@Atlas ${ANSWERS[ROOM]}\n\nShould I book it for you?`, false, false],
    ["stays open when the person wrote after the question", `@Atlas ${ANSWERS[ROOM]}`, true, false],
  ])("writes an answer that %s", async (_name, words, personWrote, folded) => {
    home = await startHome();
    const stream = await home.events();
    try {
      await home.startLongTurn();
      await home.askIntoTheTurn("atlas", ROOM);
      if (personWrote) {
        await home.tell("nova", PERSON_ASIDE);
        await expect.poll(async () => (await home!.rows(home!.dogs.nova.threadId)).some((row) => row.role === "user" && row.text === PERSON_ASIDE), { timeout: 20_000, interval: 100 }).toBe(true);
      }
      await home.command({ op: "say", text: words });
      await expect.poll(() => home!.request(ROOM).status, { timeout: 40_000, interval: 100 }).toBe("completed");
      await home.command({ op: "finish", text: REPORT });
      await home.resultsGiven("atlas", ANSWERS[ROOM]);
      await home.idle("nova");
      const rows = await home.rows(home.dogs.nova.threadId);
      const written = rows.find((row) => row.role === "bot" && row.kind === "text" && row.text === words);
      expect(written).toBeDefined();
      expect(written.answeringDogs).toEqual(folded ? ["Atlas"] : undefined);
      expect(written.roomRequest).toBeUndefined();
      expect(rows.find((row) => row.text === REPORT)?.answeringDogs).toBeUndefined();
      expect((await home.fromNova("atlas")).join()).toContain(ANSWERS[ROOM]);
    } finally {
      stream.close();
    }
  }, 180_000);

  it("are still answered to the teammate when the person wrote in the chat after a question was read", async () => {
    home = await startHome();
    const stream = await home.events();
    try {
      await home.startLongTurn();
      await home.askIntoTheTurn("atlas", ROOM);
      await home.tell("nova", PERSON_ASIDE);
      await expect.poll(async () => (await home!.rows(home!.dogs.nova.threadId)).some((row) => row.role === "user" && row.text === PERSON_ASIDE), { timeout: 20_000, interval: 100 }).toBe(true);
      await home.command({ op: "finish", text: REPORT });
      await expect.poll(() => home!.request(ROOM).status, { timeout: 60_000, interval: 100 }).toBe("completed");
      expect(await home.resultsGiven("atlas", ANSWERS[ROOM])).not.toContain(REPORT);
      await home.idle("nova");
      const rows = await home.rows(home.dogs.nova.threadId);
      const reply = rows.find((row) => row.role === "bot" && row.kind === "text" && row.text === ANSWERS[ROOM]);
      expect(reply?.roomRequest).toEqual({ id: home.request(ROOM).id, phase: "reply" });
      const before = rows.slice(0, rows.indexOf(reply));
      expect(before.findLast((row) => row.roomRequest?.phase === "request" || row.role === "user")?.roomRequest).toEqual({ id: home.request(ROOM).id, phase: "request" });
      await pause(1_000);
      expect(stream.frames.filter((frame: any) => frame.kind === "notify" && JSON.stringify(frame).includes(ANSWERS[ROOM]) && frame.notification?.botId === home!.dogs.nova.id)).toEqual([]);
    } finally {
      stream.close();
    }
  }, 180_000);

  it("hold what the same dog sends next until the first question is answered, then read it in order", async () => {
    home = await startHome();
    await home.startLongTurn();
    await home.askIntoTheTurn("atlas", ROOM);
    await home.ask("atlas", CHAIRS);
    await home.ask("atlas", WITHDRAWAL, { reply: "none" });
    await pause(1_500);
    expect(home.read().filter((text) => text.includes(CHAIRS) || text.includes(WITHDRAWAL))).toEqual([]);

    await home.command({ op: "say", text: `@Atlas ${ANSWERS[ROOM]}` });
    const readAt = (question: string) => home!.read().findIndex((text) => text.includes(question));
    await expect.poll(() => [readAt(CHAIRS), readAt(WITHDRAWAL)].every((at) => at >= 0), { timeout: 40_000, interval: 100 }).toBe(true);
    expect(readAt(CHAIRS)).toBeLessThan(readAt(WITHDRAWAL));
    await expect.poll(() => home!.request(CHAIRS), { timeout: 20_000, interval: 100 }).toMatchObject({ status: "running", joined: true });
    await home.command({ op: "say", text: `@Atlas ${ANSWERS[CHAIRS]}` });
    await home.command({ op: "finish", text: REPORT });
    await expect.poll(() => [ROOM, CHAIRS, WITHDRAWAL].map((question) => home!.request(question).status), { timeout: 60_000, interval: 100 }).toEqual(["completed", "completed", "completed"]);
    expect([ROOM, CHAIRS].map((question) => home!.request(question).result)).toEqual([ANSWERS[ROOM], ANSWERS[CHAIRS]]);
  }, 180_000);

  it("give each of several held questions from one dog a turn and an answer of its own", async () => {
    home = await startHome();
    await home.startLongTurn();
    await home.askIntoTheTurn("atlas", ROOM);
    await home.ask("atlas", CHAIRS);
    await home.ask("atlas", BAKERY);
    await home.command({ op: "finish", text: REPORT });
    await expect.poll(() => [ROOM, CHAIRS, BAKERY].map((question) => home!.request(question).status), { timeout: 60_000, interval: 100 }).toEqual(["completed", "completed", "completed"]);
    expect([ROOM, CHAIRS, BAKERY].map((question) => home!.request(question).result)).toEqual([ANSWERS[ROOM], ANSWERS[CHAIRS], ANSWERS[BAKERY]]);
    await home.resultsGiven("atlas", ANSWERS[BAKERY]);
    expect(await home.fromNova("atlas")).toEqual([ANSWERS[ROOM], ANSWERS[CHAIRS], ANSWERS[BAKERY]].sort());
  }, 180_000);

  it("let the same dog's question into the turn that works on their own request, and keep the two answers apart", async () => {
    home = await startHome();
    await home.ask("atlas", LONG_TASK);
    await home.helperRunning();
    await home.askIntoTheTurn("atlas", ROOM);
    expect(home.read().find((text) => text.includes(ROOM))).toContain("your final reply still answers their earlier request");
    await home.command({ op: "say", text: `@Atlas ${ANSWERS[ROOM]}` });
    await expect.poll(() => home!.request(ROOM).status, { timeout: 40_000, interval: 100 }).toBe("completed");
    expect(home.request(LONG_TASK)).toMatchObject({ status: "running", result: "" });
    await home.command({ op: "finish", text: REPORT });
    await expect.poll(() => home!.request(LONG_TASK).status, { timeout: 60_000, interval: 100 }).toBe("completed");
    expect([LONG_TASK, ROOM].map((question) => home!.request(question).result)).toEqual([REPORT, ANSWERS[ROOM]]);
    expect(home.read().filter((text) => text.includes(UNANSWERED))).toEqual([]);
  }, 180_000);

  it("are not handed to the dog whose request the turn works on, even when the turn ends on the answer", async () => {
    home = await startHome();
    await home.ask("scout", LONG_TASK);
    await home.helperRunning();
    await home.command({ op: "say", text: REPORT });
    await home.askIntoTheTurn("atlas", ROOM);
    await home.command({ op: "finish", text: `@Atlas ${ANSWERS[ROOM]}` });
    await expect.poll(() => [LONG_TASK, ROOM].map((question) => home!.request(question).status), { timeout: 60_000, interval: 100 }).toEqual(["completed", "completed"]);
    expect([LONG_TASK, ROOM].map((question) => home!.request(question).result)).toEqual([REPORT, ANSWERS[ROOM]]);
    expect(await home.resultsGiven("scout", REPORT)).not.toContain(ANSWERS[ROOM]);
  }, 180_000);

  it("say why the turn that read a question ended when it failed before answering it", async () => {
    home = await startHome();
    await home.startLongTurn();
    await home.askIntoTheTurn("atlas", ROOM);
    await home.command({ op: "fail", text: ENGINE_FAULT });
    await expect.poll(() => home!.request(ROOM).status, { timeout: 60_000, interval: 100 }).toBe("failed");
    expect(home.request(ROOM).result).toContain("read-only");
    expect(home.request(ROOM).result).not.toContain("Send it again");
    expect(await home.resultsGiven("atlas", "read-only")).not.toContain(OPENING);
  }, 180_000);
});
