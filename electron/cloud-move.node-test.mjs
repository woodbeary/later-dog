import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import environments from "./environments.cjs";
import localOrigin from "./local-origin.cjs";
import { CLOUD_MOVE_LOCAL_ROUTES, cloudPageSenderAllowed, createCloudMove, mintOwnerCode, moveBlocked, moveFit, moveRefusal, moveSenderDestination, olderVersion, parseMoveEstimate } from "./cloud-move.mjs";
import { cloudPlanSnapshot } from "./cloud-account.mjs";
import { cloudPlanDisk, isCloudHomeEntry, myCloudOrigin } from "./cloud-home.mjs";

const ORIGIN = "https://laterdog-u-1a2b3c4d5e6f.fly.dev";
const MAGIC = Buffer.from("LATERDOG-WORKSPACE-1\n");
const UUID = () => "3f9c2a4e-8b1d-4c6e-9a7f-" + randomBytes(6).toString("hex");
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function desktop({ bytes = 5000, busy = false, exportError = null, routines, identity = {}, leftOnComputer } = {}) {
  const archive = Buffer.concat([MAGIC, randomBytes(bytes - MAGIC.length)]), calls = [];
  const id = UUID();
  return {
    archive, calls,
    request: async (route, init) => {
      calls.push([init.method, route, init.body ? JSON.parse(init.body) : undefined]);
      if (route.split("?")[0] === "/api/cloud-move/estimate") return json(200, { bots: 3, rooms: 1, chats: 7, bytes, files: 12, ...(routines === undefined ? {} : { routines }), ...identity });
      if (route === "/api/workspace-backup/status") return json(200, { busy, pendingRestore: false });
      if (route === "/api/workspace-backup/export") {
        if (exportError) return json(400, { error: exportError });
        return busy ? json(409, { error: "busy" }) : json(200, { id, bytes, summary: { bots: 3, files: 12, messages: 40, ...(leftOnComputer ? { leftOnComputer } : {}) } });
      }
      if (route === `/api/workspace-backup/download/${id}`) return new Response(archive, { status: 200, headers: { "content-length": String(bytes) } });
      return json(404, {});
    },
  };
}

function cloudFake({ freeBytes = 1024 ** 4, volumeBytes, empty = true, failPut = () => false, dropAnswer = () => false, loseAt = 0, busyRestores = 0, storedPart = 0, previewBots = 3, identity = {}, refuse = null, receivedFrom = null,
  partBytes = 1024, proxyLimit = Infinity } = {}) {
  const state = { freeBytes, upload: storedPart ? { sha256: "e".repeat(64), bytes: storedPart } : null, received: Buffer.alloc(storedPart), job: null, lastRestoreId: null, restarting: 0,
      previous: null, contents: { bots: 1, rooms: 0, chats: 0 }, empty, discards: 0, restoreAsks: [] },
    log = [], tokens = new Set();
  let lost = false;
  const fetchImpl = async (url, init = {}) => {
    init.signal?.throwIfAborted();
    const { pathname, searchParams } = new URL(url);
    const auth = new Headers(init.headers).get("authorization");
    log.push([init.method ?? "GET", pathname]);
    if (pathname === "/api/auth/pair") {
      assert.equal(JSON.parse(init.body).code, "ABCD-EFGH-JKLM");
      const token = `laterdog_sess_${randomBytes(8).toString("hex")}`; tokens.add(token);
      return json(200, { token });
    }
    if (!tokens.has(auth?.slice("Bearer ".length))) return json(401, { error: "unauthorized" });
    if (pathname === "/api/auth/logout") { tokens.delete(auth.slice("Bearer ".length)); return json(200, { ok: true }); }
    if (state.restarting > 0) { state.restarting--; throw new TypeError("fetch failed"); }
    if (refuse && pathname.startsWith("/api/cloud-move")) return json(refuse.status, refuse.body);
    if (pathname === "/api/cloud-move" && (init.method ?? "GET") === "GET") {
      return json(200, { ...identity, contents: state.contents, empty: state.empty, freeBytes: state.freeBytes, ...(volumeBytes ? { volumeBytes } : {}), previous: state.previous, job: state.job, pendingRestore: false, busy: false, ...(receivedFrom ? { receivedFrom } : {}),
        lastRestoreId: state.lastRestoreId, rolledBackId: null, partBytes: 1024,
        upload: state.upload && { ...state.upload, received: state.received.length } });
    }
    const body = init.body && !(init.body instanceof Uint8Array) ? JSON.parse(init.body) : undefined;
    if (pathname === "/api/cloud-move/discard") { state.discards++; if (state.job?.kind === "preview") state.job = null; return json(200, { ok: true }); }
    if (pathname === "/api/cloud-move/upload") {
      if (3 * body.bytes > state.freeBytes + state.received.length) return json(507, { error: "full", freeBytes: state.freeBytes, neededBytes: 3 * body.bytes });
      if (state.upload?.sha256 !== body.sha256) { state.upload = { sha256: body.sha256, bytes: body.bytes }; state.received = Buffer.alloc(0); }
      return json(200, { received: state.received.length, partBytes });
    }
    if (pathname.startsWith("/api/cloud-move/upload/")) {
      const offset = Number(searchParams.get("offset")), part = Buffer.from(init.body);
      if (Number(searchParams.get("length")) !== part.length) return json(411, { error: "Send each part with its length." });
      state.puts = [...(state.puts ?? []), part.length];
      if (part.length > proxyLimit) return new Response("<html><body><h1>413 Request Entity Too Large</h1></body></html>", { status: 413, headers: { "content-type": "text/html" } });
      if (failPut(offset)) throw new TypeError("fetch failed");
      if (offset + part.length <= state.received.length) return json(200, { received: state.received.length });
      if (offset !== state.received.length) return json(409, { error: "elsewhere", received: state.received.length });
      state.received = Buffer.concat([state.received, part]);
      const received = state.received.length;
      if (dropAnswer(offset)) throw new TypeError("fetch failed");
      if (loseAt && received === loseAt && !lost) { lost = true; state.received = state.received.subarray(0, received - part.length); }
      return json(200, { received });
    }
    if (pathname === "/api/cloud-move/preview") {
      const hash = createHash("sha256").update(state.received).digest("hex");
      assert.equal(hash, state.upload.sha256);
      assert.ok(body.password.length >= 12);
      state.previewAsk = body;
      state.job = { kind: "preview", state: "done", id: UUID(), summary: { bots: previewBots, messages: 40 } };
      return json(202, { job: { kind: "preview", state: "running" } });
    }
    if (pathname === "/api/cloud-move/restore") {
      state.restoreAsks.push(body.id);
      if (busyRestores-- > 0) return json(409, { error: "Another move step is running on your Cloud. Wait for it to finish." });
      assert.equal(body.id, state.job.id);
      state.previous = state.empty ? null : { createdAt: new Date().toISOString(), bots: 2, rooms: 0, chats: 4 };
      state.job = null; state.restarting = 2; state.lastRestoreId = body.id;
      state.contents = { bots: 3, rooms: 1, chats: 7 }; state.empty = false;
      return json(202, { job: { kind: "restore", state: "running" } });
    }
    return json(404, {});
  };
  return { state, log, tokens, fetchImpl };
}

const CLOUD = { id: "cloud", name: "My Cloud", origin: ORIGIN, kind: "cloud" };
function cloudDestination(options = {}) {
  return { ...CLOUD, grant: options.pairHome ?? (async () => ({ origin: ORIGIN, code: "ABCD-EFGH-JKLM", expiresAt: Date.now() + 60_000 })),
    disk: options.cloudDisk ?? (() => null), grow: options.growCloud ?? (async () => ({ supported: false })) };
}
function harness(options = {}) {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-cloud-move-test-"));
  const local = desktop(options.desktop), cloud = cloudFake(options.cloud), states = [];
  const dest = options.dest ?? cloudDestination(options);
  const engine = createCloudMove({
    localRequest: local.request, fetchImpl: cloud.fetchImpl, tempRoot: join(temp, "move"),
    availableBytes: async () => options.localFree ?? 1024 ** 4, sleep: async (_ms, signal) => signal?.throwIfAborted(), pollMs: 0, retryDelaysMs: [0, 0],
    ...(options.now ? { now: options.now } : {}), ...(options.growTimeoutMs !== undefined ? { growTimeoutMs: options.growTimeoutMs } : {}),
    onState: state => { states.push(state); options.onState?.(state, move); },
  });
  const move = { ...engine, move: copy => engine.move(dest, copy), restorePrevious: () => engine.restorePrevious(dest) };
  return { temp, local, cloud, states, move, engine, dest, done: () => rmSync(temp, { recursive: true, force: true }) };
}

test("moves this computer's archive in parts, waits out the restart, signs its session out and leaves no temporary file", async () => {
  const f = harness();
  try {
    const result = await f.move.move();
    assert.deepEqual(result, { phase: "done", action: "move", moved: { bots: 3, rooms: 1, chats: 7 }, previous: false, destination: CLOUD });
    assert.ok(f.cloud.state.received.equals(f.local.archive));
    assert.deepEqual([...new Set(f.states.map(state => state.phase))], ["preparing", "exporting", "uploading", "checking", "replacing", "restarting", "done"]);
    assert.equal(f.cloud.log.filter(([method, path]) => method === "PUT" && path.startsWith("/api/cloud-move/upload/")).length, 5);
    const exported = f.local.calls.find(([, route]) => route === "/api/workspace-backup/export")[2];
    assert.deepEqual(exported.clientState, {});
    assert.ok(exported.password.length >= 40);
    assert.equal(f.cloud.tokens.size, 0, "the move's session was signed out");
    assert.deepEqual(readdirSync(join(f.temp, "move")), []);
  } finally { f.done(); }
});

test("every route the slim move asks of this computer is one the desktop lets through", async () => {
  const f = harness();
  try {
    const result = await f.move.move({ profile: "cloud-move" });
    assert.equal(result.phase, "done");
    const routes = f.local.calls.map(([, route]) => route);
    assert.ok(routes.includes("/api/cloud-move/estimate?profile=cloud-move"));
    assert.deepEqual(routes.filter(route => !CLOUD_MOVE_LOCAL_ROUTES.test(route)), []);
  } finally { f.done(); }
});

test("an unexpected error on this computer is written to the log with its own words", async () => {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-cloud-move-test-"));
  const lines = [], cloud = cloudFake();
  try {
    const engine = createCloudMove({ localRequest: () => { throw new Error("This installation changed. Start the copy again."); }, fetchImpl: cloud.fetchImpl,
      tempRoot: join(temp, "move"), availableBytes: async () => 1024 ** 4, sleep: async () => {}, pollMs: 0, retryDelaysMs: [0, 0], log: line => lines.push(line) });
    const result = await engine.move(cloudDestination(), { profile: "cloud-move" });
    assert.equal(result.error.code, "network");
    assert.deepEqual(lines, ["cloud move: move stopped (network): This installation changed. Start the copy again."]);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("waits for a sleeping Cloud to wake, and gives up only after the wait runs out", async () => {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-cloud-move-test-"));
  const local = desktop(), cloud = cloudFake(), waits = [];
  let grants = 0, pairs = 0;
  const fetchImpl = async (url, init) => new URL(url).pathname === "/api/auth/pair" && ++pairs === 1 ? new Response("", { status: 502 }) : cloud.fetchImpl(url, init);
  const engine = createCloudMove({ localRequest: local.request, fetchImpl, tempRoot: join(temp, "move"), availableBytes: async () => 1024 ** 4,
    sleep: async ms => { waits.push(ms); }, pollMs: 0, retryDelaysMs: [0, 0], waitDelaysMs: [1, 2, 3, 4] });
  try {
    const waking = cloudDestination({ pairHome: async () => { if (++grants < 2) throw new Error("My Cloud is waking"); return { origin: ORIGIN, code: "ABCD-EFGH-JKLM", expiresAt: Date.now() + 60_000 }; } });
    assert.equal((await engine.move(waking, { profile: "cloud-move" })).phase, "done");
    assert.deepEqual(waits.slice(0, 2), [1, 2]);
    assert.equal(grants, 3);
    const asleep = cloudDestination({ pairHome: async () => { throw new Error("My Cloud is waking"); } });
    assert.equal((await engine.move(asleep, { profile: "cloud-move" })).error.code, "cloud_unavailable");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("waits for this computer's dogs to finish before packing the copy", async () => {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-cloud-move-test-"));
  const local = desktop(), cloud = cloudFake();
  let refusals = 0;
  const request = async (route, init) => route === "/api/workspace-backup/export" && refusals++ < 2 ? json(409, { error: "A dog is working." }) : local.request(route, init);
  const engine = createCloudMove({ localRequest: request, fetchImpl: cloud.fetchImpl, tempRoot: join(temp, "move"), availableBytes: async () => 1024 ** 4,
    sleep: async () => {}, pollMs: 0, retryDelaysMs: [0, 0], waitDelaysMs: [0, 0, 0] });
  try {
    assert.equal((await engine.move(cloudDestination(), { profile: "cloud-move" })).phase, "done");
    assert.equal(refusals, 3);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("a Cloud that already holds this computer's copy is not copied over again", async () => {
  const f = harness({ desktop: { identity: { environmentId: "env-mac" } }, cloud: { receivedFrom: { at: 1, environmentId: "env-mac" } } });
  try {
    f.cloud.state.contents = { bots: 3, rooms: 1, chats: 7 };
    const result = await f.move.move({ profile: "cloud-move", yieldToOtherComputer: true });
    assert.deepEqual(result.moved, { bots: 3, rooms: 1, chats: 7 });
    assert.equal(result.phase, "done");
    assert.equal(f.local.calls.some(([, route]) => route === "/api/workspace-backup/export"), false);
    assert.equal(puts(f), 0);
  } finally { f.done(); }
});

test("tells the caller once the copy is packed, before anything is uploaded", async () => {
  const f = harness();
  try {
    let seen = null;
    const result = await f.move.move({ profile: "cloud-move", onPacked: async () => { seen = { exported: f.local.calls.some(([, route]) => route === "/api/workspace-backup/export"), puts: puts(f) }; } });
    assert.equal(result.phase, "done");
    assert.deepEqual(seen, { exported: true, puts: 0 });
  } finally { f.done(); }
});

const puts = f => f.cloud.log.filter(([method, path]) => method === "PUT" && path.startsWith("/api/cloud-move/upload/")).length;
test("continues a dropped upload: a part whose answer was lost is sent again without being stored twice", async () => {
  let drops = 1;
  const f = harness({ cloud: { dropAnswer: offset => offset === 2048 && drops-- > 0 } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done", JSON.stringify(result));
    assert.ok(f.cloud.state.received.equals(f.local.archive));
    assert.equal(puts(f), 6);
  } finally { f.done(); }
});

test("continues from where the Cloud stands when it lost a part", async () => {
  const f = harness({ cloud: { loseAt: 2048 } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done", JSON.stringify(result));
    assert.ok(f.cloud.state.received.equals(f.local.archive));
    assert.equal(puts(f), 7);
  } finally { f.done(); }
});

test("an upload that keeps failing stops resumable, and moving again continues it without a second export", async () => {
  let failing = true;
  const f = harness({ cloud: { failPut: offset => failing && offset >= 3072 } });
  try {
    const first = await f.move.move();
    assert.equal(first.phase, "failed");
    assert.equal(first.error.code, "upload_failed");
    assert.equal(first.resumable, true);
    assert.equal(f.cloud.state.lastRestoreId, null, "nothing was replaced");
    assert.equal(f.cloud.tokens.size, 0);
    failing = false;
    const second = await f.move.move();
    assert.equal(second.phase, "done", JSON.stringify(second));
    assert.equal(f.local.calls.filter(([, route]) => route === "/api/workspace-backup/export").length, 1);
    assert.ok(f.cloud.state.received.equals(f.local.archive));
    assert.equal(first.error.committed, undefined);
  } finally { f.done(); }
});

test("a fresh copy packs again instead of reusing what an earlier try packed", async () => {
  let failing = true;
  const f = harness({ cloud: { failPut: offset => failing && offset >= 3072 } });
  try {
    assert.equal((await f.move.move({ profile: "cloud-move" })).error.code, "upload_failed");
    failing = false;
    let packed = 0;
    assert.equal((await f.move.move({ profile: "cloud-move", fresh: true, onPacked: async () => { packed++; } })).phase, "done");
    assert.equal(f.local.calls.filter(([, route]) => route === "/api/workspace-backup/export").length, 2);
    assert.equal(packed, 1);
  } finally { f.done(); }
});

test("stopping while My Cloud wakes up stops at once, with the real wait in place", async () => {
  const temp = mkdtempSync(join(tmpdir(), "laterdog-cloud-move-test-"));
  const local = desktop(), cloud = cloudFake();
  const engine = createCloudMove({ localRequest: local.request, fetchImpl: cloud.fetchImpl, tempRoot: join(temp, "move"), availableBytes: async () => 1024 ** 4,
    pollMs: 0, retryDelaysMs: [0, 0], waitDelaysMs: [60_000, 60_000] });
  try {
    const started = Date.now();
    const running = engine.move(cloudDestination({ pairHome: async () => { throw new Error("My Cloud is waking"); } }), { profile: "cloud-move" });
    await new Promise(resolve => setTimeout(resolve, 20));
    engine.cancel();
    const result = await running;
    assert.equal(result.error.code, "cancelled");
    assert.ok(Date.now() - started < 5_000);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("a proxy that refuses large parts gets smaller ones; one that refuses even 512 KB is named, with what to change, and the copy continues later", async () => {
  const MB = 1024 ** 2;
  const behind = harness({ desktop: { bytes: 8 * MB + 5000 }, cloud: { partBytes: 4 * MB, proxyLimit: MB } });
  try {
    const result = await behind.move.move();
    assert.equal(result.phase, "done", JSON.stringify(result.error));
    assert.ok(behind.cloud.state.received.equals(behind.local.archive));
    assert.deepEqual(behind.cloud.state.puts.slice(0, 3), [4 * MB, 2 * MB, MB]);
    assert.ok(behind.cloud.state.puts.slice(2).every(size => size <= MB), "every later part fits");
  } finally { behind.done(); }
  const tight = harness({ desktop: { bytes: 4 * MB }, cloud: { partBytes: 3 * MB, proxyLimit: 256 * 1024 } });
  try {
    const result = await tight.move.move();
    assert.equal(result.phase, "failed");
    assert.equal(result.error.code, "proxy_limit");
    assert.equal(result.error.partBytes, 512 * 1024);
    assert.match(result.error.message, /^A proxy in front of My Cloud refused a 512 KB upload\. Raise its request size limit \(nginx: client_max_body_size 64m\), then copy again\.$/);
    assert.deepEqual(tight.cloud.state.puts, [3 * MB, 1.5 * MB, 768 * 1024, 512 * 1024]);
    assert.equal(result.resumable, true);
    assert.equal(tight.cloud.state.restoreAsks.length, 0);
    assert.equal(tight.cloud.tokens.size, 0);
  } finally { tight.done(); }
  const declared = harness({ cloud: { refuse: null } });
  try {
    const fetchImpl = declared.cloud.fetchImpl;
    const big = createCloudMove({ localRequest: declared.local.request, tempRoot: join(declared.temp, "move"), availableBytes: async () => 1024 ** 4, sleep: async () => {}, pollMs: 0,
      fetchImpl: (url, init) => new URL(url).pathname === "/api/cloud-move/upload" ? Promise.resolve(json(413, { error: "This workspace is larger than the 10 GB a copy can carry." })) : fetchImpl(url, init) });
    assert.equal((await big.move(cloudDestination())).error.code, "too_large");
  } finally { declared.done(); }
});

test("refuses a Cloud without room before anything is uploaded, saying how much it needs", async () => {
  const f = harness({ cloud: { freeBytes: 10_000 } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "failed");
    assert.equal(result.error.code, "cloud_full");
    assert.equal(result.error.freeBytes, 10_000);
    assert.ok(result.error.neededBytes > 10_000);
    assert.equal(f.local.calls.filter(([, route]) => route === "/api/workspace-backup/export").length, 0);
    assert.equal(f.cloud.log.some(([method]) => method === "PUT"), false);
  } finally { f.done(); }
});

const GB = 1024 ** 3, MARGIN = 256 * 1024 ** 2;
test("a move is measured against the plan's largest disk when the disk grows, and against today's when it cannot", () => {
  const local = 3.4 * GB, free = 8.9 * GB;
  assert.deepEqual(moveFit({ localBytes: 1 * GB, freeBytes: free }), { fit: "now", neededBytes: 3 * GB + MARGIN, freeBytes: free });
  const grow = moveFit({ localBytes: local, freeBytes: free, disk: { maxBytes: 100 * GB, startBytes: 10 * GB } });
  assert.equal(grow.fit, "grow"); assert.equal(grow.sizeGb, 20); assert.equal(grow.maxBytes, 100 * GB);
  assert.deepEqual(moveFit({ localBytes: local, freeBytes: free, disk: { maxBytes: 10 * GB, startBytes: 10 * GB } }),
    { fit: "never", neededBytes: 3 * local + MARGIN, freeBytes: free, maxBytes: 10 * GB });
  assert.equal(moveFit({ localBytes: 40 * GB, freeBytes: 5 * GB, volumeBytes: 10 * GB, disk: { maxBytes: 100 * GB, volumeBytes: 10 * GB, largest: true } }).largest, true);
  assert.deepEqual(moveFit({ localBytes: local, freeBytes: free }), { fit: "never", neededBytes: 3 * local + MARGIN, freeBytes: free });
  assert.deepEqual(moveFit({ localBytes: local, freeBytes: free, volumeBytes: 10 * GB }), { fit: "never", neededBytes: 3 * local + MARGIN, freeBytes: free, volumeBytes: 10 * GB });
  assert.equal(moveFit({ localBytes: 10 * GB, freeBytes: 15 * GB, volumeBytes: 40 * GB, disk: { maxBytes: 100 * GB, startBytes: 10 * GB } }).sizeGb, 60);
  assert.equal(moveFit({ localBytes: 28 * GB, freeBytes: 15 * GB, volumeBytes: 20 * GB, disk: { maxBytes: 100 * GB, startBytes: 10 * GB } }).sizeGb, 90);
  assert.equal(moveFit({ localBytes: 40 * GB, freeBytes: 5 * GB, volumeBytes: 10 * GB, disk: { maxBytes: 100 * GB } }).fit, "never");
  assert.equal(moveFit({ localBytes: 1 * GB, freeBytes: 2 * GB, uploadReceived: 2 * GB }).fit, "now");
  assert.deepEqual(parseMoveEstimate({ bots: 1, rooms: 0, chats: 2, bytes: 10, files: 1, routines: 4 }).routines, 4);
  assert.equal(parseMoveEstimate({ bots: 1, rooms: 0, chats: 2, bytes: 10, files: 1, routines: -1 }).routines, undefined);
});

const OVERVIEW_START = "async function cloudMoveOverview(", IPC_START = "function destinationFor(entry) {", IPC_END = "const savedWorkspace = id =>";
async function mainOverview({ dest, peek, local = { bots: 3, rooms: 1, chats: 12, bytes: 3.4 * GB, files: 100 }, state = { phase: "idle" }, running = false, onServerPage = true, accountsNote = null }) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf(OVERVIEW_START), end = source.indexOf(IPC_START, start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({ moveFit, moveBlocked, cloudMoveDismissed: () => false, peekCloudMove: async () => peek, accountsNote,
    ensureCloudMove: () => ({ estimate: async () => local, state: () => state, running: () => running }) });
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.cloudMoveOverview = cloudMoveOverview;`, context);
  return JSON.parse(JSON.stringify(await context.cloudMoveOverview(dest, onServerPage)));
}
test("a server's card offers a copy only when it can fit and nothing blocks it: Cloud growth counts only when the Admin says the disk grows", async () => {
  const max = machine => ({ status: "connected", account: { id: "a1", email: "p@example.test" },
    entitlement: { plan: "pro", tier: "max", status: "active", expiresAt: 1, version: 1 }, machine });
  const peek = { status: { empty: true, freeBytes: 8.9 * GB, uploadReceived: 0, volumeBytes: 10 * GB, contents: { bots: 0, rooms: 0, chats: 0 }, previous: null }, refusal: null };
  const cloud = machine => ({ ...CLOUD, disk: () => cloudPlanDisk(max(machine)) });
  let result = await mainOverview({ dest: cloud({ status: "ready", origin: ORIGIN }), peek });
  assert.equal(result.fit.fit, "never"); assert.equal(result.fit.volumeBytes, 10 * GB); assert.equal(result.suggest, false);
  result = await mainOverview({ dest: cloud({ status: "ready", origin: ORIGIN, disk: { gb: 10, maxGb: 100 } }), peek });
  assert.equal(result.fit.fit, "grow"); assert.equal(result.suggest, false, "the Cloud is moved to automatically, so it is never suggested"); assert.equal(result.automatic, true);
  assert.deepEqual(result.destination, CLOUD); assert.equal(result.blocked, null);
  assert.equal(result.accounts, undefined);
  const note = { origin: ORIGIN, accounts: { moved: { claude: 1, chatgpt: 1 }, stayed: ["Work Claude"] } };
  result = await mainOverview({ dest: cloud({ status: "ready", origin: ORIGIN }), peek, accountsNote: note });
  assert.deepEqual(result.accounts, note.accounts, "the home's quiet line also hears which sign-ins came along");
  const roomy = { ...peek, status: { ...peek.status, freeBytes: 50 * GB } };
  const server = { ...VPS_ENTRY, disk: () => { throw new Error("a server has no plan"); } };
  result = await mainOverview({ dest: server, peek });
  assert.equal(result.fit.fit, "never"); assert.equal(result.suggest, false);
  result = await mainOverview({ dest: server, peek: roomy });
  assert.equal(result.suggest, true); assert.deepEqual(result.destination, VPS_ENTRY);
  for (const [blocked, input] of [
    ["owner_needed", { peek: { status: null, refusal: "owner_needed" } }],
    ["shared_workspace", { peek: { status: null, refusal: "shared_workspace" } }],
    ["outdated", { peek: { status: null, refusal: "outdated" } }],
    ["unreachable", { peek: { status: null, refusal: "unreachable" } }],
    ["same_computer", { peek: { ...roomy, status: { ...roomy.status, environmentId: "env-1" } }, local: { bots: 3, rooms: 1, chats: 12, bytes: GB, files: 1, environmentId: "env-1" } }],
  ]) {
    result = await mainOverview({ dest: server, ...input });
    assert.equal(result.blocked, blocked); assert.equal(result.suggest, false);
    assert.equal(JSON.stringify(result).includes("env-1"), false);
  }
  result = await mainOverview({ dest: server, peek: roomy, running: true, state: { phase: "uploading", action: "move", destination: CLOUD } });
  assert.equal(result.blocked, "busy_elsewhere"); assert.equal(result.busyWith, "My Cloud"); assert.equal(result.phase, "idle"); assert.equal(result.suggest, false);
  result = await mainOverview({ dest: server, peek: roomy, state: { phase: "done", action: "move", destination: CLOUD } });
  assert.equal(result.phase, "idle"); assert.equal(result.suggest, true);
  result = await mainOverview({ dest: cloud({ status: "ready", origin: ORIGIN }), peek: { status: null, refusal: "owner_needed" }, onServerPage: false });
  assert.equal(result.blocked, null); assert.equal(result.cloud, null);
  result = await mainOverview({ dest: null, peek });
  assert.deepEqual([result.destination, result.blocked, result.suggest], [null, null, false]);
});

test("a Cloud whose plan's disk grows makes room first, then the move continues", async () => {
  const asked = [];
  const f = harness({ desktop: { bytes: 5000, routines: 4 }, cloud: { freeBytes: 10_000, volumeBytes: 1_000_000 },
    cloudDisk: () => ({ maxBytes: 100 * GB, startBytes: 10 * GB }),
    growCloud: async sizeGb => { asked.push(sizeGb); f.cloud.state.freeBytes = GB; return { supported: true, disk: { gb: sizeGb, maxGb: 100 } }; } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done"); assert.equal(result.routines, 4);
    assert.deepEqual(asked, [10]);
    assert.ok(f.states.some(state => state.phase === "growing"));
    assert.ok(f.cloud.state.received.equals(f.local.archive));
  } finally { f.done(); }
});

test("when the disk cannot grow for the move (an Admin without it, too slow, or over the plan), it says so and moves nothing", async () => {
  const cases = [
    ["cloud_grow_unsupported", async () => ({ supported: false })],
    ["cloud_grow_unavailable", async () => { throw new Error("offline"); }],
    ["cloud_full", async () => ({ supported: true, refused: true })],
  ];
  for (const [code, growCloud] of cases) {
    const f = harness({ cloud: { freeBytes: 10_000 }, cloudDisk: () => ({ maxBytes: 100 * GB, startBytes: 10 * GB }), growCloud });
    try {
      const result = await f.move.move();
      assert.equal(result.phase, "failed"); assert.equal(result.error.code, code); assert.equal(result.error.maxBytes, 100 * GB);
      assert.equal(f.local.calls.filter(([, route]) => route === "/api/workspace-backup/export").length, 0);
      assert.equal(f.cloud.log.some(([method]) => method === "PUT"), false);
    } finally { f.done(); }
  }
  let clock = 0;
  const slow = harness({ cloud: { freeBytes: 10_000 }, cloudDisk: () => ({ maxBytes: 100 * GB, startBytes: 10 * GB }), growTimeoutMs: 5,
    now: () => (clock += 2), growCloud: async () => ({ supported: true, disk: { gb: 20, maxGb: 100 } }) });
  try { assert.equal((await slow.move.move()).error.code, "cloud_grow_unavailable"); } finally { slow.done(); }
});

test("a disk that does not grow refuses a move it cannot hold, naming the plan's disk", async () => {
  let grown = 0;
  const f = harness({ cloud: { freeBytes: 10_000 }, cloudDisk: () => ({ maxBytes: 10_000, startBytes: 10_000 }), growCloud: async () => { grown++; return { supported: true }; } });
  try {
    const result = await f.move.move();
    assert.equal(result.error.code, "cloud_full"); assert.equal(result.error.maxBytes, 10_000); assert.equal(grown, 0);
  } finally { f.done(); }
});

test("a busy computer, a missing Cloud and a stop all end before the Cloud replaces anything", async () => {
  const busy = harness({ desktop: { busy: true } });
  try { assert.equal((await busy.move.move()).error.code, "busy"); } finally { busy.done(); }
  const missing = harness({ pairHome: async () => { throw new Error("Your Cloud is not ready to connect yet."); } });
  try {
    assert.equal((await missing.move.move()).error.code, "cloud_unavailable");
    assert.deepEqual(missing.cloud.log, []);
  } finally { missing.done(); }
  const stopped = harness({ onState: (state, move) => { if (state.phase === "uploading") move.cancel(); } });
  try {
    const result = await stopped.move.move();
    assert.equal(result.phase, "failed");
    assert.equal(result.error.code, "cancelled");
    assert.equal(stopped.cloud.log.some(([, path]) => path === "/api/cloud-move/restore"), false);
  } finally { stopped.done(); }
});

test("says a Cloud from before any server could receive a copy has to update first", async () => {
  const f = harness();
  const fetchImpl = f.cloud.fetchImpl;
  const outdated = createCloudMove({
    localRequest: f.local.request, tempRoot: join(f.temp, "move"), availableBytes: async () => 1024 ** 4, sleep: async () => {}, pollMs: 0,
    fetchImpl: (url, init) => new URL(url).pathname === "/api/cloud-move" ? Promise.resolve(json(404, { error: "not found" })) : fetchImpl(url, init),
  });
  try {
    const result = await outdated.move(cloudDestination());
    assert.equal(result.error.code, "outdated");
    assert.equal(f.local.calls.some(([, route]) => route === "/api/workspace-backup/export"), false);
  } finally { f.done(); }
});

test("asks a busy Cloud again with the same staged workspace, instead of uploading it twice", async () => {
  const f = harness({ cloud: { busyRestores: 2 } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done", JSON.stringify(result));
    assert.equal(f.cloud.state.restoreAsks.length, 3);
    assert.equal(new Set(f.cloud.state.restoreAsks).size, 1);
    assert.equal(f.cloud.log.filter(([, path]) => path === "/api/cloud-move/preview").length, 1);
  } finally { f.done(); }
});

test("a Cloud that stays busy, a stop while it checks, and a mismatch each drop what the move staged there", async () => {
  const busy = harness({ cloud: { busyRestores: 10 } });
  try {
    const result = await busy.move.move();
    assert.equal(result.error.code, "cloud_busy");
    assert.equal(busy.cloud.state.discards, 1);
    assert.equal(busy.cloud.state.lastRestoreId, null);
  } finally { busy.done(); }
  const stopped = harness({ onState: (state, move) => { if (state.phase === "checking") move.cancel(); } });
  try {
    const result = await stopped.move.move();
    assert.equal(result.error.code, "cancelled");
    assert.match(result.error.message, /was not replaced/);
    assert.equal(stopped.cloud.state.discards, 1);
  } finally { stopped.done(); }
  const different = harness({ cloud: { previewBots: 2 } });
  try {
    const result = await different.move.move();
    assert.equal(result.error.code, "invalid_backup");
    assert.equal(different.cloud.state.discards, 1);
    assert.equal(different.cloud.state.restoreAsks.length, 0);
  } finally { different.done(); }
});

test("credits a stored part of an earlier upload when checking the Cloud's room", async () => {
  const f = harness({ cloud: { freeBytes: 256 * 1024 ** 2 + 12_000, storedPart: 4_000 } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done", JSON.stringify(result));
  } finally { f.done(); }
});

test("says why this computer's server could not export, in its own words, on one line", async () => {
  const f = harness({ desktop: { exportError: "Cannot back up user-created symbolic link; replace it with regular files first: workspaces/bot/link\n\u0007" } });
  try {
    const result = await f.move.move();
    assert.equal(result.error.code, "export_failed");
    assert.equal(result.error.message, "Cannot back up user-created symbolic link; replace it with regular files first: workspaces/bot/link");
  } finally { f.done(); }
});

test("reports a replaced Cloud's backup", async () => {
  const f = harness({ cloud: { empty: false } });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done");
    assert.equal(result.previous, true);
    assert.equal(f.states.find(state => state.phase === "replacing").replacing, true);
  } finally { f.done(); }
});

const VPS = "https://bots.example.test";
const VPS_ENTRY = { id: "vps", name: "bots.example.test", origin: VPS, kind: "server" };
function windowSession({ session = { kind: "session", id: "s1", scopes: ["admin", "client"] }, status = 200, pairing = null } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    calls.push({ method: init.method ?? "GET", pathname, credentials: init.credentials, origin: new Headers(init.headers).get("origin"), body: init.body ? JSON.parse(init.body) : undefined });
    if (pathname === "/api/auth/session") return json(status, status === 200 ? session : { error: "unauthorized" });
    if (pathname === "/api/auth/pairing" && init.method === "POST") return pairing ?? json(200, { code: "ABCD-EFGH-JKLM", expiresAt: Date.now() + 60_000 });
    return json(404, {});
  };
  return { fetch, calls };
}
const serverDestination = (cookie, extra = {}) => ({ ...VPS_ENTRY, grant: () => mintOwnerCode(cookie.fetch, VPS), ...extra });

test("a self-hosted server receives the copy through the same engine: the window's owner session mints the code, the copy's own session signs out", async () => {
  const cookie = windowSession();
  const f = harness({ desktop: { routines: 2 }, dest: serverDestination(cookie) });
  try {
    const result = await f.move.move();
    assert.equal(result.phase, "done", JSON.stringify(result));
    assert.deepEqual(result.destination, VPS_ENTRY);
    assert.equal(result.routines, 2);
    assert.ok(f.cloud.state.received.equals(f.local.archive));
    assert.ok(f.states.every(state => state.destination?.origin === VPS), "every state names where it goes");
    assert.deepEqual(cookie.calls.map(call => `${call.method} ${call.pathname}`), ["GET /api/auth/session", "POST /api/auth/pairing"]);
    assert.ok(cookie.calls.every(call => call.credentials === "include" && call.origin === VPS));
    assert.deepEqual(cookie.calls[1].body.scopes, ["admin", "client"]);
    assert.equal(f.cloud.tokens.size, 0);
    assert.ok(f.cloud.log.some(([method, path]) => method === "POST" && path === "/api/auth/logout"));
    assert.equal(cookie.calls.some(call => call.pathname === "/api/auth/logout"), false);
  } finally { f.done(); }
});

const exportsOf = f => f.local.calls.filter(([, route]) => route === "/api/workspace-backup/export").length;
test("refuses before exporting anything: another origin's grant, an old server, a shared one, this computer itself, an older version, or work a page may not replace", async () => {
  const cases = [
    ["cloud_unavailable", { dest: { ...VPS_ENTRY, grant: async () => ({ origin: "https://elsewhere.example.test", code: "ABCD-EFGH-JKLM" }) } }],
    ["outdated", { cloud: { refuse: { status: 404, body: { error: "Unknown" } } } }],
    ["shared_workspace", { cloud: { refuse: { status: 403, body: { error: "This server is shared with other people.", code: "shared_workspace" } } } }],
    ["same_computer", { desktop: { identity: { environmentId: "env-1", appVersion: "0.1.96" } }, cloud: { identity: { environmentId: "env-1", appVersion: "0.1.96" } } }],
    ["outdated", { desktop: { identity: { environmentId: "env-1", appVersion: "0.1.96" } }, cloud: { identity: { environmentId: "env-2", appVersion: "0.1.95" } } }],
    ["not_empty", { cloud: { empty: false }, copy: { requireEmpty: true } }],
  ];
  for (const [code, options] of cases) {
    const f = harness({ dest: serverDestination(windowSession()), ...options });
    try {
      const result = await f.move.move(options.copy);
      assert.equal(result.phase, "failed", `${code}: ${JSON.stringify(result)}`);
      assert.equal(result.error.code, code);
      assert.equal(exportsOf(f), 0, `${code}: nothing exported`);
      assert.equal(f.cloud.log.some(([method]) => method === "PUT"), false);
      assert.equal(f.cloud.tokens.size, 0, `${code}: the copy's session was signed out`);
      if (options.dest) assert.deepEqual(f.cloud.log, [], "never signed in anywhere else");
    } finally { f.done(); }
  }
  const older = harness({ dest: serverDestination(windowSession()), desktop: { identity: { appVersion: "0.1.96" } }, cloud: { identity: { appVersion: "0.1.95" } } });
  try {
    const result = await older.move.move();
    assert.deepEqual([result.error.destVersion, result.error.localVersion], ["0.1.95", "0.1.96"]);
    assert.match(result.error.message, /^bots\.example\.test runs 0\.1\.95; this computer runs 0\.1\.96/);
  } finally { older.done(); }
  const same = harness({ dest: serverDestination(windowSession()), desktop: { identity: { appVersion: "0.1.96", environmentId: "env-1" } }, cloud: { identity: { appVersion: "0.1.96", environmentId: "env-2" } } });
  try { assert.equal((await same.move.move({ requireEmpty: true })).phase, "done"); } finally { same.done(); }
});

test("only the Cloud grows its disk: a server's copy never asks for the plan's disk or growth", async () => {
  let asked = 0;
  const dest = { ...serverDestination(windowSession()), disk: () => { asked++; return { maxBytes: 100 * GB, startBytes: 10 * GB }; }, grow: async () => { asked++; return { supported: true }; } };
  const full = harness({ dest, cloud: { freeBytes: 10_000, volumeBytes: 1_000_000 } });
  try {
    const result = await full.move.move();
    assert.equal(result.error.code, "cloud_full");
    assert.equal(result.error.maxBytes, undefined);
    assert.equal(full.states.some(state => state.phase === "growing"), false);
  } finally { full.done(); }
  const roomy = harness({ dest });
  try { assert.equal((await roomy.move.move()).phase, "done"); } finally { roomy.done(); }
  assert.equal(asked, 0);
});

test("the window's session mints an owner code only when it is a signed-in owner of a server only they use", async () => {
  const minted = windowSession();
  assert.deepEqual(Object.keys(await mintOwnerCode(minted.fetch, VPS)).sort(), ["code", "expiresAt", "origin"]);
  assert.equal((await mintOwnerCode(minted.fetch, VPS)).origin, VPS);
  for (const [code, options] of [
    ["owner_needed", { session: { kind: "session", id: "s1", scopes: ["client"] } }],
    ["owner_needed", { status: 401 }],
    ["owner_needed", { session: { kind: "loopback", scopes: ["admin", "client"] } }],
    ["shared_workspace", { session: { kind: "session", id: "s1", scopes: ["admin", "client"], hosted: true } }],
  ]) {
    const refused = windowSession(options);
    await assert.rejects(mintOwnerCode(refused.fetch, VPS), error => error.code === code);
    assert.equal(refused.calls.some(call => call.method === "POST"), false, `${code}: no code minted`);
  }
  const managed = windowSession({ pairing: json(403, { error: "Your organisation turned off remote access.", code: "managed_policy" }) });
  await assert.rejects(mintOwnerCode(managed.fetch, VPS), error => error.code === "cloud_refused" && error.message === "Your organisation turned off remote access.");
  const offline = { fetch: async () => { throw new TypeError("fetch failed"); } };
  await assert.rejects(mintOwnerCode(offline.fetch, VPS), error => error.code === "network");
});

test("says why a server cannot receive a copy before one starts, one reason each", () => {
  assert.equal(moveRefusal(403, { code: "shared_workspace" }), "shared_workspace");
  assert.equal(moveRefusal(404, {}), "outdated");
  assert.equal(moveRefusal(401, {}), "owner_needed");
  assert.equal(moveRefusal(403, { error: "forbidden" }), "owner_needed");
  assert.equal(moveRefusal(502, {}), "unreachable");
  assert.equal(olderVersion("0.1.95", "0.1.96"), true);
  assert.equal(olderVersion("0.2.0", "0.1.96"), false);
  assert.equal(olderVersion("0.1.96", "0.1.96"), false);
  assert.equal(olderVersion(null, "0.1.96"), false);
  const local = { appVersion: "0.1.96", environmentId: "env-1" };
  assert.equal(moveBlocked({ kind: "server", local, cloud: { appVersion: "0.1.96", environmentId: "env-2" } }), null);
  assert.equal(moveBlocked({ kind: "server", local, cloud: { appVersion: "0.1.96", environmentId: "env-1" } }), "same_computer");
  assert.equal(moveBlocked({ kind: "server", local, cloud: { appVersion: "0.1.90", environmentId: "env-2" } }), "outdated");
  assert.equal(moveBlocked({ kind: "server", refusal: "owner_needed", local }), "owner_needed");
  assert.equal(moveBlocked({ kind: "server", refusal: "unreachable", local }), "unreachable");
  assert.equal(moveBlocked({ kind: "cloud", refusal: "owner_needed", local }), null);
  assert.equal(moveBlocked({ kind: "cloud", refusal: "unreachable", local }), null);
  assert.equal(moveBlocked({ kind: "cloud", refusal: "shared_workspace", local }), "shared_workspace");
  assert.equal(moveBlocked({ kind: "server", local, busyElsewhere: true }), "busy_elsewhere");
});

test("where a copy goes comes from main: this computer's page names a saved server, a server's page gets only itself", () => {
  const LOCAL_PAGE = "http://127.0.0.1:48993";
  const saved = [{ id: "vps", name: "VPS", origin: VPS }, { id: "cloud-entry", name: "My Cloud", origin: ORIGIN }];
  const localFrame = { url: `${LOCAL_PAGE}/settings` }, localContents = { mainFrame: localFrame };
  const onLocal = { environments: saved, activeId: "local" };
  const ask = (event, context) => moveSenderDestination(event, { contents: localContents, environments: onLocal, localOrigin: LOCAL_PAGE, cloudHomeOrigin: ORIGIN, ...context });
  const local = { sender: localContents, senderFrame: localFrame };
  assert.deepEqual(ask(local, { id: "vps" }), { entry: saved[0], remote: false });
  assert.deepEqual(ask(local, {}), { entry: null, remote: false });
  assert.deepEqual(ask(local, { id: "cloud" }), { entry: { ...saved[1], cloud: true }, remote: false });
  assert.deepEqual(ask(local, { id: "cloud", environments: { environments: [saved[0]], activeId: "local" } }), { entry: { id: "cloud", name: "My Cloud", origin: ORIGIN, cloud: true }, remote: false });
  assert.equal(ask(local, { id: "nope" }), null, "an unknown id");
  assert.equal(ask(local, { id: { origin: "https://evil.example.test" } }), null, "not an id");
  const vpsFrame = { url: `${VPS}/` }, vpsContents = { mainFrame: vpsFrame };
  const onVps = { environments: saved, activeId: "vps" };
  const page = { sender: vpsContents, senderFrame: vpsFrame };
  assert.deepEqual(moveSenderDestination(page, { contents: vpsContents, environments: onVps, localOrigin: LOCAL_PAGE }), { entry: saved[0], remote: true });
  assert.equal(moveSenderDestination(page, { contents: vpsContents, environments: onVps, localOrigin: LOCAL_PAGE, id: "cloud-entry" }), null, "a server's page naming a destination");
  assert.equal(moveSenderDestination(page, { contents: vpsContents, environments: onLocal, localOrigin: LOCAL_PAGE }), null, "while Local is active");
  assert.equal(moveSenderDestination(page, { contents: vpsContents, environments: { environments: saved, activeId: "cloud-entry" }, localOrigin: LOCAL_PAGE }), null, "another server is active");
  assert.equal(moveSenderDestination({ sender: vpsContents, senderFrame: { url: `${VPS}/` } }, { contents: vpsContents, environments: onVps, localOrigin: LOCAL_PAGE }), null, "a subframe");
  assert.equal(moveSenderDestination({ sender: {}, senderFrame: vpsFrame }, { contents: vpsContents, environments: onVps, localOrigin: LOCAL_PAGE }), null, "another window");
  const evil = { url: "https://evil.example.test/" }, evilContents = { mainFrame: evil };
  assert.equal(moveSenderDestination({ sender: evilContents, senderFrame: evil }, { contents: evilContents, environments: onVps, localOrigin: LOCAL_PAGE }), null, "a page that is not the saved server");
});

test("only the verified Cloud, open as this window's active server, counts as the Cloud page", () => {
  const frame = { url: `${ORIGIN}/` }, contents = { mainFrame: frame };
  const context = { contents, homeOrigin: ORIGIN, activeOrigin: ORIGIN };
  assert.equal(cloudPageSenderAllowed({ sender: contents, senderFrame: frame }, context), true);
  assert.equal(cloudPageSenderAllowed({ sender: contents, senderFrame: { url: `${ORIGIN}/` } }, context), false, "a subframe");
  assert.equal(cloudPageSenderAllowed({ sender: {}, senderFrame: frame }, context), false, "another window");
  assert.equal(cloudPageSenderAllowed({ sender: contents, senderFrame: frame }, { ...context, activeOrigin: "https://other.example.test" }), false);
  assert.equal(cloudPageSenderAllowed({ sender: contents, senderFrame: frame }, { ...context, homeOrigin: null }), false, "signed out of Cloud");
  const evil = { url: "https://evil.example.test/" }, evilContents = { mainFrame: evil };
  assert.equal(cloudPageSenderAllowed({ sender: evilContents, senderFrame: evil }, { contents: evilContents, homeOrigin: ORIGIN, activeOrigin: ORIGIN }), false);
});

const LOCAL = "http://127.0.0.1:48993";
function preload({ remote = false, activation = false } = {}) {
  let bridge; const invoked = [], listeners = new Map();
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "darwin", argv: [`--laterdog-local-origin=${LOCAL}`, "--laterdog-company-desktop=1", "--laterdog-cloud-account=1"] },
    location: { origin: remote ? ORIGIN : LOCAL }, navigator: { userActivation: { isActive: activation } },
    TextEncoder, localStorage: { getItem: () => null },
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on: (channel, handler) => listeners.set(channel, handler), removeListener() {}, send() {}, invoke: (...args) => { invoked.push(args); return Promise.resolve({ phase: "idle" }); } } }),
  });
  return { bridge, invoked, listeners };
}
test("the bridge forwards only a saved server's id, only from this computer's page; a server's page names nothing and starts a copy only from the person's click", async () => {
  const local = preload();
  for (const method of ["state", "start", "cancel", "restorePrevious", "dismiss"]) await local.bridge.cloudMove[method]({ origin: "https://evil.example.test", token: "forged" });
  assert.deepEqual(local.invoked, [["cloud-move:state"], ["cloud-move:start"], ["cloud-move:cancel"], ["cloud-move:restore-previous"], ["cloud-move:dismiss"]]);
  local.invoked.length = 0;
  for (const method of ["state", "start", "cancel", "restorePrevious", "dismiss"]) await local.bridge.cloudMove[method]("vps");
  assert.deepEqual(local.invoked, [["cloud-move:state", "vps"], ["cloud-move:start", "vps"], ["cloud-move:cancel"], ["cloud-move:restore-previous", "vps"], ["cloud-move:dismiss", "vps"]]);
  const page = preload({ remote: true });
  assert.ok(page.bridge.cloudMove, "a server's card can reach it; main decides whether to answer");
  assert.equal(page.bridge.cloudAccount, undefined);
  await assert.rejects(page.bridge.cloudMove.start(), /Choose Copy/);
  assert.deepEqual(page.invoked, []);
  await page.bridge.cloudMove.state("vps"); await page.bridge.cloudMove.dismiss("vps");
  assert.deepEqual(page.invoked, [["cloud-move:state"], ["cloud-move:dismiss"]]);
  const clicked = preload({ remote: true, activation: true });
  await clicked.bridge.cloudMove.start("cloud");
  assert.deepEqual(clicked.invoked, [["cloud-move:start"]]);
  const seen = [];
  local.bridge.environments.onOpenSettings((id, panel) => seen.push([id, panel]));
  for (const panel of ["copy", "evil", undefined]) local.listeners.get("workspaces:open-settings")({}, "vps", panel);
  assert.deepEqual(seen, [["vps", "copy"], ["vps", undefined], ["vps", undefined]]);
});

function mainIpc(extra = {}) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf(IPC_START), end = source.indexOf(IPC_END, start);
  assert.ok(start >= 0 && end > start);
  const handlers = new Map(), calls = [];
  let engineState = { phase: "idle" };
  localOrigin.setLocalOrigin(LOCAL);
  const describe = dest => ({ id: dest.id, name: dest.name, origin: dest.origin, kind: dest.kind, grant: typeof dest.grant, grows: typeof dest.grow === "function" });
  const context = vm.createContext({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on: () => {} },
    senderIsLocal: localOrigin.isLocalSender, workspaceSenderAllowed: environments.workspaceSenderAllowed, cloudPageSenderAllowed, moveSenderDestination,
    activeEnvironment: environments.activeEnvironment, rendererOrigin: () => LOCAL,
    mainWindow: { isDestroyed: () => false, webContents: localContents },
    environmentsState: { environments: SAVED, activeId: "local" },
    cloudAccount: { homeTarget: () => ({ origin: ORIGIN }) }, isCloudHomeEntry, cloudPlanDisk, mintOwnerCode,
    session: { defaultSession: { fetch: async () => { throw new Error("no network in this test"); } } },
    ensureCloudAccount: () => ({ pairHome: async () => ({ origin: ORIGIN, code: "ABCD-EFGH-JKLM" }), state: () => ({}) }),
    ensureCloudMove: () => ({
      move: async (dest, options) => { calls.push(["move", describe(dest), JSON.parse(JSON.stringify(options))]); return context.result ?? { phase: "idle" }; },
      cancel: () => { calls.push(["cancel"]); return engineState; }, state: () => engineState,
      restorePrevious: async dest => { calls.push(["restorePrevious", describe(dest)]); return context.result ?? { phase: "idle" }; } }),
    cloudMoveOverview: (dest, onServerPage) => { calls.push(["overview", dest && describe(dest), onServerPage]); return { suggest: false }; },
    dismissCloudMove: origin => calls.push(["dismiss", origin]),
    runCloudAutoMove: () => { calls.push(["autoMove", true]); return Promise.resolve(null); },
    connectCloudHome: async () => calls.push(["connectCloudHome"]), switchEnvironment: async id => calls.push(["switch", id]),
    navigateMainWindow: url => calls.push(["navigate", url]), slog: () => {},
    openWorkspaceSettings: (id, panel) => calls.push(["openSettings", id, panel]),
    ...extra,
  });
  vm.runInContext(source.slice(start, end), context);
  return { context, handlers, calls, setState: next => { engineState = next; } };
}
const SAVED = [{ id: "vps", name: "VPS", origin: "https://bots.example.test" }, { id: "cloud-entry", name: "My Cloud", origin: ORIGIN }];
const localFrame = { url: `${LOCAL}/` }, localContents = { mainFrame: localFrame };
const vpsFrame = { url: "https://bots.example.test/" }, vpsContents = { mainFrame: vpsFrame };
const cloudFrame = { url: `${ORIGIN}/` }, cloudContents = { mainFrame: cloudFrame };
const VPS_DEST = { id: "vps", name: "VPS", origin: "https://bots.example.test", kind: "server", grant: "function", grows: false };
const CLOUD_DEST = { id: "cloud-entry", name: "My Cloud", origin: ORIGIN, kind: "cloud", grant: "function", grows: true };

test("production IPC: this computer's page names a saved server or the Cloud, and each gets its own way in", async () => {
  const { handlers, calls } = mainIpc();
  const local = { sender: localContents, senderFrame: localFrame };
  await handlers.get("cloud-move:state")(local, "vps");
  await handlers.get("cloud-move:start")(local, "vps");
  await handlers.get("cloud-move:start")(local, "cloud");
  await handlers.get("cloud-move:restore-previous")(local, "vps");
  await handlers.get("cloud-move:dismiss")(local, "vps");
  await handlers.get("cloud-move:cancel")(local);
  await handlers.get("cloud-move:state")(local);
  assert.deepEqual(calls, [
    ["overview", VPS_DEST, false], ["move", VPS_DEST, { requireEmpty: false }], ["move", CLOUD_DEST, { requireEmpty: false }], ["restorePrevious", VPS_DEST],
    ["dismiss", VPS_DEST.origin], ["overview", VPS_DEST, false], ["cancel"], ["overview", null, false],
  ]);
  assert.throws(() => handlers.get("cloud-move:start")(local), /Choose a server/);
  for (const id of ["nope", { origin: "https://evil.example.test" }]) assert.throws(() => handlers.get("cloud-move:start")(local, id), /only available/);
});

test("production IPC: the Cloud is the Cloud even before its address is known, and nothing is local until this computer's origin is", async () => {
  const { context, handlers, calls } = mainIpc();
  const local = { sender: localContents, senderFrame: localFrame };
  context.cloudAccount = { homeTarget: () => null };
  context.environmentsState = { environments: [SAVED[0]], activeId: "local" };
  await handlers.get("cloud-move:start")(local, "cloud");
  assert.deepEqual(calls, [["move", { id: "cloud", name: "My Cloud", origin: null, kind: "cloud", grant: "function", grows: true }, { requireEmpty: false }]]);
  context.senderIsLocal = () => false;
  for (const channel of ["cloud-move:state", "cloud-move:start", "cloud-move:restore-previous"]) assert.throws(() => handlers.get(channel)(local, "vps"), /only available/);
  assert.throws(() => handlers.get("cloud-move:state")(local), /only available/);
});

test("production IPC: a server's own page gets only itself, never starts a copy to itself (only the verified Cloud's does, while empty), and cannot swap back", async () => {
  const { context, handlers, calls, setState } = mainIpc();
  context.mainWindow.webContents = vpsContents;
  context.environmentsState = { environments: SAVED, activeId: "vps" };
  const page = { sender: vpsContents, senderFrame: vpsFrame };
  await handlers.get("cloud-move:state")(page);
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get("cloud-move:start")(page))), { phase: "idle" });
  await handlers.get("cloud-move:dismiss")(page);
  assert.deepEqual(calls, [["overview", VPS_DEST, true], ["openSettings", "vps", "copy"], ["dismiss", VPS_DEST.origin], ["overview", VPS_DEST, true]]);
  calls.length = 0;
  context.mainWindow.webContents = cloudContents;
  context.environmentsState = { environments: SAVED, activeId: "cloud-entry" };
  context.cloudAccount = { homeTarget: () => null };
  await handlers.get("cloud-move:start")({ sender: cloudContents, senderFrame: cloudFrame });
  assert.deepEqual(calls, [["openSettings", "cloud-entry", "copy"]]);
  context.cloudAccount = { homeTarget: () => ({ origin: ORIGIN }) };
  calls.length = 0;
  context.mainWindow.webContents = vpsContents;
  context.environmentsState = { environments: SAVED, activeId: "vps" };
  context.isCloudHomeEntry = () => true;
  await handlers.get("cloud-move:start")(page);
  assert.deepEqual(calls, [["openSettings", "vps", "copy"]]);
  context.isCloudHomeEntry = isCloudHomeEntry;
  context.mainWindow.webContents = vpsContents;
  context.environmentsState = { environments: SAVED, activeId: "vps" };
  assert.throws(() => handlers.get("cloud-move:start")(page, "cloud-entry"), /only available/);
  assert.throws(() => handlers.get("cloud-move:restore-previous")(page), /only available/);
  calls.length = 0;
  setState({ phase: "uploading", destination: { origin: ORIGIN } });
  await handlers.get("cloud-move:cancel")(page);
  setState({ phase: "uploading", destination: { origin: "https://bots.example.test" } });
  await handlers.get("cloud-move:cancel")(page);
  assert.deepEqual(calls, [["cancel"]]);
  calls.length = 0;
  context.mainWindow.webContents = cloudContents;
  context.environmentsState = { environments: SAVED, activeId: "cloud-entry" };
  await handlers.get("cloud-move:start")({ sender: cloudContents, senderFrame: cloudFrame });
  assert.deepEqual(calls, [["autoMove", true]], "the Cloud's own page retries through the automatic move");
  for (const event of [{ sender: cloudContents, senderFrame: { url: `${ORIGIN}/` } }, { sender: {}, senderFrame: cloudFrame }, { sender: cloudContents, senderFrame: { url: "https://evil.example.test/" } }]) {
    for (const channel of ["cloud-move:state", "cloud-move:start", "cloud-move:cancel", "cloud-move:dismiss", "cloud-move:restore-previous"]) assert.throws(() => handlers.get(channel)(event), /only available/);
  }
});

test("production IPC: a finished copy opens the server it went to", async () => {
  const { context, handlers, calls } = mainIpc();
  context.result = { phase: "done", action: "move" };
  const local = { sender: localContents, senderFrame: localFrame };
  await handlers.get("cloud-move:start")(local, "vps");
  context.environmentsState = { environments: [SAVED[0]], activeId: "local" };
  await handlers.get("cloud-move:start")(local, "cloud");
  context.mainWindow.webContents = cloudContents;
  context.environmentsState = { environments: SAVED, activeId: "cloud-entry" };
  const cloudPage = { sender: cloudContents, senderFrame: cloudFrame };
  await handlers.get("cloud-move:start")(cloudPage);
  assert.deepEqual(calls.filter(([kind]) => kind !== "move"), [["switch", "vps"], ["connectCloudHome"], ["autoMove", true]]);
  calls.length = 0;
  context.result = { phase: "failed", error: { code: "network" } };
  await handlers.get("cloud-move:start")(cloudPage);
  assert.deepEqual(calls.filter(([kind]) => kind !== "move"), [["autoMove", true]]);
});

test("a server's Copy opens this computer's Settings → Servers on that server's copy, in this window or by switching it to this computer", () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("function openWorkspaceSettings("), end = source.indexOf("\n}\n", start) + 3;
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const context = vm.createContext({ LOCAL_ID: "local", profiles: null, rendererOrigin: () => LOCAL, environmentsState: { environments: SAVED, activeId: "vps" },
    withActive: (state, id) => ({ ...state, activeId: id }), persistEnvironments: state => calls.push(["persist", state.activeId]),
    navigateMainWindow: url => calls.push(["navigate", url]), senderIsLocal: ({ sender }) => sender === localContents,
    mainWindow: { isDestroyed: () => false, webContents: { ...vpsContents, send: (...args) => calls.push(["send", ...args]) } } });
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.openWorkspaceSettings = openWorkspaceSettings;`, context);
  context.openWorkspaceSettings("vps", "copy");
  context.openWorkspaceSettings("vps");
  assert.deepEqual(calls, [["persist", "local"], ["navigate", `${LOCAL}/?desktop-settings=workspaces&copy-to=vps`],
    ["persist", "local"], ["navigate", `${LOCAL}/?desktop-settings=workspaces&share-computer=vps`]]);
  calls.length = 0;
  const send = (...args) => calls.push(["send", ...args]);
  context.mainWindow = { isDestroyed: () => false, webContents: localContents };
  localContents.send = send;
  try {
    context.openWorkspaceSettings("vps", "copy");
    context.openWorkspaceSettings("vps");
  } finally { delete localContents.send; }
  assert.deepEqual(calls, [["send", "workspaces:open-settings", "vps", "copy"], ["send", "workspaces:open-settings", "vps"]]);
});

function lendingContext(overrides = {}) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const slice = (head) => { const start = source.indexOf(head), end = source.indexOf("\n}\n", start) + 3; assert.ok(start >= 0 && end > start); return source.slice(start, end); };
  const calls = [];
  const fakeContents = () => {
    const listeners = new Map();
    let loading = true;
    return {
      isLoadingMainFrame: () => loading,
      on: (name, listener) => { calls.push(["on", name]); listeners.set(name, [...(listeners.get(name) ?? []), listener]); },
      removeListener: (name, listener) => listeners.set(name, (listeners.get(name) ?? []).filter(entry => entry !== listener)),
      emit: (name, ...args) => { if (name === "did-finish-load") loading = false; for (const listener of listeners.get(name) ?? []) listener({}, ...args); },
      listening: (name) => (listeners.get(name) ?? []).length,
      send: (...args) => calls.push(["send", ...args]),
    };
  };
  const context = vm.createContext({
    LOCAL_ID: "local", app: { isPackaged: true }, serverReady: true, BrowserWindow: { getAllWindows: () => [] },
    desktopTray: { show: () => true }, activateExistingWindow: () => {}, activeEnvironment: environments.activeEnvironment,
    environmentsState: { environments: [{ id: "cloud", name: "My Cloud", origin: ORIGIN }], activeId: "cloud" },
    myCloud: () => ORIGIN, mainWindow: null, lendingOpensWaiting: new WeakSet(),
    persistEnvironments: state => calls.push(["persist", state.activeId]), withActive: (state, id) => ({ ...state, activeId: id }),
    createWindow: () => { throw new Error("no new window"); }, senderIsLocal: () => false, rendererOrigin: () => LOCAL,
    ...overrides,
  });
  vm.runInContext(`${slice("function windowOnMyCloud(")}${slice("function openLendingInPlace(")}${slice("async function openLendingSettings(")}\nglobalThis.openLendingSettings = openLendingSettings;`, context);
  return { context, calls, fakeContents };
}

test("the menu-bar lending item opens Settings → Computer on the Cloud in place, even while the page loads, and never moves the window to this Mac", async () => {
  const { context, calls, fakeContents } = lendingContext();
  const contents = fakeContents();
  context.mainWindow = { isDestroyed: () => false, webContents: contents };
  await context.openLendingSettings("lending");
  await context.openLendingSettings("lending");
  assert.deepEqual(calls, [["on", "did-finish-load"], ["on", "did-fail-load"]]);
  contents.emit("did-finish-load");
  assert.equal(contents.listening("did-finish-load") + contents.listening("did-fail-load"), 0);
  await context.openLendingSettings("lending");
  assert.deepEqual(calls, [["on", "did-finish-load"], ["on", "did-fail-load"], ["send", "app:open-settings", "lending"], ["send", "app:open-settings", "lending"]]);
});

test("with the window closed, the menu-bar lending item reopens the window on the Cloud and opens Settings → Computer once it loads, without saving this Mac", async () => {
  let created = 0;
  const { context, calls, fakeContents } = lendingContext();
  const contents = fakeContents();
  context.createWindow = (options) => {
    created += 1;
    assert.equal(options?.deferNavigation, false);
    const win = { isDestroyed: () => false, webContents: contents };
    context.mainWindow = win;
    return win;
  };
  await context.openLendingSettings("lending");
  assert.equal(created, 1);
  assert.deepEqual(calls, [["on", "did-finish-load"], ["on", "did-fail-load"]]);
  contents.emit("did-finish-load");
  assert.deepEqual(calls, [["on", "did-finish-load"], ["on", "did-fail-load"], ["send", "app:open-settings", "lending"]]);
  assert.ok(!calls.some(([kind]) => kind === "persist"));
});

test("a Cloud page that fails to load drops the waiting lending open, so a later load never opens Settings by surprise", async () => {
  const { context, calls, fakeContents } = lendingContext();
  const contents = fakeContents();
  context.mainWindow = { isDestroyed: () => false, webContents: contents };
  await context.openLendingSettings("lending");
  contents.emit("did-fail-load", -3, "ERR_ABORTED", ORIGIN, true);
  assert.equal(contents.listening("did-finish-load"), 1);
  contents.emit("did-fail-load", -105, "ERR_NAME_NOT_RESOLVED", ORIGIN, true);
  assert.equal(contents.listening("did-finish-load") + contents.listening("did-fail-load"), 0);
  contents.emit("did-finish-load");
  assert.ok(!calls.some(([kind]) => kind === "send"));
});

test("the person's own Cloud page reads and flips the lending switch and this Mac's permissions here, only from a click, and nothing else can", async () => {
  const local = preload();
  await local.bridge.cloudLending.state({ origin: "https://evil.example.test" });
  await local.bridge.cloudLending.setHome("yes");
  assert.deepEqual(local.invoked, [["cloud-lending:state"], ["cloud-lending:home", false]]);
  const page = preload({ remote: true });
  assert.deepEqual(Object.keys(page.bridge.cloudLending), ["open", "state", "setHome", "setPresence", "setScreenSharing"]);
  assert.deepEqual(Object.keys(page.bridge.cloudPermissions), ["status", "request", "openSettings"]);
  assert.equal(page.bridge.permissions, undefined, "the local permission channels stay this computer's own");
  await page.bridge.cloudLending.state();
  await page.bridge.cloudPermissions.status();
  await assert.rejects(page.bridge.cloudLending.setHome(true), /Choose the switch/);
  await assert.rejects(page.bridge.cloudLending.setPresence(false), /Choose the switch/);
  await assert.rejects(page.bridge.cloudLending.setScreenSharing(true), /Choose the switch/);
  await assert.rejects(page.bridge.cloudPermissions.request("screen"), /Choose Allow/);
  await assert.rejects(page.bridge.cloudPermissions.openSettings("screen"), /Choose Open Settings/);
  assert.deepEqual(page.invoked, [["cloud-lending:state"], ["cloud-permissions:status"]]);
  const clicked = preload({ remote: true, activation: true });
  await clicked.bridge.cloudLending.setHome(true);
  await clicked.bridge.cloudLending.setPresence(false);
  await clicked.bridge.cloudLending.setScreenSharing(true);
  await clicked.bridge.cloudPermissions.request("screen");
  await clicked.bridge.cloudPermissions.openSettings("accessibility");
  assert.deepEqual(clicked.invoked, [["cloud-lending:home", true], ["cloud-lending:presence", false], ["cloud-lending:screen", true], ["cloud-permissions:request", "screen"], ["cloud-permissions:open-settings", "accessibility"]]);

  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf(IPC_START), end = source.indexOf(IPC_END, start);
  const handlers = new Map(), calls = [];
  const localFrame = { url: `${LOCAL}/` }, localContents = { mainFrame: localFrame };
  const cloudFrame = { url: `${ORIGIN}/` }, cloudContents = { mainFrame: cloudFrame };
  localOrigin.setLocalOrigin(LOCAL);
  const snapshot = { available: true, screenAvailable: false, state: { on: true, name: "Jo's MacBook Air" } };
  const context = vm.createContext({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on: () => {} },
    senderIsLocal: localOrigin.isLocalSender, workspaceSenderAllowed: environments.workspaceSenderAllowed, cloudPageSenderAllowed,
    activeEnvironment: environments.activeEnvironment, rendererOrigin: () => LOCAL,
    mainWindow: { isDestroyed: () => false, webContents: localContents },
    environmentsState: { environments: [], activeId: "local" },
    cloudAccount: { homeTarget: () => ({ origin: ORIGIN }) }, myCloudOrigin, rememberedHome: null,
    lendingSnapshot: async () => { calls.push(["snapshot"]); return snapshot; },
    sharingController: () => ({ setHome: async on => { calls.push(["setHome", on]); }, setPresence: on => { calls.push(["setPresence", on]); }, setScreenSharing: on => { calls.push(["setScreenSharing", on]); } }),
    permissionChecklist: () => ({ microphone: "granted", accessibility: "denied", screen: "notDetermined" }),
    requestPermission: async permission => { calls.push(["request", permission]); return { microphone: "granted", accessibility: "granted", screen: "notDetermined" }; },
    macPermissionHost: () => ({}), startCuaWhenGranted: checklist => checklist,
    openPrivacyPane: pane => { calls.push(["pane", pane]); return true; },
  });
  vm.runInContext(source.slice(start, end), context);
  const asLocal = { sender: localContents, senderFrame: localFrame };
  assert.equal(await handlers.get("cloud-lending:state")(asLocal), snapshot);
  context.mainWindow.webContents = cloudContents;
  context.environmentsState = { environments: [{ id: "cloud", name: "My Cloud", origin: ORIGIN }], activeId: "cloud" };
  const asCloud = { sender: cloudContents, senderFrame: cloudFrame };
  assert.equal(await handlers.get("cloud-lending:home")(asCloud, "yes"), snapshot);
  await handlers.get("cloud-lending:home")(asCloud, true);
  assert.equal(await handlers.get("cloud-lending:presence")(asCloud, "no"), snapshot);
  assert.equal(await handlers.get("cloud-lending:screen")(asCloud, true), snapshot);
  assert.deepEqual(await handlers.get("cloud-permissions:status")(asCloud), { microphone: "granted", accessibility: "denied", screen: "notDetermined" });
  await handlers.get("cloud-permissions:request")(asCloud, "accessibility");
  assert.equal(await handlers.get("cloud-permissions:open-settings")(asCloud, "screen"), true);
  assert.deepEqual(calls, [["snapshot"], ["setHome", false], ["snapshot"], ["setHome", true], ["snapshot"], ["setPresence", false], ["snapshot"], ["setScreenSharing", true], ["snapshot"], ["request", "accessibility"], ["pane", "screen"]]);
  const channels = ["cloud-lending:state", "cloud-lending:home", "cloud-lending:presence", "cloud-lending:screen", "cloud-permissions:status", "cloud-permissions:request", "cloud-permissions:open-settings"];
  for (const event of [{ sender: cloudContents, senderFrame: { url: "https://other.example.test/" } }, { sender: {}, senderFrame: cloudFrame }]) {
    for (const channel of channels) assert.throws(() => handlers.get(channel)(event, true), /only available/);
  }
  context.environmentsState = { environments: [{ id: "other", name: "Other", origin: "https://other.example.test" }], activeId: "other" };
  for (const channel of channels) assert.throws(() => handlers.get(channel)(asCloud, true), /only available/);
  context.environmentsState = { environments: [{ id: "cloud", name: "My Cloud", origin: ORIGIN }], activeId: "cloud" };
  const sent = [];
  Object.assign(cloudContents, { isLoadingMainFrame: () => false, send: (...args) => sent.push(args) });
  await handlers.get("cloud-lending:open")(asCloud);
  assert.deepEqual(sent, [["app:open-settings", "lending"]], "an older Cloud page's Manage opens Settings → Computer in place");
  assert.equal(context.environmentsState.activeId, "cloud", "nothing on the Cloud's page sends the window back to this Mac");
  assert.throws(() => handlers.get("cloud-lending:open")({ sender: cloudContents, senderFrame: { url: "https://other.example.test/" } }), /only available/);
});

test("Settings on the person's own Cloud shows the plan read only, and can only open the dashboard or sign out", async () => {
  const page = preload({ remote: true });
  assert.deepEqual(Object.keys(page.bridge.cloudPlan), ["state", "manage", "signOut"]);
  assert.equal(page.bridge.cloudAccount, undefined, "no sign-in, credential or address reaches the Cloud's page, only the email the plan row shows");
  await page.bridge.cloudPlan.state({ origin: "https://evil.example.test" });
  await assert.rejects(page.bridge.cloudPlan.manage(), /Choose Manage/);
  await assert.rejects(page.bridge.cloudPlan.signOut(), /Choose Sign out/);
  assert.deepEqual(page.invoked, [["cloud-plan:state"]]);
  const clicked = preload({ remote: true, activation: true });
  await clicked.bridge.cloudPlan.manage("https://evil.example.test"); await clicked.bridge.cloudPlan.signOut("vps");
  assert.deepEqual(clicked.invoked, [["cloud-plan:manage"], ["cloud-plan:signOut"]]);

  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf(IPC_START), end = source.indexOf(IPC_END, start);
  const handlers = new Map(), calls = [];
  const cloudFrame = { url: `${ORIGIN}/` }, cloudContents = { mainFrame: cloudFrame };
  localOrigin.setLocalOrigin(LOCAL);
  const account = { status: "connected", account: { id: "a1", email: "person@example.test" }, deviceId: "d1",
    entitlement: { plan: "pro", tier: "max", status: "active", expiresAt: 1, version: 1 }, machine: { status: "ready", origin: ORIGIN } };
  const context = vm.createContext({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on: () => {} },
    senderIsLocal: localOrigin.isLocalSender, workspaceSenderAllowed: environments.workspaceSenderAllowed, cloudPageSenderAllowed,
    activeEnvironment: environments.activeEnvironment, rendererOrigin: () => LOCAL,
    mainWindow: { isDestroyed: () => false, webContents: cloudContents },
    environmentsState: { environments: [{ id: "cloud", name: "My Cloud", origin: ORIGIN }], activeId: "cloud" },
    cloudAccount: { homeTarget: () => ({ origin: ORIGIN }), state: () => account }, cloudPlanSnapshot, LOCAL_ID: environments.LOCAL_ID, myCloudOrigin, rememberedHome: null,
    ensureCloudAccount: () => ({ openDashboard: async (...args) => { calls.push(["dashboard", ...args]); return account; }, signOut: async () => { calls.push(["signOut"]); return account; } }),
    signOutOfCloud: async () => { calls.push(["signOut"]); return account; },
    lendingSnapshot: async () => ({ available: false }),
    workspaceMenuAction: action => action(), switchEnvironment: id => { calls.push(["switch", id]); },
  });
  vm.runInContext(source.slice(start, end), context);
  const event = { sender: cloudContents, senderFrame: cloudFrame };
  assert.deepEqual(await handlers.get("cloud-plan:state")(event, { tier: "personal" }), { status: "paid", tier: "max", email: "person@example.test" });
  assert.equal(await handlers.get("cloud-plan:manage")(event, "https://evil.example.test"), undefined);
  await handlers.get("cloud-plan:signOut")(event, "vps");
  assert.deepEqual(calls, [["dashboard"], ["signOut"]]);
  for (const sender of [{ sender: cloudContents, senderFrame: { url: "https://other.example.test/" } }, { sender: {}, senderFrame: cloudFrame }]) {
    for (const channel of ["cloud-plan:state", "cloud-plan:manage", "cloud-plan:signOut"]) assert.throws(() => handlers.get(channel)(sender), /only available/);
  }
  let current = { status: "reauth-required", message: "expired", account: account.account, lastPlan: { tier: "max", active: true } };
  context.cloudAccount = { homeTarget: () => null, state: () => current };
  assert.throws(() => handlers.get("cloud-plan:state")(event), /only available/);
  context.rememberedHome = { accountId: "a1", origin: ORIGIN };
  assert.deepEqual(await handlers.get("cloud-plan:state")(event), { status: "signin", tier: "max", email: "person@example.test" });
  current = { status: "unavailable", account: account.account, lastPlan: { tier: "max", active: true } };
  assert.deepEqual(await handlers.get("cloud-plan:state")(event), { status: "checking", tier: "max", email: "person@example.test" });
  await handlers.get("cloud-plan:signOut")(event);
  assert.deepEqual(calls.at(-1), ["signOut"]);
  context.rememberedHome = { accountId: "someone-else", origin: ORIGIN };
  assert.throws(() => handlers.get("cloud-plan:state")(event), /only available/);
  assert.throws(() => handlers.get("cloud-lending:state")(event), /only available/);
  context.rememberedHome = { accountId: "a1", origin: ORIGIN };
  assert.throws(() => handlers.get("cloud-plan:state")({ sender: cloudContents, senderFrame: { url: "https://other.example.test/" } }), /only available/);
  assert.deepEqual(await handlers.get("cloud-lending:state")(event), { available: false });
  context.cloudAccount = { homeTarget: () => ({ origin: ORIGIN }), state: () => account };
  assert.deepEqual(cloudPlanSnapshot({ status: "reauth-required", message: "expired", lastPlan: { tier: "pro", active: true } }), { status: "signin", tier: "pro" });
  assert.deepEqual(cloudPlanSnapshot({ status: "reauth-required", message: "access-ended", lastPlan: { active: true } }), { status: "signin", tier: "pro" });
  assert.deepEqual(cloudPlanSnapshot({ status: "reauth-required", message: "access-ended" }), { status: "signin" });
  assert.deepEqual(cloudPlanSnapshot({ status: "unavailable", lastPlan: { tier: "pro", active: true } }), { status: "checking", tier: "pro" });
  assert.deepEqual(cloudPlanSnapshot({ ...account, entitlement: { ...account.entitlement, status: "inactive" } }), { status: "attention", tier: "max", email: "person@example.test" });
  assert.deepEqual(cloudPlanSnapshot({ status: "connected", account: account.account, entitlement: { plan: "free", status: "inactive", expiresAt: null, version: 1 } }), { status: "none", email: "person@example.test" });
  assert.deepEqual(cloudPlanSnapshot({ status: "signed-out", account: account.account }), { status: "none" });
  assert.deepEqual(cloudPlanSnapshot({ status: "signed-out" }), { status: "none" });
});

test("an automatic move can ask the home to prove every bot, room and chat arrived before it calls the move done", async () => {
  const f = harness();
  try {
    const result = await f.move.move({ requireEmpty: true, verifyArrival: true });
    assert.equal(result.phase, "done");
    assert.deepEqual(result.moved, { bots: 3, rooms: 1, chats: 7 });
  } finally { f.done(); }
  const short = harness();
  try {
    const original = short.cloud.fetchImpl;
    short.cloud.fetchImpl = async (url, init) => {
      const response = await original(url, init);
      if (new URL(url).pathname === "/api/cloud-move/restore") short.cloud.state.contents = { bots: 3, rooms: 1, chats: 6 };
      return response;
    };
    const engine = createCloudMove({ localRequest: short.local.request, fetchImpl: (...args) => short.cloud.fetchImpl(...args), tempRoot: join(short.temp, "move2"),
      availableBytes: async () => 1024 ** 4, sleep: async (_ms, signal) => signal?.throwIfAborted(), pollMs: 0, retryDelaysMs: [0, 0] });
    const result = await engine.move(short.dest, { requireEmpty: true, verifyArrival: true });
    assert.equal(result.phase, "failed");
    assert.equal(result.error.code, "not_verified");
    assert.equal(result.error.committed, true, "the caller can tell the Cloud already took the copy");
    assert.deepEqual(result.error.contents, { bots: 3, rooms: 1, chats: 6 });
    assert.deepEqual(readdirSync(join(short.temp, "move2")), [], "nothing is left behind on this computer");
  } finally { short.done(); }
});

test("a home that already has dogs refuses an automatic move and says what it holds, so the caller can tell a finished move from a different home", async () => {
  const f = harness({ cloud: { empty: false } });
  try {
    f.cloud.state.contents = { bots: 3, rooms: 1, chats: 7 };
    const result = await f.move.move({ requireEmpty: true, verifyArrival: true });
    assert.equal(result.phase, "failed");
    assert.equal(result.error.code, "not_empty");
    assert.deepEqual(result.error.contents, { bots: 3, rooms: 1, chats: 7 });
    assert.equal(f.cloud.log.some(([method, path]) => method === "PUT" && path.startsWith("/api/cloud-move/upload/")), false, "nothing was uploaded");
  } finally { f.done(); }
});

test("a copy meant for an empty home checks again right before it commits and asks the home to refuse at commit, so chats added during the copy are never replaced", async () => {
  const restoreBodies = f => f.cloud.log.filter(([method, path]) => method === "POST" && path === "/api/cloud-move/restore");
  const watch = (f, onRoute) => createCloudMove({ localRequest: f.local.request, tempRoot: join(f.temp, "move2"),
    availableBytes: async () => 1024 ** 4, sleep: async (_ms, signal) => signal?.throwIfAborted(), pollMs: 0, retryDelaysMs: [0, 0],
    fetchImpl: async (url, init = {}) => (await onRoute(new URL(url).pathname, init, f.cloud.fetchImpl)) ?? f.cloud.fetchImpl(url, init) });
  const used = harness();
  try {
    const engine = watch(used, async (pathname, init, original) => {
      if (pathname !== "/api/cloud-move/preview") return null;
      const answer = await original(`${ORIGIN}${pathname}`, init);
      used.cloud.state.empty = false; used.cloud.state.contents = { bots: 1, rooms: 0, chats: 2 };
      return answer;
    });
    const result = await engine.move(used.dest, { requireEmpty: true, verifyArrival: true });
    assert.equal(result.error.code, "not_empty");
    assert.deepEqual(result.error.contents, { bots: 1, rooms: 0, chats: 2 });
    assert.equal(result.error.committed, undefined);
    assert.equal(restoreBodies(used).length, 0, "a home that gained chats during the copy is never asked to restore");
    assert.ok(used.cloud.state.discards >= 1, "what the copy staged on the home is discarded");
    assert.deepEqual(readdirSync(join(used.temp, "move2")), []);
  } finally { used.done(); }
  const racing = harness();
  try {
    let asked = null;
    const engine = watch(racing, async (pathname, init) => {
      if (pathname !== "/api/cloud-move/restore") return null;
      asked = JSON.parse(init.body);
      return json(409, { error: "This server already has bots or chats of its own, so nothing was copied.", code: "not_empty", contents: { bots: 2, rooms: 0, chats: 0 } });
    });
    const result = await engine.move(racing.dest, { requireEmpty: true, verifyArrival: true });
    assert.equal(asked.requireEmpty, true, "the home is asked to refuse at commit");
    assert.equal(result.error.code, "not_empty");
    assert.deepEqual(result.error.contents, { bots: 2, rooms: 0, chats: 0 });
    assert.equal(result.error.committed, undefined);
    assert.equal(racing.cloud.state.lastRestoreId, null);
  } finally { racing.done(); }
  const locked = harness();
  try {
    const engine = watch(locked, async pathname => {
      if (pathname !== "/api/cloud-move/restore") return null;
      locked.cloud.state.contents = { bots: 1, rooms: 0, chats: 3 }; locked.cloud.state.empty = false;
      locked.cloud.state.job = { kind: "restore", state: "failed", error: "This server already has bots or chats of its own, so nothing was copied.", code: "not_empty" };
      return json(202, { job: { kind: "restore", state: "running" } });
    });
    const result = await engine.move(locked.dest, { requireEmpty: true, verifyArrival: true });
    assert.equal(result.error.code, "not_empty");
    assert.deepEqual(result.error.contents, { bots: 1, rooms: 0, chats: 3 });
    assert.equal(result.error.committed, undefined, "a refusal at commit is not reported as a copy the home took");
  } finally { locked.done(); }
  const plain = harness();
  try {
    let asked = null;
    const engine = watch(plain, async (pathname, init) => { if (pathname === "/api/cloud-move/restore") asked = JSON.parse(init.body); return null; });
    assert.equal((await engine.move(plain.dest, {})).phase, "done");
    assert.equal("requireEmpty" in asked, false, "a copy the person chose does not ask for an empty home");
  } finally { plain.done(); }
});

test("the slim cloud-move profile is asked for on the estimate and the export, the Mac's environment is named on the preview, and what stayed behind is reported", async () => {
  const stayed = [{ name: "task-workspaces", bytes: 5_000_000 }, { name: "native", bytes: 1_600_000 }, { name: "tool-results", bytes: 260_000 }, { name: "providers", bytes: 900_000 }];
  const f = harness({ desktop: { identity: { environmentId: "mac-env-1" }, leftOnComputer: stayed } });
  try {
    const result = await f.move.move({ profile: "cloud-move" });
    assert.equal(result.phase, "done");
    assert.ok(f.local.calls.some(([, route]) => route === "/api/cloud-move/estimate?profile=cloud-move"));
    assert.equal(f.local.calls.find(([, route]) => route === "/api/workspace-backup/export")[2].profile, "cloud-move");
    assert.equal(f.cloud.state.previewAsk.source, "mac-env-1");
    assert.deepEqual(result.stayedOnMac, stayed);
  } finally { f.done(); }
});

test("a move without the profile asks for the full workspace and reports nothing left behind", async () => {
  const f = harness();
  try {
    const result = await f.move.move();
    assert.equal(f.local.calls.find(([, route]) => route === "/api/workspace-backup/export")[2].profile, undefined);
    assert.equal(result.stayedOnMac, undefined);
  } finally { f.done(); }
});

test("a home that already received another Mac's move is not replaced when asked to yield, and nothing is uploaded", async () => {
  const f = harness({ desktop: { identity: { environmentId: "mac-env-2" } }, cloud: { empty: false, receivedFrom: { at: 1, environmentId: "mac-env-1" } } });
  try {
    const result = await f.move.move({ profile: "cloud-move", yieldToOtherComputer: true });
    assert.equal(result.phase, "failed");
    assert.equal(result.error.code, "other_computer_moved");
    assert.equal(f.cloud.state.received.length, 0);
    assert.equal(f.local.calls.some(([, route]) => route === "/api/workspace-backup/export"), false);
  } finally { f.done(); }
});

test("the Mac that made the earlier move is not treated as another computer, and a home with test dogs is replaced with the earlier workspace kept", async () => {
  const f = harness({ desktop: { identity: { environmentId: "mac-env-1" } }, cloud: { empty: false, receivedFrom: { at: 1, environmentId: "mac-env-1" } } });
  try {
    const result = await f.move.move({ profile: "cloud-move", yieldToOtherComputer: true, requireEmpty: false });
    assert.equal(result.phase, "done");
    assert.equal(result.previous, true);
  } finally { f.done(); }
});
