import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { leasePortBlock } from "../testing/ports.ts";
import { FIRST_TASKS } from "./first-tasks.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await leasePortBlock([0, 1]);
const BASE = `http://127.0.0.1:${PORT}`;

describe.skipIf(process.platform === "win32")("a new home's first tasks", () => {
  let child: ChildProcess | undefined;
  let stderr = "";
  const homes: string[] = [];

  const newHome = () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const home = mkdtempSync(join(tmpdir(), "laterdog-first-tasks-"));
    mkdirSync(join(home, ".laterdog"), { recursive: true });
    homes.push(home);
    return home;
  };
  const stop = async () => {
    const running = child;
    child = undefined;
    if (!running || running.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => running.kill("SIGKILL"), 5_000);
      running.once("close", () => { clearTimeout(force); resolve(); });
      running.kill("SIGTERM");
    });
  };
  const boot = async (home: string, features?: { firstTasks: boolean }) => {
    await stop();
    writeFileSync(join(home, ".laterdog", "config.json"), JSON.stringify({
      ...(features ? { features } : {}),
      instances: { claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE } } },
    }));
    stderr = "";
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        LATERDOG_SERVER_PORT: String(PORT),
        LATERDOG_WEBHOOK_PORT: String(PORT + 1),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    await waitFor(() => fetch(`${BASE}/api/health`).then((res) => res.ok, () => false), "the server");
  };
  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const dogs = async (): Promise<any[]> => (await api("GET", "/api/bots?messages=0")).body.bots;
  const firstDog = async () => (await dogs())[0] as { id: string; threadId: string };
  const lines = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages`)).body.messages;
  const offers = async (threadId: string) => (await lines(threadId)).filter((line) => line.card?.firstTasks);
  const asked = async (threadId: string) => (await lines(threadId)).filter((line) => line.role === "user").map((line) => line.text);
  const replies = async (threadId: string) => (await lines(threadId)).filter((line) => line.role === "bot" && line.text === "hello from fake claude");
  const settled = (threadId: string, count: number) => waitFor(async () =>
    (await replies(threadId)).length >= count && !(await dogs()).some((dog) => dog.busy), "the turn to finish");
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 1_500));

  afterEach(async () => {
    await stop();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("shows three tasks from an empty data folder and starts a tapped one exactly once, as the apps send it", async () => {
    await boot(newHome(), { firstTasks: true });
    const dog = await firstDog();
    const [offer] = await offers(dog.threadId);
    expect(offer.card.options).toEqual([...FIRST_TASKS]);
    expect(offer.card.dismissed).toBeUndefined();

    expect((await api("POST", `/api/bots/${dog.id}/hello`, {})).body).toEqual({ greeted: true, asked: false });
    expect(await asked(dog.threadId)).toEqual([]);
    expect(await offers(dog.threadId)).toHaveLength(1);

    const send = { text: FIRST_TASKS[0], threadId: dog.threadId, sendId: "tap-from-the-phone-0001" };
    const close = { answered: FIRST_TASKS[0], dismissed: true, threadId: dog.threadId };
    const card = `/api/bots/${dog.id}/cards/${offer.id}`;
    expect((await api("POST", `/api/bots/${dog.id}/messages`, send)).status).toBe(202);
    expect((await api("PATCH", card, close)).body.message.card).toMatchObject({ answered: FIRST_TASKS[0], dismissed: true });
    expect((await api("POST", `/api/bots/${dog.id}/messages`, send)).status).toBe(202);
    expect((await api("PATCH", card, close)).status).toBe(200);
    await settled(dog.threadId, 1);
    await quiet();
    expect(await asked(dog.threadId)).toEqual([FIRST_TASKS[0]]);
    expect(await replies(dog.threadId)).toHaveLength(1);
  }, 90_000);

  it("starts the turn itself when only the card is answered, once across a double tap and a retry", async () => {
    await boot(newHome(), { firstTasks: true });
    const dog = await firstDog();
    const [offer] = await offers(dog.threadId);
    const tap = () => api("PATCH", `/api/bots/${dog.id}/cards/${offer.id}`, { answered: FIRST_TASKS[1] });
    const taps = await Promise.all([tap(), tap()]);
    expect(taps.map((response) => response.status)).toEqual([200, 200]);
    await settled(dog.threadId, 1);
    expect((await tap()).body.message.card).toMatchObject({ answered: FIRST_TASKS[1], dismissed: true });
    await quiet();
    expect(await asked(dog.threadId)).toEqual([FIRST_TASKS[1]]);
    expect(await replies(dog.threadId)).toHaveLength(1);
  }, 90_000);

  it("retires the card when the person types first", async () => {
    await boot(newHome(), { firstTasks: true });
    const dog = await firstDog();
    const [offer] = await offers(dog.threadId);
    expect((await api("POST", `/api/bots/${dog.id}/messages`, { text: "What can you do?" })).status).toBe(202);
    await waitFor(async () => (await offers(dog.threadId))[0].card.dismissed === true, "the card to retire");
    await settled(dog.threadId, 1);
    expect((await api("PATCH", `/api/bots/${dog.id}/cards/${offer.id}`, { answered: FIRST_TASKS[2] })).status).toBe(200);
    await quiet();
    expect(await asked(dog.threadId)).toEqual(["What can you do?"]);
  }, 90_000);

  it("gives an existing home none, at start, at hello or with a new dog", async () => {
    const home = newHome();
    await boot(home);
    const dog = await firstDog();
    expect((await api("POST", `/api/bots/${dog.id}/messages`, { text: "An earlier chat." })).status).toBe(202);
    await settled(dog.threadId, 1);

    await boot(home, { firstTasks: true });
    expect(await offers(dog.threadId)).toEqual([]);
    expect((await api("POST", `/api/bots/${dog.id}/hello`, {})).body).toEqual({ greeted: false, asked: false });
    const made = await api("POST", "/api/bots", { name: "Second", hello: true });
    expect(made.status).toBe(201);
    await quiet();
    expect(await offers(dog.threadId)).toEqual([]);
    expect(await offers(made.body.bot.threadId)).toEqual([]);
  }, 90_000);

  it.each([["unset", undefined], ["false", { firstTasks: false }]])("changes nothing with the switch %s", async (_name, features) => {
    await boot(newHome(), features);
    const dog = await firstDog();
    expect((await lines(dog.threadId)).map((line) => line.kind)).toEqual(["text"]);
    expect((await api("POST", `/api/bots/${dog.id}/hello`, {})).body).toEqual({ greeted: true, asked: true });
    await settled(dog.threadId, 1);
    expect(await offers(dog.threadId)).toEqual([]);
  }, 90_000);
});
