import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { cloudLendingVerdict, computerName, createComputerSharing } from "./computer-sharing.mjs";
import { createLendingIndicator } from "./lending-indicator.mjs";
import { createMacPresence } from "./mac-presence.mjs";

const ORIGIN = "https://laterdog-u-fixture.fly.dev";
const OTHER = "https://laterdog-u-other.fly.dev";
const MAC = "Jo's MacBook Air";
const binding = { accountId: "acct_1", origin: ORIGIN };
const env = { id: "my-cloud", name: "My Cloud", origin: ORIGIN };
const signedIn = (accountId = "acct_1", origin = ORIGIN) => ({ status: "connected", accountId, origin });
const signedOut = { status: "signed-out", accountId: null, origin: null };

test("the Cloud verdict: same account and machine run, anything else ends or pauses", () => {
  const connected = signedIn();
  assert.deepEqual(cloudLendingVerdict(binding, connected, env), { allow: true });
  assert.deepEqual(cloudLendingVerdict(binding, { status: "unavailable", accountId: "acct_1", origin: null }, env), { allow: true });
  assert.deepEqual(cloudLendingVerdict(binding, signedOut, env), { stop: "signed-out" });
  assert.deepEqual(cloudLendingVerdict(binding, null, env), { pause: "unverified" });
  assert.deepEqual(cloudLendingVerdict(binding, { status: "unavailable", accountId: null, origin: null }, env), { pause: "unverified" });
  assert.deepEqual(cloudLendingVerdict(binding, { ...connected, accountId: "acct_2" }, env), { stop: "account-changed" });
  assert.deepEqual(cloudLendingVerdict(binding, { ...connected, origin: OTHER }, env), { stop: "machine-changed" });
  assert.deepEqual(cloudLendingVerdict(binding, connected, { origin: "https://evil.example" }), { stop: "machine-changed" });
  assert.deepEqual(cloudLendingVerdict(binding, { status: "reauth-required", accountId: "acct_1", origin: null }, env), { pause: "reauth-required" });
  assert.deepEqual(cloudLendingVerdict(undefined, connected, env), { stop: "signed-out" });
});

test("the computer is named the way the person named it, and never left blank", async () => {
  assert.equal(await computerName({ platform: "linux", hostname: () => "jo-laptop.local" }), "jo-laptop");
  assert.equal(await computerName({ platform: "linux", hostname: () => "\u0000\n" }), "This computer");
  assert.equal(await computerName({ platform: "win32", hostname: () => "" }), "This computer");
});

async function scratch(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "laterdog-cloud-lending-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function cloudHome({ cloudHome = true, scopes = ["admin", "client"], paired = true, asleep = null, macEgress = false, macScreen = false, holder = null, carrying = null } = {}) {
  const reply = (value, status = 200, headers = {}) => ({
    ok: status < 400, status, headers: { get: name => headers[name.toLowerCase()] ?? null },
    body: (async function* () { yield Buffer.from(JSON.stringify(value)); })(),
  });
  const state = {
    paired, asleep, environmentId: randomUUID(), sessionId: randomUUID(), pollStatus: 200, restingHits: 0, holder, carrying,
    connects: [], secrets: [], actions: [], pairs: [], codes: new Set(), routes: new Set(), disconnects: 0, sent: [], answered: new Map(), queue: [], waiting: null, unmarked: [],
  };
  Object.defineProperty(state, "results", { get: () => state.sent.filter(id => state.answered.has(id)).map(id => state.answered.get(id)) });
  const nextJob = () => new Promise(resolve => {
    const timer = setTimeout(() => { if (state.waiting === wake) state.waiting = null; resolve(null); }, 200);
    const wake = job => { clearTimeout(timer); resolve(job); };
    state.waiting = wake;
  });
  state.push = (operation, by) => {
    const job = { id: randomUUID(), operation: { computer_id: state.connects.at(-1).id, ...operation }, ...(by ? { by } : {}) };
    state.sent.push(job.id);
    if (state.waiting) { const wake = state.waiting; state.waiting = null; wake(job); } else state.queue.push(job);
  };
  state.mint = () => { const code = randomUUID(); state.codes.add(code); return code; };
  state.fetch = async (url, init) => {
    const route = new URL(url).pathname;
    state.routes.add(route.replace(/\/api\/shared-computers\/[^/]+\//, "/api/shared-computers/:id/"));
    if (init?.headers?.["x-laterdog-lending"] !== "1") state.unmarked.push(route);
    if (state.asleep) {
      state.restingHits++;
      return reply({ error: "asleep", retryAfter: state.asleep }, 503, { "x-laterdog-home": "asleep", "retry-after": String(state.asleep) });
    }
    const body = init?.body ? JSON.parse(init.body) : {};
    if (route === "/api/auth/pair") {
      state.pairs.push(body);
      if (!state.codes.delete(body.code)) return reply({ error: "Invalid code" }, 400);
      state.paired = true;
      state.sessionId = randomUUID();
      return reply({ ok: true });
    }
    if (route === "/api/auth/session") return state.paired ? reply({ kind: "session", id: state.sessionId, scopes, ...(cloudHome ? { cloudHome: true } : {}) }) : reply({ error: "unauthorized" }, 401);
    if (route === "/.well-known/laterdog/environment") return reply({ environmentId: state.environmentId, capabilities: { sharedComputers: true, ...(macEgress ? { macEgress: true } : {}), ...(macScreen ? { macScreen: true } : {}) } });
    if (route === "/api/shared-computers/connect") {
      state.connects.push(body); state.secrets.push(init.headers["x-laterdog-computer-secret"]); state.actions.push(init.headers["x-laterdog-computer-actions"]);
      return reply({ ok: true });
    }
    if (route.endsWith("/poll")) {
      if (state.pollStatus !== 200) return reply({ error: "Forbidden" }, state.pollStatus);
      const job = state.queue.shift() ?? await nextJob();
      init?.signal?.throwIfAborted();
      return reply({ job, ...(state.holder ? { egress: state.holder } : {}), ...(state.carrying === null ? {} : { carrying: state.carrying }) });
    }
    if (route.endsWith("/lease")) return reply({ active: true });
    if (route.endsWith("/result")) { state.answered.set(body.jobId, body.result); return reply({ ok: true }); }
    if (route.endsWith("/disconnect")) { state.disconnects++; return reply({ ok: true }); }
    throw new Error(`no route ${route}`);
  };
  return state;
}

async function hangingDriver(dir) {
  const calls = path.join(dir, "driver-calls.log");
  const pid = path.join(dir, "driver.pid");
  const script = path.join(dir, "driver.mjs");
  await writeFile(script, `import readline from 'node:readline'; import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid));
readline.createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(!m.id)return;
if(m.method==='tools/call'){ const a=m.params.arguments??{}; fs.appendFileSync(${JSON.stringify(calls)}, (m.params.name==='set_agent_cursor_enabled'?m.params.name+':'+a.enabled+':'+a.session:m.params.name==='start_session'?m.params.name+':'+(a.cursor_theme?.theme_id??''):m.params.name)+'\\n'); if(m.params.name==='drag') return; }
const result=m.params?.name==='get_desktop_state'?{content:[{type:'image',mimeType:'image/png',data:'cGljdHVyZQ=='}]}:m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'drag'},{name:'click'}]}:m.params?.name==='start_session'?{content:[{type:'text',text:'ok'}],structuredContent:{session:m.params.arguments?.session||'implicit'}}:{content:[{type:'text',text:'ok'}]};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'); });`);
  return { connection: { mcpCommand: process.execPath, mcpArgs: [script] }, calls, pid };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wakeAndPair = server => { server.asleep = null; return { origin: ORIGIN, code: server.mint(), expiresAt: Date.now() + 60_000 }; };

async function lendingFixture(t, options = {}) {
  const dir = await scratch(t);
  const homeDir = path.join(dir, "home");
  await mkdir(homeDir);
  await writeFile(path.join(homeDir, "plan.md"), "from the Mac");
  const server = cloudHome(options.server);
  const file = path.join(dir, "profile", "computer-sharing.json");
  let cloud = "cloud" in options ? options.cloud : signedIn();
  let maintainerChecks = 0, primes = 0, pairings = 0;
  const summaries = [];
  const leases = [];
  const driver = await hangingDriver(dir);
  const pair = options.pair ?? wakeAndPair;
  const make = () => {
    const sharing = createComputerSharing({
      file, fetch: (...args) => server.fetch(...args), environments: options.environments ?? (() => [env]),
      enabled: async () => { maintainerChecks++; return false; },
      cloud: () => cloud, home: homeDir, computerName: () => MAC, retryMs: 50,
      primeAccess: () => { primes++; },
      pairCloud: async () => { pairings++; return pair(server); },
      cuaConnection: async () => driver.connection,
      hostControl: async id => { leases.push(`acquire:${id}`); return { renew: async () => {}, release: async () => { leases.push(`release:${id}`); } }; },
      ...(options.clock ? { clock: options.clock } : {}),
      onChange: summary => summaries.push(summary),
      ...(options.presence ? { presence: options.presence } : {}),
      ...(options.egress ? { egress: options.egress } : {}),
      ...(options.macScreen ? { macScreen: options.macScreen } : {}),
    });
    t.after(() => sharing.close());
    return sharing;
  };
  const sharing = make();
  sharing.start({ maintainer: false });
  return {
    dir, file, homeDir, server, sharing, make, driver, summaries, leases,
    saved: async () => JSON.parse(await readFile(file, "utf8")),
    maintainerChecks: () => maintainerChecks, primes: () => primes, pairings: () => pairings, setCloud: next => { cloud = next; },
  };
}
const connected = async (sharing, count, server, target = env) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (sharing.cloudState(target).connected && server.connects.length >= count) return;
    await delay(20);
  }
  assert.fail(`never connected: ${JSON.stringify(sharing.cloudState(target))}`);
};
const until = async (check, what, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await delay(20); }
  assert.fail(`timed out waiting for ${what}`);
};
const output = result => JSON.parse(result.content[0].text);
const dragging = driver => until(async () => (await readFile(driver.calls, "utf8").catch(() => "")).includes("drag"), "the drag to start");

test("a Mac signed in to later.dog Cloud connects to My Cloud by itself: its home, apps and a terminal, nothing to pick", async t => {
  const { homeDir, server, sharing, maintainerChecks, primes, pairings, summaries, saved } = await lendingFixture(t);
  await connected(sharing, 1, server);
  const [connect] = server.connects;
  assert.equal(connect.name, MAC);
  assert.equal(connect.home, true);
  assert.equal(connect.environmentId, server.environmentId);
  assert.deepEqual(connect.folders.map(({ name, write }) => ({ name, write })), [{ name: "Home", write: true }]);
  assert.deepEqual([connect.terminal, connect.computer], [true, true]);
  assert.deepEqual(sharing.cloudState(env), { on: true, presence: true, name: MAC, enabled: true, busy: false, connected: true });
  const folder_id = connect.folders[0].id;
  server.push({ action: "read_file", folder_id, path: "~/plan.md" });
  server.push({ action: "read_file", folder_id, path: path.join(homeDir, "plan.md") });
  server.push({ action: "run_command", command: "cat plan.md" });
  await until(() => server.results.length === 3, "three results");
  assert.equal(output(server.results[0]).content, "from the Mac");
  assert.equal(output(server.results[1]).content, "from the Mac");
  const ran = output(server.results[2]);
  assert.deepEqual([ran.exitCode, ran.output, ran.running], [0, "from the Mac", false]);
  assert.equal(maintainerChecks(), 0, "My Cloud never depends on the maintainer flag");
  assert.equal(pairings(), 0);
  assert.equal(primes(), 1, "macOS asks about Downloads, Desktop and Documents once, up front");
  assert.ok(summaries.some(summary => summary.lending.includes(env.id)));
  assert.deepEqual(sharing.activity(env.id).map(entry => [entry.action, entry.ok]).sort(), [["read_file", true], ["read_file", true], ["run_command", true]]);
  const record = (await saved()).records[env.id];
  assert.equal(record.home, true);
  assert.deepEqual(record.cloud, binding);
  assert.deepEqual([record.sessionId, record.environmentId], [server.sessionId, server.environmentId]);
  assert.equal(record.folders[0].path, await realpath(homeDir));
  assert.equal((await saved()).homeOff, undefined);
});

test("the whole home is shared, but never its keys and secrets, and nothing outside it", async t => {
  const { homeDir, server, sharing } = await lendingFixture(t);
  await mkdir(path.join(homeDir, ".ssh"));
  await writeFile(path.join(homeDir, ".ssh", "id_ed25519"), "private key");
  await connected(sharing, 1, server);
  const folder_id = server.connects[0].folders[0].id;
  server.push({ action: "read_file", folder_id, path: "~/.ssh/id_ed25519" });
  server.push({ action: "read_file", folder_id, path: "/etc/hosts" });
  server.push({ action: "list_files", folder_id, path: "~" });
  await until(() => server.results.length === 3, "three results");
  assert.equal(server.results[0].isError, true);
  assert.match(server.results[0].content[0].text, /cannot be accessed/);
  assert.equal(server.results[1].isError, true);
  assert.equal(server.results[1].content[0].text, "later.dog can only use files in this computer's home folder.");
  assert.deepEqual(output(server.results[2]).entries.find(entry => entry.name === ".ssh"), { name: ".ssh", type: "protected" });
});

test("nothing connects without a verified later.dog Cloud sign-in for this exact machine; signing in connects by itself", async t => {
  for (const cloud of [null, signedOut, { status: "unavailable", accountId: "acct_1", origin: null }, signedIn("acct_1", OTHER)]) {
    const { server, sharing } = await lendingFixture(t, { cloud });
    await delay(100);
    assert.equal(server.connects.length, 0);
    assert.deepEqual([sharing.cloudState(env).on, sharing.cloudState(env).enabled], [true, false]);
  }
  const { server, sharing, setCloud } = await lendingFixture(t, { cloud: signedOut });
  setCloud(signedIn());
  sharing.cloudChanged();
  await connected(sharing, 1, server);
});

test("never connects to a server that is not the person's own Cloud home", async t => {
  for (const options of [{ cloudHome: false }, { scopes: ["client"] }]) {
    const { server, sharing, pairings } = await lendingFixture(t, { server: options });
    await until(() => sharing.cloudState(env).problem === "not-cloud", "not-cloud");
    assert.equal(server.connects.length, 0);
    assert.equal(pairings(), 0);
  }
});

test("a Mac that was never paired pairs itself with the person's Cloud sign-in; a refused request later never re-pairs", async t => {
  const { server, sharing, pairings } = await lendingFixture(t, { server: { paired: false } });
  await connected(sharing, 1, server);
  assert.equal(pairings(), 1);
  assert.deepEqual(server.pairs.map(({ label, cookie }) => ({ label, cookie })), [{ label: MAC, cookie: true }]);
  assert.equal(server.codes.size, 0, "the code it was given is the code it used");
  server.pollStatus = 403;
  await until(() => sharing.cloudState(env).problem === "waiting", "the refusal");
  await delay(300);
  assert.equal(pairings(), 1);
  assert.equal(server.pairs.length, 1);
  server.pollStatus = 200;
  await until(() => sharing.cloudState(env).connected, "reconnect");
});

test("pairing that can't happen is not retried in a loop, and a code for another machine is never used", async t => {
  {
    const { server, sharing, pairings } = await lendingFixture(t, { server: { paired: false }, pair: () => null });
    await until(() => sharing.cloudState(env).problem === "connect-first", "connect-first");
    await delay(400);
    assert.equal(pairings(), 1);
    assert.equal(server.connects.length, 0);
  }
  {
    const { server, sharing, pairings } = await lendingFixture(t, { server: { paired: false }, pair: server => ({ origin: OTHER, code: server.mint() }) });
    await until(() => pairings() === 1 && sharing.cloudState(env).problem === "connect-first", "connect-first");
    assert.equal(server.pairs.length, 0);
    assert.equal(server.connects.length, 0);
  }
});

test("the first connect while My Cloud rests pairs right away, which wakes it", async t => {
  const { server, sharing, pairings } = await lendingFixture(t, { server: { asleep: 1 } });
  await connected(sharing, 1, server);
  assert.equal(pairings(), 1);
  assert.equal(server.pairs.length, 1);
});

test("once paired, a resting Cloud is left to rest: the Mac waits as long as it's told, then reconnects", async t => {
  const { server, sharing, pairings } = await lendingFixture(t);
  await connected(sharing, 1, server);
  server.asleep = 1;
  await until(() => sharing.cloudState(env).problem === "asleep", "asleep");
  assert.equal(sharing.cloudState(env).error, "My Cloud is resting.");
  assert.equal(sharing.cloudState(env).enabled, true);
  const hits = server.restingHits;
  await delay(500);
  assert.equal(server.restingHits, hits, "no request before My Cloud said to come back");
  server.asleep = null;
  await connected(sharing, 2, server);
  assert.equal(pairings(), 0);
  assert.equal(server.connects[1].id, server.connects[0].id);
});

test("turning it off is instant and remembered; turning it on again reconnects with the same connection", async t => {
  const { server, sharing, make, driver, summaries, leases, primes, setCloud, saved } = await lendingFixture(t);
  await connected(sharing, 1, server);
  server.push({ action: "computer_call", tool_name: "drag", arguments: {} });
  await dragging(driver);
  assert.equal(sharing.cloudState(env).busy, true);
  assert.ok(summaries.some(summary => summary.busy?.env === env.id), "the indicator heard that My Cloud is using the Mac");
  const pid = Number(await readFile(driver.pid, "utf8"));
  const off = sharing.setHome(false);
  assert.deepEqual([sharing.cloudState(env).on, sharing.cloudState(env).enabled], [false, false]);
  await off;
  await until(() => !alive(pid), "the driver transport to be closed");
  await until(() => leases.some(entry => entry.startsWith("release:")), "the screen lease to be released");
  await until(() => server.disconnects >= 1, "My Cloud to be told");
  server.push({ action: "computer_call", tool_name: "click", arguments: {} });
  await delay(300);
  assert.equal((await readFile(driver.calls, "utf8")).trim(), "drag");
  await until(() => isDeepStrictEqual(summaries.at(-1), { lending: [], busy: null, connected: false, sendingPictures: false, screen: null }), "the indicator to show the Mac is no longer lent");
  assert.equal((await saved()).homeOff, true);
  setCloud(signedOut);
  sharing.cloudChanged();
  setCloud(signedIn());
  sharing.cloudChanged();
  await delay(200);
  assert.equal(server.connects.length, 1, "signing in again doesn't turn it back on");
  sharing.close();
  const next = make();
  next.start({ maintainer: false });
  await delay(200);
  assert.equal(server.connects.length, 1, "the next launch remembers it's off");
  assert.equal(next.cloudState(env).on, false);
  await next.setHome(true);
  await connected(next, 2, server);
  assert.equal(server.connects[1].id, server.connects[0].id);
  assert.equal(server.secrets[1], server.secrets[0]);
  assert.equal(primes(), 1, "macOS isn't asked again");
  assert.equal((await saved()).homeOff, undefined);
});

test("signing out ends it at once and cancels what's running; signing back in to the same account reconnects by itself", async t => {
  const { server, sharing, driver, leases, setCloud, primes } = await lendingFixture(t);
  await connected(sharing, 1, server);
  server.push({ action: "computer_call", tool_name: "drag", arguments: {} });
  await dragging(driver);
  const pid = Number(await readFile(driver.pid, "utf8"));
  setCloud(signedOut);
  sharing.cloudChanged();
  const state = sharing.cloudState(env);
  assert.deepEqual([state.on, state.enabled, state.problem], [true, false, "signed-out"]);
  await until(() => !alive(pid), "the driver transport to be closed");
  await until(() => leases.some(entry => entry.startsWith("release:")), "the screen lease to be released");
  assert.ok(server.disconnects >= 1);
  setCloud(signedIn());
  sharing.cloudChanged();
  await connected(sharing, 2, server);
  assert.equal(server.connects[1].id, server.connects[0].id);
  assert.equal(server.secrets[1], server.secrets[0]);
  assert.equal(primes(), 1);
});

test("another later.dog account gets a fresh connection, a new Cloud machine is picked up, and a sign-in that needs renewing only pauses", async t => {
  {
    const { server, sharing, setCloud, saved } = await lendingFixture(t);
    await connected(sharing, 1, server);
    setCloud(signedIn("acct_2"));
    sharing.cloudChanged();
    await connected(sharing, 2, server);
    assert.notEqual(server.connects[1].id, server.connects[0].id);
    assert.notEqual(server.secrets[1], server.secrets[0]);
    assert.ok(server.disconnects >= 1, "the other account's Cloud stops seeing this Mac");
    assert.equal((await saved()).records[env.id].cloud.accountId, "acct_2");
  }
  {
    const environments = [env];
    const { server, sharing, setCloud } = await lendingFixture(t, { environments: () => environments });
    await connected(sharing, 1, server);
    const moved = { id: "my-cloud-2", name: "My Cloud", origin: OTHER };
    environments.push(moved);
    setCloud(signedIn("acct_1", OTHER));
    sharing.cloudChanged();
    await connected(sharing, 2, server, moved);
    assert.deepEqual([sharing.cloudState(env).enabled, sharing.cloudState(env).problem], [false, "machine-changed"]);
    assert.notEqual(server.connects[1].id, server.connects[0].id);
  }
  {
    const { server, sharing, setCloud } = await lendingFixture(t);
    await connected(sharing, 1, server);
    setCloud({ status: "reauth-required", accountId: "acct_1", origin: null });
    sharing.cloudChanged();
    const state = sharing.cloudState(env);
    assert.deepEqual([state.enabled, state.connected, state.problem], [true, false, "paused"]);
    assert.ok(server.disconnects >= 1, "My Cloud stops seeing it while paused");
    setCloud(signedIn());
    sharing.cloudChanged();
    await connected(sharing, 2, server);
    assert.equal(server.connects[1].id, server.connects[0].id);
  }
});

test("a replaced machine at the same address is picked up by itself", async t => {
  const { server, sharing, make, saved } = await lendingFixture(t);
  await connected(sharing, 1, server);
  sharing.close();
  server.environmentId = randomUUID();
  const next = make();
  next.start({ maintainer: false });
  await connected(next, 2, server);
  assert.equal(server.connects[1].environmentId, server.environmentId);
  assert.equal(server.connects[1].id, server.connects[0].id);
  assert.equal((await saved()).records[env.id].environmentId, server.environmentId);
});

test("several changes at once still make one connection", async t => {
  const { server, sharing } = await lendingFixture(t);
  sharing.cloudChanged();
  sharing.cloudChanged();
  sharing.cloudChanged();
  await connected(sharing, 1, server);
  await delay(200);
  assert.equal(server.connects.length, 1);
});

test("quitting the app pauses; it never turns the Mac off, even mid-reconnect", async t => {
  const { server, sharing, make } = await lendingFixture(t);
  await connected(sharing, 1, server);
  const answer = server.fetch;
  let identityStarted;
  const started = new Promise(resolve => { identityStarted = resolve; });
  server.fetch = async (url, init) => {
    if (new URL(url).pathname === "/api/auth/session") { identityStarted(); await delay(200); }
    return answer(url, init);
  };
  sharing.close();
  const restarted = make();
  restarted.start({ maintainer: false });
  await started;
  restarted.close();
  await delay(400);
  server.fetch = answer;
  const after = make();
  assert.deepEqual([after.cloudState(env).on, after.cloudState(env).enabled], [true, true], "the next launch still connects");
});

function trayHost(options = {}) {
  const trays = [], chosen = [];
  class Tray {
    constructor(_image, guid) { this.guid = guid; this.destroyed = false; this.title = ""; this.menu = null; this.draws = 0; trays.push(this); }
    on() {} setToolTip(value) { this.tip = value; } setTitle(value) { this.title = value; }
    setContextMenu(menu) { this.menu = menu; this.draws += 1; } isDestroyed() { return this.destroyed; } destroy() { this.destroyed = true; }
  }
  const Menu = { buildFromTemplate: items => items };
  const nativeImage = { createFromPath: () => ({ resize: () => ({}) }) };
  const indicator = createLendingIndicator({
    Tray, Menu, nativeImage, iconPath: "icon.png", device: "Mac", pinned: true, lingerMs: 50,
    onStop: () => chosen.push("off"), onOpen: () => chosen.push("settings"), onShare: on => chosen.push(`share:${on}`),
    onShow: () => chosen.push("open"), onQuit: () => chosen.push("quit"), ...options,
  });
  const tray = () => trays.at(-1);
  return {
    indicator, trays, chosen, tray,
    labels: () => tray().menu.filter(item => item.label).map(item => item.label),
    choose: label => tray().menu.find(item => item.label === label).click(),
  };
}
const screenIs = (viewers = [], shared = true) => ({ shared, viewers });
const lent = (changes = {}) => ({ lending: true, busy: false, connected: true, screen: screenIs(), ...changes });
const IDLE = "No one is watching or using this Mac";

test("while the Mac is lent to My Cloud its menu bar item stays, and names a dog only while one is using the Mac", async () => {
  const host = trayHost();
  host.indicator.update({ lending: false, busy: false });
  assert.equal(host.trays.length, 0, "nothing while the Mac is not lent");
  host.indicator.update(lent());
  assert.equal(host.trays.length, 1, "there as soon as My Cloud may use the Mac");
  assert.match(host.tray().guid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "macOS keeps its place in the menu bar");
  assert.equal(host.tray().title, "");
  assert.equal(host.tray().tip, `later.dog: ${IDLE}`);
  assert.deepEqual(host.labels(), [IDLE, "Stop screen sharing", "Turn off for this Mac", "Open later.dog", "later.dog Cloud settings…", "Quit later.dog"]);
  for (const label of ["Turn off for this Mac", "Open later.dog", "later.dog Cloud settings…", "Quit later.dog"]) host.choose(label);
  assert.deepEqual(host.chosen, ["off", "open", "settings", "quit"]);
  const draws = host.tray().draws;
  host.indicator.update(lent());
  assert.equal(host.tray().draws, draws, "an unchanged state leaves an open menu alone");
  host.indicator.update(lent({ busy: true }));
  assert.equal(host.tray().title, "In use");
  assert.equal(host.tray().tip, "later.dog: My Cloud is using this Mac");
  assert.equal(host.tray().menu[0].label, "My Cloud is using this Mac");
  host.indicator.describe({ name: "Rex", step: "clicking Save in Notes" });
  assert.equal(host.tray().title, "Rex");
  assert.equal(host.tray().menu[0].label, "Rex \u00b7 clicking Save in Notes");
  host.indicator.describe(null);
  host.indicator.update(lent());
  host.indicator.update(lent({ busy: true }));
  await delay(100);
  assert.equal(host.tray().title, "In use", "a quick next step keeps saying the Mac is in use");
  host.indicator.update(lent());
  assert.equal(host.tray().title, "In use");
  await delay(100);
  assert.deepEqual([host.tray().title, host.labels()[0], host.tray().destroyed, host.trays.length], ["", IDLE, false, 1]);
  host.indicator.update(lent({ connected: false }));
  assert.equal(host.labels()[0], "Not connected to My Cloud");
  host.indicator.update({ lending: false, busy: true });
  assert.equal(host.tray().destroyed, true, "gone as soon as lending is off");
});

test("on other computers the item shows only while My Cloud is using it, lingers between steps and says nothing about screens", async () => {
  const host = trayHost({ device: "computer", pinned: false });
  host.indicator.update({ lending: true, busy: false, connected: true });
  assert.equal(host.trays.length, 0, "nothing while My Cloud is only allowed to");
  host.indicator.update({ lending: true, busy: true, connected: true });
  assert.equal(host.tray().guid, undefined);
  assert.equal(host.tray().title, "In use");
  assert.deepEqual(host.labels(), ["My Cloud is using this computer", "Turn off for this computer", "later.dog Cloud settings…"]);
  host.indicator.update({ lending: true, busy: false, connected: true });
  host.indicator.update({ lending: true, busy: true, connected: true });
  await delay(100);
  assert.deepEqual([host.trays.length, host.tray().destroyed], [1, false], "a quick next step keeps the same item");
  host.indicator.update({ lending: true, busy: false, connected: true });
  await delay(100);
  assert.equal(host.tray().destroyed, true, "gone once My Cloud is done");
});

test("a person watching or controlling is said beside a dog's job, never hidden behind it", () => {
  const phone = { by: "later.dog for iPhone", controlling: false };
  const laptop = { by: "Safari on Mac", controlling: true };
  const host = trayHost();
  host.indicator.update(lent({ screen: screenIs([phone]) }));
  assert.equal(host.tray().title, "Watched");
  assert.equal(host.labels()[0], "later.dog for iPhone is watching this Mac");
  host.indicator.update(lent({ busy: true, screen: screenIs([phone]) }));
  host.indicator.describe({ name: "Rex", step: "clicking Save in Notes" });
  assert.equal(host.tray().title, "Watched \u00b7 Rex");
  assert.deepEqual(host.labels().slice(0, 2), ["later.dog for iPhone is watching this Mac", "Rex \u00b7 clicking Save in Notes"]);
  assert.equal(host.tray().tip, "later.dog: later.dog for iPhone is watching this Mac. Rex \u00b7 clicking Save in Notes");
  host.indicator.update(lent({ busy: true, screen: screenIs([phone, laptop]) }));
  assert.equal(host.tray().title, "Controlled \u00b7 Rex", "one person controlling outranks another only watching");
  assert.deepEqual(host.labels().slice(0, 3), ["later.dog for iPhone is watching this Mac", "Safari on Mac is controlling this Mac", "Rex \u00b7 clicking Save in Notes"]);
  host.indicator.update(lent({ busy: true }));
  assert.equal(host.tray().title, "Rex");
});

test("pictures of the screen going to My Cloud are never shown as a Mac nobody is using", async () => {
  const pictured = "My Cloud is getting a live picture of this Mac's screen";
  const host = trayHost();
  host.indicator.update(lent({ sendingPictures: true }));
  assert.equal(host.tray().title, "Live picture");
  assert.equal(host.tray().tip, `later.dog: ${pictured}`);
  assert.equal(host.labels()[0], pictured);
  assert.ok(!host.labels().includes(IDLE));
  host.indicator.update(lent({ busy: true, sendingPictures: true }));
  assert.equal(host.tray().title, "In use");
  assert.deepEqual(host.labels().slice(0, 2), ["My Cloud is using this Mac", pictured]);
  host.indicator.update(lent({ sendingPictures: true, screen: screenIs([{ by: "later.dog for iPhone", controlling: false }]) }));
  assert.equal(host.tray().title, "Watched \u00b7 In use");
  host.indicator.update(lent());
  await delay(100);
  assert.deepEqual([host.tray().title, host.labels()[0]], ["", IDLE]);
});

test("the menu bar item stops screen sharing and turns it back on", () => {
  const host = trayHost();
  host.indicator.update(lent());
  host.choose("Stop screen sharing");
  host.indicator.update(lent({ screen: screenIs([], false) }));
  assert.deepEqual(host.labels().slice(0, 3), [IDLE, "Screen sharing is off", "Allow screen sharing"]);
  assert.equal(host.tray().tip, `later.dog: ${IDLE}. Screen sharing is off`);
  host.choose("Allow screen sharing");
  assert.deepEqual(host.chosen, ["share:false", "share:true"]);
});

function presenceWatch(shown = () => true) {
  const rendered = [], described = [];
  const presence = createMacPresence({ shown: () => shown(), lingerMs: 30, render: state => rendered.push(state), describe: state => described.push(state) });
  return { presence, rendered, described };
}
const driverCalls = async driver => (await readFile(driver.calls, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);

test("the dog's name reaches the pill and the menu bar, and its cursor turns on before its first click and off once it's done", async t => {
  const watch = presenceWatch();
  const { server, sharing, driver, summaries } = await lendingFixture(t, { presence: watch.presence });
  await connected(sharing, 1, server);
  server.push({ action: "computer_call", tool_name: "click", arguments: { x: 10, y: 10 } }, "Rex\u0000");
  server.push({ action: "computer_call", tool_name: "click", arguments: { x: 20, y: 20 } }, "Rex");
  await until(() => server.results.length === 2, "both clicks");
  assert.deepEqual((await driverCalls(driver)).slice(0, 4), ["start_session:cua.default", "set_agent_cursor_enabled:true:implicit", "click", "click"]);
  assert.ok(summaries.some(summary => summary.busy?.by === "Rex"), "the Mac knows which dog is using it");
  assert.deepEqual(watch.described.find(Boolean), { name: "Rex", step: "clicking", screen: true, point: { x: 10, y: 10 } });
  assert.deepEqual(watch.rendered.find(Boolean), watch.described.find(Boolean));
  await until(async () => (await driverCalls(driver)).at(-1) === "set_agent_cursor_enabled:false:implicit", "the cursor to turn off");
  assert.equal(watch.rendered.at(-1), null);
  assert.equal(watch.described.at(-1), null);
  server.push({ action: "run_command", command: "true" }, "Rex");
  await until(() => server.results.length === 3, "the command");
  assert.equal((await driverCalls(driver)).filter(call => call.startsWith("start_session")).length, 1, "no cursor for a command");
  assert.ok(watch.described.some(state => state?.step === "running a command" && state.screen === false));
});

test("Show what dogs do on this Mac is on by default and remembered off across launches; off means no pill and no cursor, but the menu bar still names the dog", async t => {
  let current = null;
  const watch = presenceWatch(() => current?.presenceShown() !== false);
  const { server, sharing, driver, make, saved } = await lendingFixture(t, { presence: watch.presence });
  current = sharing;
  await connected(sharing, 1, server);
  assert.equal(sharing.presenceShown(), true);
  sharing.setPresence(false);
  assert.equal(sharing.cloudState(env).presence, false);
  assert.equal((await saved()).presenceOff, true);
  server.push({ action: "computer_call", tool_name: "click", arguments: {} }, "Rex");
  await until(() => server.results.length === 1, "the click");
  assert.deepEqual(await driverCalls(driver), ["click"]);
  assert.deepEqual(watch.rendered, []);
  assert.equal(watch.described.find(Boolean)?.name, "Rex");
  sharing.close();
  const next = make();
  assert.equal(next.presenceShown(), false, "the next launch remembers it");
  next.setPresence(true);
  assert.equal((await saved()).presenceOff, undefined);
  assert.equal(next.cloudState(env).presence, true);
});

test("every request the Mac makes is marked, pairing included, so it never wakes My Cloud or keeps it awake", async t => {
  const { server, sharing } = await lendingFixture(t, { server: { paired: false } });
  await connected(sharing, 1, server);
  server.push({ action: "read_file", folder_id: server.connects[0].folders[0].id, path: "plan.md" });
  await until(() => server.results.length === 1, "a result");
  await sharing.setHome(false);
  await until(() => server.disconnects >= 1, "the disconnect");
  assert.deepEqual([...server.routes].sort(), [
    "/.well-known/laterdog/environment", "/api/auth/pair", "/api/auth/session", "/api/shared-computers/:id/disconnect",
    "/api/shared-computers/:id/lease", "/api/shared-computers/:id/poll", "/api/shared-computers/:id/result", "/api/shared-computers/connect",
  ]);
  assert.deepEqual(server.unmarked, []);
});

function egressClient() {
  const calls = [];
  let up = false;
  return {
    calls, setUp: value => { up = value; },
    starts: () => calls.filter(call => call[0] === "start").map(call => call[1]),
    stops: () => calls.filter(call => call[0] === "stop").length,
    holders: () => calls.filter(call => call[0] === "homeHolds").map(call => call[1]),
    start: options => calls.push(["start", options]),
    stop: () => { up = false; calls.push(["stop"]); },
    homeHolds: holder => calls.push(["homeHolds", holder]),
    connected: () => up,
  };
}

test("a Mac with the internet tunnel says so when it connects, and an older Mac's header stays as it was", async t => {
  const egress = egressClient();
  const { server, sharing } = await lendingFixture(t, { egress, server: { macEgress: true } });
  await connected(sharing, 1, server);
  assert.ok(server.actions[0].split(",").includes("egress"));
  const older = await lendingFixture(t);
  await connected(older.sharing, 1, older.server);
  assert.ok(!older.server.actions[0].split(",").includes("egress"));
});

test("the internet tunnel starts only once a home that offers it has the Mac connected, and it carries the grant's own credentials", async t => {
  const egress = egressClient();
  const { server, sharing, saved } = await lendingFixture(t, { egress, server: { macEgress: true, carrying: true } });
  await connected(sharing, 1, server);
  await until(() => egress.starts().length === 1, "the tunnel to start");
  const [started] = egress.starts();
  const record = (await saved()).records[env.id];
  assert.deepEqual([started.origin, started.grantId, started.secret], [ORIGIN, record.id, record.secret]);
  assert.equal(started.live(), true, "the tunnel may retry while lending is connected");
  egress.setUp(true);
  await until(() => sharing.cloudState(env).egress === true, "the home to say this Mac carries the traffic");
  await sharing.setHome(false);
  assert.ok(egress.stops() >= 1, "turning lending off stops the tunnel");
  assert.equal(started.live(), false, "and its retries");
  assert.equal(sharing.cloudState(env).egress, undefined);
});

test("a home that does not offer the tunnel never gets one, though the Mac still says it could", async t => {
  const egress = egressClient();
  const { server, sharing } = await lendingFixture(t, { egress });
  await connected(sharing, 1, server);
  server.push({ action: "read_file", folder_id: server.connects[0].folders[0].id, path: "plan.md" });
  await until(() => server.results.length === 1, "a result");
  assert.deepEqual(egress.starts(), []);
  assert.ok(server.actions[0].split(",").includes("egress"));
});

test("what the home says about the tunnel in each poll reaches the tunnel, so a dead or replaced link is noticed", async t => {
  const egress = egressClient();
  const { server, sharing } = await lendingFixture(t, { egress, server: { macEgress: true, holder: "none" } });
  await connected(sharing, 1, server);
  await until(() => egress.holders().includes("none"), "the home's answer to arrive");
  server.holder = "other";
  await until(() => egress.holders().includes("other"), "the next answer to arrive");
});

test("signing out stops the tunnel with lending", async t => {
  const egress = egressClient();
  const { server, sharing, setCloud } = await lendingFixture(t, { egress, server: { macEgress: true } });
  await connected(sharing, 1, server);
  await until(() => egress.starts().length === 1, "the tunnel to start");
  setCloud(signedOut);
  sharing.cloudChanged();
  await until(() => egress.stops() >= 1, "the tunnel to stop");
  assert.equal(egress.starts()[0].live(), false);
});

test("the Mac says dogs' traffic leaves through it only while the home says so, not merely while the tunnel is up", async t => {
  const egress = egressClient();
  const { server, sharing } = await lendingFixture(t, { egress, server: { macEgress: true, holder: "this", carrying: false } });
  await connected(sharing, 1, server);
  await until(() => egress.starts().length === 1, "the tunnel to start");
  egress.setUp(true);
  await until(() => egress.holders().length >= 2, "two answers from the home");
  assert.equal(sharing.cloudState(env).egress, undefined, "the tunnel is up but the owner has the setting off");
  server.carrying = true;
  await until(() => sharing.cloudState(env).egress === true, "the owner to turn it on");
  egress.setUp(false);
  assert.equal(sharing.cloudState(env).egress, undefined, "a tunnel that dropped carries nothing");
  egress.setUp(true);
  server.carrying = false;
  await until(() => sharing.cloudState(env).egress === undefined, "the owner to turn it off again");
});

function screenLine() {
  const calls = [];
  let listener = () => {};
  let seen = [];
  return {
    starts: () => calls.filter(call => call[0] === "start").map(call => call[1]),
    stops: () => calls.filter(call => call[0] === "stop").length,
    shares: () => calls.filter(call => call[0] === "share").map(call => call[1]),
    start: options => calls.push(["start", options]),
    stop: () => calls.push(["stop"]),
    share: on => calls.push(["share", on]),
    watch: next => { listener = next; },
    viewers: () => seen,
    see: next => { seen = next; listener(); },
  };
}

test("the screen line starts once a home that offers it has the Mac connected, with the grant's own credentials, and stops with lending", async t => {
  const macScreen = screenLine();
  const { server, sharing, saved } = await lendingFixture(t, { macScreen, server: { macScreen: true } });
  await connected(sharing, 1, server);
  await until(() => macScreen.starts().length === 1, "the screen line to start");
  const [started] = macScreen.starts();
  const record = (await saved()).records[env.id];
  assert.deepEqual([started.origin, started.grantId, started.secret], [ORIGIN, record.id, record.secret]);
  assert.equal(started.live(), true, "it may open the screen while lending is connected");
  await sharing.setHome(false);
  assert.ok(macScreen.stops() >= 1, "turning lending off stops the screen line");
  assert.equal(started.live(), false, "and any screen it would open");
});

test("a home that does not offer the screen never gets a line from this Mac", async t => {
  const macScreen = screenLine();
  const { server, sharing } = await lendingFixture(t, { macScreen });
  await connected(sharing, 1, server);
  server.push({ action: "read_file", folder_id: server.connects[0].folders[0].id, path: "plan.md" });
  await until(() => server.results.length === 1, "a result");
  assert.deepEqual(macScreen.starts(), []);
});

test("who is watching reaches the menu bar the moment it changes, and a dog's preview pictures never read as a person watching", async t => {
  const macScreen = screenLine();
  const { server, sharing, summaries } = await lendingFixture(t, { macScreen, server: { macScreen: true } });
  await connected(sharing, 1, server);
  const phone = { by: "later.dog for iPhone", controlling: false };
  macScreen.see([phone]);
  assert.deepEqual(summaries.at(-1).screen, { shared: true, viewers: [phone] });
  assert.deepEqual([summaries.at(-1).lending, summaries.at(-1).connected], [[env.id], true]);
  macScreen.see([]);
  assert.deepEqual(summaries.at(-1).screen, { shared: true, viewers: [] });
  const before = summaries.length;
  server.push({ action: "screen_frame" }, "Rex");
  await until(() => server.results.length === 1, "the preview picture");
  assert.ok(summaries.slice(before).every(summary => summary.busy === null && summary.screen.viewers.length === 0));
});

test("stopping screen sharing is remembered across launches, leaves lending and dog work alone, and turns back on", async t => {
  const macScreen = screenLine();
  const { server, sharing, make, saved, summaries, driver } = await lendingFixture(t, { macScreen, server: { macScreen: true } });
  await connected(sharing, 1, server);
  assert.equal(sharing.screenShared(), true);
  assert.deepEqual(macScreen.shares(), []);
  sharing.setScreenSharing(false);
  assert.equal(sharing.screenShared(), false);
  assert.deepEqual(macScreen.shares(), [false]);
  assert.equal((await saved()).screenOff, true);
  assert.equal(summaries.at(-1).screen.shared, false);
  assert.deepEqual(summaries.at(-1).lending, [env.id], "the Mac stays lent");
  server.push({ action: "screen_frame" }, "Rex");
  await until(() => server.results.length === 1, "the refused picture");
  assert.equal(server.results[0].isError, true);
  assert.match(server.results[0].content[0].text, /Screen sharing is turned off on this computer/);
  assert.deepEqual(await driverCalls(driver), [], "no picture of the screen is taken");
  server.push({ action: "computer_call", tool_name: "click", arguments: {} }, "Rex");
  await until(() => server.results.length === 2, "the dog's click");
  assert.deepEqual(await driverCalls(driver), ["click"]);
  await sharing.setHome(false);
  await sharing.setHome(true);
  assert.equal(sharing.screenShared(), false, "lending off and on again keeps sharing off");
  sharing.close();
  const next = make();
  assert.equal(next.screenShared(), false, "the next launch remembers it");
  assert.deepEqual(macScreen.shares().slice(1), [false], "and tells the screen line before it dials");
  next.setScreenSharing(true);
  assert.deepEqual(macScreen.shares().at(-1), true);
  assert.equal((await saved()).screenOff, undefined);
});

function heldClock() {
  const waiting = new Map();
  let last = 0;
  return {
    setTimeout: (run, ms) => { waiting.set(++last, { run, ms }); return last; },
    clearTimeout: id => { waiting.delete(id); },
    waits: () => [...waiting.values()].map(entry => entry.ms),
    elapse: () => { const due = [...waiting.values()]; waiting.clear(); for (const entry of due) entry.run(); },
  };
}

test("while pictures of the screen go to My Cloud the Mac says so, until a while after the last one", async t => {
  const macScreen = screenLine(), clock = heldClock();
  const { server, sharing, summaries } = await lendingFixture(t, { macScreen, clock, server: { macScreen: true } });
  await connected(sharing, 1, server);
  const picture = async () => {
    const before = server.results.length;
    server.push({ action: "screen_frame" }, "Rex");
    await until(() => server.results.length === before + 1, "the preview picture");
    return server.results.at(-1);
  };
  assert.equal(summaries.at(-1).sendingPictures, false);
  assert.equal((await picture()).png, "cGljdHVyZQ==");
  assert.deepEqual([summaries.at(-1).sendingPictures, summaries.at(-1).busy, summaries.at(-1).screen.viewers], [true, null, []]);
  const told = summaries.length;
  await picture();
  assert.equal(summaries.length, told, "a steady run of pictures redraws nothing");
  assert.deepEqual(clock.waits(), [8000], "only the last picture starts the quiet spell");
  clock.elapse();
  assert.equal(summaries.at(-1).sendingPictures, false);
  await picture();
  sharing.setScreenSharing(false);
  assert.deepEqual([summaries.at(-1).sendingPictures, clock.waits()], [false, []], "stopping screen sharing ends it at once");
  assert.equal((await picture()).isError, true);
  assert.equal(summaries.at(-1).sendingPictures, false, "a refused picture is not one that was sent");
  sharing.setScreenSharing(true);
  await picture();
  assert.equal(summaries.at(-1).sendingPictures, true);
  await sharing.setHome(false);
  assert.deepEqual([summaries.at(-1).sendingPictures, clock.waits()], [false, []]);
});

test("Stop screen sharing takes effect even when it can't be saved, and Allow waits until it can", async t => {
  const macScreen = screenLine();
  const { file, server, sharing, summaries, saved } = await lendingFixture(t, { macScreen, server: { macScreen: true } });
  await connected(sharing, 1, server);
  await mkdir(`${file}.tmp`);
  assert.throws(() => sharing.setScreenSharing(false), { code: "EISDIR" });
  assert.equal(sharing.screenShared(), false);
  assert.deepEqual(macScreen.shares(), [false], "open screens close and new ones are refused");
  assert.equal(summaries.at(-1).screen.shared, false, "and the menu bar says so");
  server.push({ action: "screen_frame" }, "Rex");
  await until(() => server.results.length === 1, "the refused picture");
  assert.equal(server.results[0].isError, true);
  assert.throws(() => sharing.setScreenSharing(true), { code: "EISDIR" });
  assert.equal(sharing.screenShared(), false, "it never reads On while screens are refused");
  assert.deepEqual(macScreen.shares(), [false]);
  await rm(`${file}.tmp`, { recursive: true });
  sharing.setScreenSharing(true);
  assert.equal(sharing.screenShared(), true);
  assert.deepEqual(macScreen.shares(), [false, true]);
  assert.equal((await saved()).screenOff, undefined);
});
