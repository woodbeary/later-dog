import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leasePortBlock } from "../testing/ports.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;
const WAIT_MS = 60_000;

const deploy = { question: "Should I point it at the live address?", options: [{ label: "Leave it" }, { label: "Yes, update it (Recommended)" }] };
const branch = { question: "Which branch should I use?", options: [{ label: "main" }, { label: "dev" }] };

describe.skipIf(process.platform === "win32")("a question from a dog on Full access", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let dump: string;
  let finishGate: string;
  const sockets: Socket[] = [];

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 15_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
  const busy = async (botId: string) => (await bots()).find((b: any) => b.id === botId)?.busy === true;
  const decisions = async (threadId: string) => ((await api("GET", "/api/decisions")).body.decisions as any[]).filter((row) => row.threadId === threadId);
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages;
  const card = async (threadId: string, requestId: string) => (await messages(threadId)).find((m) => m.card?.requestId === requestId)?.card;

  const dogAsks = async (ask: { kind?: "question"; tool: string; input: Record<string, unknown> }, how: { approvalMode: "full" | "ask"; inTask: boolean }) => {
    rmSync(finishGate, { force: true });
    rmSync(dump, { force: true });
    const created = await api("POST", "/api/bots", {
      name: "Asker",
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const made = created.body.bot as { id: string; threadId: string };
    const threadId = how.inTask
      ? ((await api("POST", `/api/bots/${made.id}/tasks`, { title: "Address fix" })).body.bot.tasks as { title: string; threadId: string }[]).find((task) => task.title === "Address fix")!.threadId
      : made.threadId;
    const bot = { id: made.id, threadId };
    if (how.approvalMode === "full") {
      await stopServer("SIGTERM");
      const file = join(home, ".laterdog", "bots.json");
      const saved = JSON.parse(readFileSync(file, "utf8")) as any[];
      for (const entry of saved.filter((candidate) => candidate.id === bot.id)) {
        entry.approvalMode = "full";
        entry.autoApprove = false;
        for (const task of entry.tasks ?? []) { task.approvalMode = "full"; task.autoApprove = false; }
      }
      writeFileSync(file, JSON.stringify(saved, null, 2));
      await startServer();
    }
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Fix the address, then tell me.", threadId })).status).toBe(202);
    await waitFor(() => busy(bot.id), "the dog to start working");
    const launch = await waitFor(async () => {
      if (!existsSync(dump)) return null;
      try {
        return JSON.parse(readFileSync(dump, "utf8")) as { mcpConfig: { mcpServers: { dog: { args: string[] } } } };
      } catch {
        return null;
      }
    }, "the fake CLI's launch files");
    const socket = connect(launch.mcpConfig.mcpServers.dog.args[1]!);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    let buffer = "";
    const replies: Record<string, any>[] = [];
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        replies.push(JSON.parse(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);
      }
    });
    const requestId = randomUUID();
    const asked = Date.now();
    socket.write(JSON.stringify({ t: "ask", id: requestId, ...ask }) + "\n");
    await waitFor(() => card(bot.threadId, requestId), "the card");
    return { bot, requestId, replies, asked };
  };
  const finish = async (botId: string) => {
    writeFileSync(finishGate, "finish");
    await waitFor(async () => !(await busy(botId)), "the turn to settle");
  };

  const startServer = async () => {
    stderr = "";
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        LATERDOG_SERVER_PORT: String(PORT),
        LATERDOG_WEBHOOK_PORT: String(PORT + 1),
        LATERDOG_QUESTION_AUTOPICK_MS: String(WAIT_MS),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    while (!(await fetch(`${BASE}/api/health`).then((res) => res.ok, () => false))) {
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const stopServer = async (signal: NodeJS.Signals) => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => running.once("close", () => resolve()));
    running.kill(signal);
    const hard = setTimeout(() => running.kill("SIGKILL"), 5_000);
    await closed;
    clearTimeout(hard);
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "laterdog-full-access-question-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    dump = join(home, "fake-claude-dump.json");
    finishGate = join(home, "finish-turn.gate");
    writeFileSync(
      join(home, ".laterdog", "config.json"),
      JSON.stringify({
        profile: { name: "Robin" },
        features: { autoReview: false },
        instances: {
          claude: {
            driver: "claudeAgent",
            displayName: "Fixture Claude",
            environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_FINISH_GATE: finishGate },
            config: { cli: FAKE_CLAUDE },
          },
        },
      }),
    );
    await startServer();
  }, 30_000);

  afterAll(async () => {
    if (finishGate) writeFileSync(finishGate, "finish");
    for (const socket of sockets) socket.destroy();
    await stopServer("SIGTERM");
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("is answered at once with the recommended option, with no card left waiting, no 'needs you' and nothing counted as an ask", async () => {
    const { bot, requestId, replies, asked } = await dogAsks({ kind: "question", tool: "AskUserQuestion", input: { questions: [deploy] } }, { approvalMode: "full", inTask: true });
    const reply = await waitFor(async () => replies.find((entry) => entry.id === requestId), "the picked answer", 5_000);
    expect(Date.now() - asked).toBeLessThan(5_000);
    expect(reply).toMatchObject({
      t: "answer",
      behavior: "answer",
      message: `Q: ${deploy.question}\nA: Full access: Robin is not asked questions like this, so later.dog picked the recommended option for you: Yes, update it (Recommended). Make choices like this yourself from now on, without asking, and say in one line what you chose.`,
    });
    const settled = await waitFor(async () => {
      const latest = await card(bot.threadId, requestId);
      return latest?.autoPicked ? latest : null;
    }, "the card to show the pick");
    expect(settled).toMatchObject({ answered: "answer", autoPicked: true, answeredText: `Q: ${deploy.question}\nA: Yes, update it (Recommended)` });
    const dog = (await bots()).find((b) => b.id === bot.id);
    expect(dog.tasks.find((task: any) => task.threadId === bot.threadId)?.activity).not.toBe("waiting-on-you");
    expect((await decisions(bot.threadId)).map((row) => [row.decision, row.source])).toEqual([["auto-approved", "question"]]);
    await finish(bot.id);
  }, 60_000);

  it("tells the dog to decide for itself when there was nothing to pick", async () => {
    const { bot, requestId, replies } = await dogAsks({ kind: "question", tool: "ask_user", input: { question: "Anything I should know first?" } }, { approvalMode: "full", inTask: true });
    const reply = await waitFor(async () => replies.find((entry) => entry.id === requestId), "the answer for the dog", 5_000);
    expect(reply).toMatchObject({
      behavior: "answer",
      message: "Robin gave you Full access, so they are not asked questions like this. Use your best judgment, keep going, and say in one line what you chose.",
    });
    await finish(bot.id);
  }, 60_000);

  it("still shows the card while the person is setting up a brand-new dog in its own chat", async () => {
    const { bot, requestId, replies, asked } = await dogAsks({ kind: "question", tool: "AskUserQuestion", input: { questions: [branch] } }, { approvalMode: "full", inTask: false });
    const open = await card(bot.threadId, requestId);
    expect(open.answered).toBeUndefined();
    expect(open.autoAnswerAt).toBeGreaterThanOrEqual(asked + WAIT_MS - 50);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(replies.filter((entry) => entry.id === requestId)).toEqual([]);
    expect((await decisions(bot.threadId)).map((row) => row.decision)).toEqual(["card-shown"]);
    await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "answer", message: `Q: ${branch.question}\nA: dev` });
    await finish(bot.id);
  }, 60_000);

  it("keeps asking a dog on Ask, and waits the full time", async () => {
    const { bot, requestId, replies, asked } = await dogAsks({ kind: "question", tool: "AskUserQuestion", input: { questions: [branch] } }, { approvalMode: "ask", inTask: true });
    const open = await card(bot.threadId, requestId);
    expect(open.answered).toBeUndefined();
    expect(open.autoAnswerAt).toBeGreaterThanOrEqual(asked + WAIT_MS - 50);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(replies.filter((entry) => entry.id === requestId)).toEqual([]);
    const dog = (await bots()).find((b) => b.id === bot.id);
    expect(dog.tasks.find((task: any) => task.threadId === bot.threadId)?.activity).toBe("waiting-on-you");
    await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "answer", message: `Q: ${branch.question}\nA: dev` });
    await finish(bot.id);
  }, 60_000);
});
