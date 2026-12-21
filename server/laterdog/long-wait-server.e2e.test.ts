import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { globalAgent } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlLaterDog } from "../../scripts/control-laterdog.ts";
import { request } from "../../scripts/mcp-server.ts";
import { postAndWait } from "../drivers/agents-client.ts";
import { startFakeComputers } from "../testing/fake-computers.ts";
import { agentsToken } from "../testing/comms-token.ts";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const MINUTE = 60_000;
const FAST_POLL_MS = 250;

function socketTimeoutsFor(url: string): number[] {
  const port = Number(new URL(url).port);
  const timeouts: number[] = [];
  for (const list of Object.values(globalAgent.sockets)) {
    for (const socket of list ?? []) {
      if (socket.remotePort === port && typeof socket.timeout === "number") timeouts.push(socket.timeout);
    }
  }
  return timeouts;
}

async function waitForPolls(fake: { polls(): number }, minPolls: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (fake.polls() < minPolls) {
    if (Date.now() > deadline) throw new Error(`expected at least ${minPolls} polls, saw ${fake.polls()}`);
    await sleep(50);
  }
}

async function fixture(test: (f: any) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "review2-server-"));
  const fake = await startFakeComputers(root);
  const session = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_ROOM_MS: "1500000",
    LATERDOG_COMPUTER_JOB_CHECK_MS: String(60 * MINUTE),
    LATERDOG_COMPUTER_RUN_POLL_MS: String(FAST_POLL_MS),
  }, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlLaterDog(args, { env: { LATERDOG_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") => request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    const keyFile = join(root, "key");
    writeFileSync(keyFile, "ldc_reviewtestkey12345\n");
    writeFileSync(join(session.info.dataDir, "computers.json"), JSON.stringify({ api: fake.url, keyFile }));
    const bot = (await cli("new-bot", "--name", "Waiter")).bot;
    const gate = join(root, "release");
    writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { steps: [], gateFile: gate, reply: "finished waiting" } }));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "start and hold");
    let harness: { url: string; token: string } | undefined;
    for (let i = 0; i < 300 && !harness; i += 1) {
      await sleep(100);
      try {
        const dump = JSON.parse(readFileSync(session.fixtureDumpPath, "utf8"));
        const server = Object.values(dump.mcpConfig?.mcpServers ?? {}).find((entry: any) => agentsToken(entry)) as any;
        if (server) harness = { url: server.env.LATERDOG_HARNESS_URL, token: agentsToken(server) };
      } catch {}
    }
    expect(harness).toBeTruthy();
    const call = (body: Record<string, unknown>, waitMs: number, signal?: AbortSignal) =>
      postAndWait(`${harness!.url}/api/internal/computer-run`, harness!.token, JSON.stringify(body), waitMs, signal);
    const release = () => writeFileSync(gate, "go");
    const settle = async (seconds: number) => {
      const end = Date.now() + seconds * 1000;
      for (;;) {
        const result = await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "60");
        if (result.status === "settled" || Date.now() > end) return result;
      }
    };
    const jobs = () => (JSON.parse(readFileSync(join(session.info.dataDir, "computer-jobs.json"), "utf8")) as Array<{ command: string }>).map((job) => job.command);
    await test({ fake, cli, api, bot, call, harnessUrl: harness!.url, release, settle, jobs });
  } finally { await session.close(); await fake.close(); }
}

it("a 6-minute wait for a multi-poll job is one call armed past five minutes that finishes it", () => fixture(async (f) => {
  const pending = f.call({ command: "sleep 2; echo done", wait_minutes: 6 }, 8 * MINUTE);
  await waitForPolls(f.fake, 2);
  const timeouts = socketTimeoutsFor(f.harnessUrl);
  const answer = await pending;
  expect(timeouts).toContain(8 * MINUTE);
  expect(f.fake.polls()).toBeGreaterThanOrEqual(4);
  expect(answer.status).toBe(200);
  expect(String(answer.body.text)).toMatch(/^Finished on your cloud computer with exit code 0/);
  f.release();
}), 60_000);

it("a message from the person ends a 5-minute wait within seconds, with the run_id", () => fixture(async (f) => {
  const pending = f.call({ command: "sleep 30; echo done", wait_minutes: 5 }, 7 * MINUTE);
  await waitForPolls(f.fake, 2);
  const wroteAt = Date.now();
  await f.cli("send", "--bot", f.bot.id, "--task", f.bot.activeTaskId, "--text", "are you there? answer me please");
  const answer = await pending;
  const took = Math.round((Date.now() - wroteAt) / 1000);
  expect(String(answer.body.text)).toMatch(/^A new message arrived while you waited/);
  expect(String(answer.body.text)).toMatch(/run_id [0-9a-f]{8}/);
  expect(took).toBeLessThan(10);
  f.release();
}), 60_000);

it("stopping the turn mid-wait ends the call and the home stops polling the computer", () => fixture(async (f) => {
  const pending = f.call({ command: "sleep 30", wait_minutes: 5 }, 7 * MINUTE);
  await waitForPolls(f.fake, 2);
  const stoppedAt = Date.now();
  await f.cli("interrupt", "--bot", f.bot.id, "--task", f.bot.activeTaskId);
  const answer = await pending;
  const took = Math.round((Date.now() - stoppedAt) / 1000);
  const atEnd = f.fake.polls();
  expect(atEnd).toBeGreaterThanOrEqual(2);
  await sleep(FAST_POLL_MS * 8);
  expect(answer.status).toBe(409);
  expect(String(answer.body.error)).toMatch(/^The wait ended because this turn was stopped\. The job (had not finished \(run_id [0-9a-f]{8}\), and a Stop from the person stops it too|stopped on your cloud computer \(run_id [0-9a-f]{8}\))\./);
  expect(String(answer.body.error)).not.toMatch(/still running/);
  expect(took).toBeLessThan(15);
  expect(f.fake.polls() - atEnd).toBeLessThanOrEqual(1);
  await expect.poll(() => f.jobs(), { timeout: 15_000, interval: 100 }).toEqual([]);
}), 60_000);

it("when the caller hangs up, the home stops polling the computer", () => fixture(async (f) => {
  const cancel = new AbortController();
  const pending = f.call({ command: "sleep 30", wait_minutes: 5 }, 7 * MINUTE, cancel.signal).catch((error: Error) => error);
  await waitForPolls(f.fake, 2);
  cancel.abort();
  await pending;
  await sleep(FAST_POLL_MS * 3);
  const atHangUp = f.fake.polls();
  expect(atHangUp).toBeGreaterThanOrEqual(2);
  await sleep(FAST_POLL_MS * 8);
  expect(f.fake.polls() - atHangUp).toBeLessThanOrEqual(1);
  expect(f.jobs()).toEqual(["sleep 30"]);
  f.release();
}), 60_000);
