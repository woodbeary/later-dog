import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createComputerSharing } from "./computer-sharing.mjs";
import { DROPPED_POLL_RETRY_MS, deliverResult, droppedPollRetryMs, linkBlip } from "./lending-poll.mjs";

const ORIGIN = "https://laterdog-u-fixture.fly.dev";
const env = { id: "my-cloud", name: "My Cloud", origin: ORIGIN };

const reply = (value, status = 200, headers = {}) => ({
  ok: status < 400, status, headers: { get: name => headers[name.toLowerCase()] ?? null },
  body: (async function* () { yield Buffer.from(JSON.stringify(value)); })(),
});

function myCloud() {
  const state = { environmentId: randomUUID(), sessionId: randomUUID(), connects: 0, polls: 0, results: [], queue: [], drop: [], leaseDrops: 0, resultDrops: 0 };
  state.fetch = async (url, init) => {
    const route = new URL(url).pathname;
    const body = init?.body ? JSON.parse(init.body) : {};
    if (route === "/api/auth/session") return reply({ kind: "session", id: state.sessionId, scopes: ["admin", "client"], cloudHome: true });
    if (route === "/.well-known/laterdog/environment") return reply({ environmentId: state.environmentId, capabilities: { sharedComputers: true } });
    if (route === "/api/shared-computers/connect") { state.connects++; state.computerId = body.id; return reply({ ok: true }); }
    if (route.endsWith("/poll")) {
      state.polls++;
      const drop = state.drop.shift();
      if (drop === "closed") return reply({ error: "Container port connection closed unexpectedly" }, 500);
      if (drop === "lost") throw new TypeError("fetch failed");
      await delay(20);
      init?.signal?.throwIfAborted();
      return reply({ job: state.queue.shift() ?? null });
    }
    if (route.endsWith("/lease")) {
      if (state.leaseDrops > 0) { state.leaseDrops--; throw new TypeError("fetch failed"); }
      return reply({ active: true });
    }
    if (route.endsWith("/result")) {
      if (state.resultDrops > 0) { state.resultDrops--; return reply({ error: "waking" }, 503, { "x-laterdog-home": "waking" }); }
      state.results.push(body.result); return reply({ ok: true });
    }
    if (route.endsWith("/disconnect")) return reply({ ok: true });
    throw new Error(`no route ${route}`);
  };
  return state;
}

async function lending(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "laterdog-lending-poll-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = path.join(dir, "home");
  await mkdir(home);
  await writeFile(path.join(home, "plan.md"), "from the Mac");
  const server = myCloud();
  const states = [];
  const sharing = createComputerSharing({
    file: path.join(dir, "profile", "computer-sharing.json"), fetch: (...args) => server.fetch(...args), environments: () => [env],
    cloud: () => ({ status: "connected", accountId: "acct_1", origin: ORIGIN }), home, computerName: () => "Jo's MacBook Air",
    cuaConnection: async () => null, retryMs: 5_000,
    onChange: () => states.push(sharing.cloudState(env).connected === true),
  });
  t.after(() => sharing.close());
  sharing.start({ maintainer: false });
  return { server, sharing, states };
}

const until = async (check, what, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await delay(10); }
  assert.fail(`timed out waiting for ${what}`);
};

test("a poll My Cloud dropped is asked again at once, without reconnecting or showing the Mac as gone", async t => {
  const { server, sharing, states } = await lending(t);
  await until(() => sharing.cloudState(env).connected && server.polls > 0, "the first poll");
  const polls = server.polls;
  const seen = states.length;
  server.drop.push("closed", "lost");
  await until(() => server.polls >= polls + 3, "two dropped polls and a good one", 3000);
  server.queue.push({ id: randomUUID(), operation: { computer_id: server.computerId, action: "run_command", command: "cat plan.md" } });
  await until(() => server.queue.length === 0, "the connected Mac claims the work", 2000);
  await until(() => server.results.length === 1, "the command's result", 30_000);
  const ran = JSON.parse(server.results[0].content[0].text);
  assert.deepEqual([ran.exitCode, ran.output, ran.running], [0, "from the Mac", false]);
  assert.equal(server.connects, 1, "a dropped poll is not a disconnect");
  assert.equal(states.slice(seen).includes(false), false, "the Mac never shows as disconnected");
});

test("only a dropped or failed poll is retried quickly, a few times, and never a refusal or a resting home", () => {
  const gone = new AbortController(); gone.abort();
  assert.equal(droppedPollRetryMs(Object.assign(new Error("Server request failed (500)."), { status: 500 }), 0), DROPPED_POLL_RETRY_MS[0]);
  assert.equal(droppedPollRetryMs(new TypeError("fetch failed"), 1), DROPPED_POLL_RETRY_MS[1]);
  assert.equal(droppedPollRetryMs(new TypeError("fetch failed"), DROPPED_POLL_RETRY_MS.length), null);
  assert.equal(droppedPollRetryMs(new TypeError("fetch failed"), 0, gone.signal), null);
  assert.equal(droppedPollRetryMs(Object.assign(new Error("Pair this desktop again"), { status: 403 }), 0), null);
  assert.equal(droppedPollRetryMs(Object.assign(new Error("My Cloud is resting."), { status: 503, home: "asleep" }), 0), null);
  assert.ok(DROPPED_POLL_RETRY_MS.reduce((sum, ms) => sum + ms, 0) <= 5000);
});

test("a running Mac job survives a dropped link: its lease rides out the gap and its result is delivered once My Cloud answers again", async t => {
  const { server, sharing } = await lending(t);
  await until(() => sharing.cloudState(env).connected && server.polls > 0, "the first poll");
  server.leaseDrops = 3;
  server.resultDrops = 2;
  server.queue.push({ id: randomUUID(), operation: { computer_id: server.computerId, action: "run_command", command: "sleep 2; cat plan.md", wait_seconds: 10 } });
  await until(() => server.results.length === 1, "the command's result after the link came back", 30_000);
  const ran = JSON.parse(server.results[0].content[0].text);
  assert.deepEqual([ran.exitCode, ran.output, ran.running], [0, "from the Mac", false]);
  assert.equal(server.resultDrops, 0);
});

test("only a dropped link or a restarting home counts as a blip; a refusal or a stop does not", async () => {
  assert.equal(linkBlip(new TypeError("fetch failed")), true);
  assert.equal(linkBlip(Object.assign(new Error("waking"), { status: 503, home: "waking" })), true);
  assert.equal(linkBlip(Object.assign(new Error("Server request failed (502)."), { status: 502 })), true);
  assert.equal(linkBlip(Object.assign(new Error("expired"), { status: 409 })), false);
  assert.equal(linkBlip(Object.assign(new Error("Too many requests"), { status: 429 })), true);
  assert.equal(linkBlip(Object.assign(new Error("Pair again"), { status: 403 })), false);
  assert.equal(linkBlip(Object.assign(new Error("stopped"), { name: "AbortError" })), false);
  let tries = 0;
  const waits = [];
  const sent = await deliverResult(async () => { if (++tries < 3) throw new TypeError("fetch failed"); return "ok"; }, undefined, async ms => { waits.push(ms); });
  assert.deepEqual([sent, tries, waits], ["ok", 3, [1000, 3000]]);
  tries = 0;
  await deliverResult(async () => { tries++; throw Object.assign(new Error("expired"), { status: 409 }); }, undefined, async () => {});
  assert.equal(tries, 1);
});
