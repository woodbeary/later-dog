import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PersonalBox } from "../src/box";
import { boxHome } from "../src/box-machine";
import { HEAVY_DOG_PROMOTE_BYTES } from "../src/box-keeping";
import {
  buildPlacementsView,
  dropDogMove,
  finishDogMove,
  holderOf,
  moveDog,
  moveRefusal,
  parseMoveBody,
  startDogMove,
  type BoxSpot,
  type DogPlacementRecord,
  type Departed,
  type MovePorts,
  type MoveStep,
} from "../src/box-promote";
import { boxRequest, boxRoute, profileKey, type BoxOwner } from "../src/box-routes";
import { incomingKey } from "../src/box-store";
import { FakeNamespace, ShellBox, fakeState, type ShellStep, type Slot } from "./fakes";
import { memoryBucket, workerStreams } from "./memory-bucket";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

const PERSON = "registry";
const DOG = "dog-a";
const place = `/var/lib/laterdog/dogs/${DOG}`;
const boxes: ShellBox[] = [];

beforeAll(() => {
  workerStreams();
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterAll(() => {
  for (const box of boxes) box.dispose();
  vi.restoreAllMocks();
});

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function filesUnder(root: string, under = ""): Record<string, string> {
  let names: string[];
  try { names = readdirSync(join(root, under)); } catch { return {}; }
  return Object.assign({}, ...names.sort().map((name) => {
    const at = under ? `${under}/${name}` : name;
    return statSync(join(root, at)).isDirectory() ? filesUnder(root, at) : { [at]: readFileSync(join(root, at), "utf8") };
  }));
}

function world({ person = PERSON } = {}) {
  const bucket = memoryBucket();
  const spends: Array<{ person: string; spend: { units: number; micros: number } }> = [];
  const containers = new Map<string, ShellBox>();
  const stores = new Map<string, Map<string, unknown>>();
  const lives = new Map<string, { dead: boolean }>();
  const alarms: Slot[] = [];
  const env: Record<string, unknown> = {
    BOX_STATE: bucket,
    BOX_DOGS_PER_BOX: "30",
    BOX_DOG_QUOTA_BYTES: "0",
    CF_VERSION_METADATA: { timestamp: new Date(Date.now() - 3_600_000).toISOString() },
    TRIALS: { idFromName: (name: string) => name, get: () => ({ recordPersonSpend: async (input: never) => { spends.push(input); return true; } }) },
  };
  const reach = (life: { dead: boolean }) => ({
    idFromName: (name: string) => namespace.idFromName(name),
    get: (id: { name: string }) => new Proxy(namespace.get(id), {
      get(stub, key) {
        const value: unknown = Reflect.get(stub, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => Promise.resolve((value as (...given: unknown[]) => unknown)(...args)).then((result) => (life.dead ? new Promise(() => undefined) : result));
      },
    }),
  });
  const namespace: FakeNamespace<PersonalBox> = new FakeNamespace(alarms, (name, slot) => {
    let container = containers.get(name);
    if (!container) {
      container = new ShellBox();
      containers.set(name, container);
      boxes.push(container);
    }
    if (!stores.has(name)) stores.set(name, new Map());
    const life = { dead: false };
    lives.set(name, life);
    const instance = new PersonalBox(fakeState(slot, container, name, stores.get(name), () => life.dead), { ...env, BOX: reach(life) } as unknown as Env);
    (instance as unknown as { settle(): Promise<void> }).settle = () => new Promise((resolve) => setTimeout(resolve, 1_020 - (Date.now() % 1_000)));
    return instance;
  });
  const names = { shared: `box:${person}`, shard: (shard: number) => (shard === 0 ? `box:${person}` : `box:${person}#${shard}`), own: (dog = DOG) => `box:${person}~${dog}` };
  const box = (name: string) => namespace.named(name);
  const raw = (name: string) => {
    box(name);
    return namespace.instances.get(name) as unknown as PersonalBox & { ctx: DurableObjectState };
  };
  const machine = (name: string) => {
    box(name);
    return containers.get(name)!;
  };
  const kv = (name: string) => raw(name).ctx.storage.kv;
  const owner: BoxOwner = { person, trial: false, operator: true, computers: async () => [] };
  const send = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const url = new URL(`https://x${path}`);
    const route = boxRoute(method, url.pathname)!;
    const request = new Request(url, { method, ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return boxRequest(route, request, { boxes: reach({ dead: false }) as never, state: bucket, perBox: 30 }, owner);
  };
  const answer = async (response: Response) => {
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch {}
    return { status: response.status, body };
  };
  const call = async (method: string, path: string, body?: unknown) => answer(await send(method, path, body));
  const promote = (body?: object, dog = DOG) => call("POST", `/v1/box/desktops/${dog}/promote`, { person, ...body });
  const demote = (body?: object, dog = DOG) => call("POST", `/v1/box/desktops/${dog}/demote`, { person, ...body });
  const code = (result: { body: any }) => result.body?.error?.code as string | undefined;
  const record = (dog = DOG): DogPlacementRecord | undefined => raw(names.shared).dogPlacements()[dog];
  const quiet = (name: string, dog = DOG) => {
    const asked = kv(name).get<Record<string, number>>("dog-asked") ?? {};
    delete asked[dog];
    kv(name).put("dog-asked", asked);
  };
  const stored = (dog = DOG) => bucket.objects.get(profileKey(person, dog));
  const storedHome = (dog = DOG): Record<string, string> => {
    const copy = stored(dog);
    if (!copy) return {};
    const out = mkdtempSync(join(tmpdir(), "laterdog-stored-"));
    try {
      writeFileSync(join(out, "copy.tgz"), copy.bytes);
      execFileSync("tar", ["-xzf", join(out, "copy.tgz"), "-C", out]);
      return filesUnder(join(out, dog, "home"));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  };
  const homeOn = (name: string, dog = DOG) => filesUnder(machine(name).path(boxHome(dog)));
  const placeOn = (name: string, dog = DOG) => filesUnder(machine(name).path(`/var/lib/laterdog/dogs/${dog}`));
  const seed = async (dog = DOG, files: Record<string, string> = { "notes.txt": "first notes" }) => {
    const at = await box(names.shared).route(dog, 30);
    const holder = names.shard(at.shard);
    await box(holder).ensure(person);
    await box(holder).machineExec(person, dog, { command: "true", timeoutMs: 5_000 });
    for (const [file, text] of Object.entries(files)) machine(holder).write(`${boxHome(dog)}/${file}`, text);
    expect(await raw(holder).save(dog)).toBeDefined();
    quiet(holder, dog);
    return holder;
  };
  const admits = async (dog = DOG): Promise<string[]> => {
    const all = [...new Set([names.shared, names.own(dog), ...containers.keys()])];
    const refused = await Promise.all(all.map(async (name) => ({ name, refusal: await raw(name).refusal(dog, person) })));
    return refused.filter((one) => !one.refusal).map((one) => one.name);
  };
  const stepOn = (name: string, step: ShellStep | undefined) => { machine(name).step = step; };
  const restartDirectory = () => {
    lives.get(names.shared)!.dead = true;
    namespace.instances.delete(names.shared);
    box(names.shared);
  };
  return { person, bucket, spends, containers, env, names, box, raw, machine, kv, send, call, promote, demote, code, record, quiet, stored, storedHome, homeOn, placeOn, seed, admits, stepOn, restartDirectory };
}

type World = ReturnType<typeof world>;

const DOG_ROUTES: Array<[string, string, unknown?]> = [
  ["POST", ""],
  ["DELETE", ""],
  ["GET", "/screenshot"],
  ["POST", "/input", { action: "click", x: 1, y: 1 }],
  ["POST", "/save"],
  ["POST", "/run", { command: "true" }],
  ["POST", "/exec", { command: "true", timeoutMs: 5_000 }],
  ["GET", "/files?path=notes.txt"],
  ["PUT", "/files?path=extra.txt", "written through the route"],
  ["POST", "/share-login", { site: "example.test" }],
  ["PUT", "/codex-guard", { files: [{ path: "requirements.toml", base64: "aGk=" }] }],
  ["POST", "/go-back", { copy: { kind: "day", name: "2026-01-02" } }],
  ["GET", "/viewer"],
  ["GET", "/process"],
];

describe("the move as a sequence of steps", () => {
  const departed: Departed = { present: true, copy: { sha256: "a".repeat(64) }, bytes: 5 };
  type Port = "readiness" | "prepare" | "depart" | "arrive" | "recheck" | "holds" | "stored" | "commit" | "drop";
  const STEPS: Port[] = ["readiness", "prepare", "depart", "arrive", "recheck", "holds", "stored", "commit"];

  function model(fault?: { at: Port; how: "refuses" | "throws" }, spare?: BoxSpot) {
    const calls: string[] = [];
    let full = spare !== undefined;
    const run = <T,>(port: Port, note: string, value: T): T => {
      calls.push(note ? `${port} ${note}` : port);
      if (fault?.at === port && fault.how === "throws") throw new Error(`${port} exploded`);
      return value;
    };
    const step = <T extends object>(port: Port, note: string, value: T): Promise<MoveStep<T>> =>
      Promise.resolve().then(() => run(port, note, fault?.at === port ? moveRefusal(409, `${port}_refused`, "no") : { ok: true as const, ...value }));
    const ports: MovePorts = {
      readiness: (from) => step("readiness", String(from), { bytes: 4 }),
      prepare: (to) => (full ? (full = false, Promise.resolve(moveRefusal(409, "no_room", "full"))) : step("prepare", String(to), {})),
      spare: () => spare,
      depart: (from) => step("depart", String(from), departed),
      arrive: (to) => step("arrive", String(to), { generation: 3 }),
      recheck: (from) => step("recheck", String(from), {}),
      holds: (to) => step("holds", String(to), {}),
      stored: async () => run("stored", "", fault?.at === "stored" ? { sha256: "b".repeat(64) } : departed.copy),
      commit: (to) => run("commit", String(to), fault?.at !== "commit"),
      abandon: (reached) => { calls.push(`abandon ${reached}`); },
      drop: (spot) => step("drop", String(spot), {}),
    };
    return { calls, ports };
  }

  const directions: Array<[string, BoxSpot, BoxSpot]> = [["to its own computer", 0, "own"], ["back to the shared computer", "own", 0]];

  it.each(directions)("moves %s in order and clears the old copy only after the commit", async (_name, from, to) => {
    const { calls, ports } = model();
    expect(await moveDog(ports, from, to)).toEqual({ ok: true, to, bytes: 5, cleaned: true });
    expect(calls).toEqual([`readiness ${from}`, `prepare ${to}`, `depart ${from}`, `arrive ${to}`, `recheck ${from}`, `holds ${to}`, "stored", `commit ${to}`, `drop ${from}`]);
  });

  const faults = directions.flatMap(([name, from, to]) => STEPS.flatMap((at) => (["refuses", "throws"] as const).map((how) => ({ name, from, to, at, how }))));
  it.each(faults)("moving $name: when $at $how, nothing is committed and only the target's copy is cleared", async ({ from, to, at, how }) => {
    const { calls, ports } = model({ at, how });
    const moved = await moveDog(ports, from, to);
    expect(moved.ok).toBe(false);
    expect(calls.filter((call) => call.startsWith("drop"))).toEqual(at === "readiness" ? [] : [`drop ${to}`]);
    expect(calls).toContain(`abandon ${at !== "readiness"}`);
    if (at !== "commit") expect(calls.some((call) => call.startsWith("commit"))).toBe(false);
    expect(calls.some((call) => call === `drop ${from}`)).toBe(false);
  });

  it("moves back to another shared computer when the first has no room", async () => {
    const { calls, ports } = model(undefined, 1);
    expect(await moveDog(ports, "own", 0)).toMatchObject({ ok: true, to: 1 });
    expect(calls).toEqual(["readiness own", "drop 0", "prepare 1", "depart own", "arrive 1", "recheck own", "holds 1", "stored", "commit 1", "drop own"]);
  });

  it("stays committed when clearing the old copy fails", async () => {
    const { ports } = model({ at: "drop", how: "throws" });
    expect(await moveDog(ports, 0, "own")).toEqual({ ok: true, to: "own", bytes: 5, cleaned: false });
  });

  it("keeps the record's history of where a copy may be left", () => {
    const marked = startDogMove(undefined, DOG, { to: "dedicated", leaseId: "lease", startedAt: 5 });
    expect(holderOf(marked, 2)).toEqual({ at: "moving", leaseId: "lease" });
    expect(dropDogMove(marked, 6)).toEqual({ dog: DOG, tier: "shared", leftover: "own", updatedAt: 6 });
    expect(dropDogMove(marked, 6, false)).toEqual({ dog: DOG, tier: "shared", updatedAt: 6 });
    const moved = finishDogMove(marked, { to: "dedicated", left: 2, shard: 2, diskBytes: 9 }, 7);
    expect(moved).toEqual({ dog: DOG, tier: "dedicated", shard: 2, diskBytes: 9, promotedReason: "manual", leftover: 2, updatedAt: 7 });
    expect(holderOf(moved, 2)).toEqual({ at: "own" });
    expect(holderOf({ dog: DOG, tier: "dedicated", computerId: "cmp_1", updatedAt: 1 }, 0)).toEqual({ at: "nowhere" });
  });
});

describe("placements and move routes", () => {
  it("reads the promote and demote paths and their body", () => {
    expect(boxRoute("GET", "/v1/box/placements")).toEqual({ op: "placements" });
    expect(boxRoute("POST", "/v1/box/placements")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/promote")).toEqual({ op: "promote", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/promote")).toEqual({ op: "method_not_allowed", allow: ["POST"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/demote")).toEqual({ op: "demote", dog: "dog-1" });
    expect(parseMoveBody({ person: "registry" })).toEqual({ ok: true, value: { person: "registry", stop: false, reason: "manual" } });
    expect(parseMoveBody({ person: "trial:abc_1", stop: true, reason: "disk_threshold", size: "large" })).toEqual({ ok: true, value: { person: "trial:abc_1", stop: true, reason: "disk_threshold" } });
    for (const unnamed of [undefined, {}, { person: "box:x" }, { person: "trial:a/b" }]) expect(parseMoveBody(unnamed)).toMatchObject({ ok: false, refusal: { status: 400, code: "person_required" } });
    expect(parseMoveBody({ person: "registry", stop: "yes" })).toMatchObject({ ok: false, refusal: { status: 400, code: "invalid_stop" } });
    expect(parseMoveBody({ person: "registry", reason: "bogus" })).toMatchObject({ ok: false, refusal: { status: 400, code: "invalid_reason" } });
    expect(parseMoveBody("not-object")).toMatchObject({ ok: false, refusal: { status: 400, code: "invalid_body" } });
  });

  it("refuses to move a dog the named person does not have, and starts no computer for it", async () => {
    const w = world();
    const answered = await w.call("POST", "/v1/box/desktops/ghost/promote", { person: w.person });
    expect([answered.status, w.code(answered)]).toEqual([404, "no_such_dog"]);
    expect([...w.containers.values()].filter((machine) => machine.running)).toEqual([]);
  });

  it("returns placements and sorted promotion candidates from storage without waking the box", async () => {
    const bucket = memoryBucket();
    const bigBytes = HEAVY_DOG_PROMOTE_BYTES + 1024;
    const hugeBytes = HEAVY_DOG_PROMOTE_BYTES + 500_000;
    const savedAt = "2026-12-21T08:00:00.000Z";
    bucket.objects.set(profileKey(PERSON, "dog-small"), { bytes: new Uint8Array(1), customMetadata: { sha256: "a".repeat(64), savedAt }, uploaded: new Date(savedAt) });
    const view = buildPlacementsView({
      placement: { dogs: { "dog-big": 0, "dog-huge": 1, "dog-small": 0, "dog-done": 0 }, used: { "dog-small": 123 } },
      records: { "dog-done": { dog: "dog-done", tier: "dedicated", diskBytes: hugeBytes, promotedReason: "disk_threshold", updatedAt: 999 } },
      saved: [
        { dog: "dog-small", bytes: 1024, sha256: "a".repeat(64), savedAt },
        { dog: "dog-big", bytes: bigBytes, sha256: "a".repeat(64), savedAt },
        { dog: "dog-huge", bytes: hugeBytes - 1000, changesBytes: 1000, sha256: "a".repeat(64), savedAt },
        { dog: "dog-done", bytes: hugeBytes, sha256: "a".repeat(64), savedAt },
      ],
    });
    expect(view.promotionCandidates).toEqual([{ dog: "dog-huge", shard: 1, bytes: hugeBytes, savedAt }, { dog: "dog-big", shard: 0, bytes: bigBytes, savedAt }]);
    expect(view.placements["dog-done"]?.tier).toBe("dedicated");
    expect(view.shards).toEqual([{ shard: 0, dogs: 2, bytes: bigBytes + 1024 }, { shard: 1, dogs: 1, bytes: hugeBytes }]);
    const directory = { placements: async () => ({ dogs: { "dog-small": 0 } }), dogPlacements: async () => ({}), ensure: () => { throw new Error("box should not wake"); } };
    const namespace = { idFromName: (name: string) => name, get: () => directory } as never;
    const owner = { person: PERSON, trial: false, operator: false, computers: async () => [] };
    const response = await boxRequest({ op: "placements" }, new Request("https://x/v1/box/placements"), { boxes: namespace, state: bucket }, owner);
    expect(await response.json()).toMatchObject({ heavyThresholdBytes: HEAVY_DOG_PROMOTE_BYTES, dogs: { "dog-small": 0 }, promotionCandidates: [] });
  });
});

describe("moving a dog between its boxes, with the real shell scripts", { timeout: 120_000 }, () => {
  it("marks it, checks it is idle, saves it, restores it, commits, then clears the old copy, and every route reaches only its own computer", async () => {
    const w = world();
    await w.seed();
    w.machine(w.names.shared).desktops.set(DOG, 11 * 60_000);
    const order: string[] = [];
    const watch = (name: string) => w.stepOn(name, (label) => {
      const record = w.record();
      if (record?.migrating && !order.includes("mark")) order.push("mark");
      if (record?.tier === "dedicated" && !order.includes("commit")) order.push("commit");
      if (label.startsWith("agent DELETE")) order.push("quiet");
      if (label === "pack-run") order.push("save");
      if (label === "unpack") order.push("restore");
      if (label === "rest") order.push("cleanup");
    });
    watch(w.names.shared);
    watch(w.names.own());
    const moved = await w.promote({ reason: "disk_threshold" });
    expect(moved.body).toMatchObject({ ok: true, dog: DOG, tier: "dedicated", cleaned: true, placement: { tier: "dedicated", shard: 0, promotedReason: "disk_threshold" } });
    expect([...new Set(order)]).toEqual(["mark", "quiet", "save", "restore", "commit", "cleanup"]);
    expect(w.record()).not.toHaveProperty("migrating");
    expect(w.record()).not.toHaveProperty("computerId");
    expect(w.record()).not.toHaveProperty("leftover");
    expect(w.homeOn(w.names.own())).toMatchObject({ "notes.txt": "first notes" });
    expect(w.machine(w.names.shared).exists(boxHome(DOG))).toBe(false);
    expect(w.machine(w.names.own()).starts[0]).toMatchObject({ instance: { vcpu: 2, memoryMib: 4096, diskMb: 20000 } });
    expect(await w.admits()).toEqual([w.names.own()]);
    w.stepOn(w.names.shared, undefined);
    w.stepOn(w.names.own(), undefined);
    const shared = w.machine(w.names.shared);
    const own = w.machine(w.names.own());
    shared.seen.length = 0;
    own.seen.length = 0;
    const statuses: Record<string, number> = {};
    for (const [method, path, body] of DOG_ROUTES) statuses[`${method} ${path}`] = (await w.call(method, `/v1/box/desktops/${DOG}${path}`, body)).status;
    expect(shared.seen).toEqual([]);
    expect(statuses).toMatchObject({ "POST ": 200, "DELETE ": 200, "GET /screenshot": 200, "POST /input": 200, "POST /save": 200, "POST /run": 200, "POST /exec": 200, "GET /files?path=notes.txt": 200, "PUT /files?path=extra.txt": 200, "POST /share-login": 409, "PUT /codex-guard": 200, "GET /viewer": 426, "GET /process": 426 });
    expect(own.seen.filter((label) => label.startsWith("agent POST /desktops/") || label === "exec" || label === "write" || label === "read" || label === "guard").length).toBeGreaterThanOrEqual(5);
    expect(own.read(`${boxHome(DOG)}/extra.txt`)).toBe("written through the route");
  });

  it("holds the dog while it moves: every route answers 409, and no save round, rest, restart or sleep publishes it or counts it as failed", async () => {
    const w = world({ person: "trial:person-1" });
    await w.seed();
    await w.seed("dog-b");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let arriving!: () => void;
    const reached = new Promise<void>((resolve) => { arriving = resolve; });
    w.stepOn(w.names.own(), async (label) => {
      if (label !== "unpack") return;
      arriving();
      await held;
    });
    const moving = w.promote();
    await reached;
    const copy = sha(w.stored()!.bytes);
    for (const [method, path, body] of DOG_ROUTES) {
      const refused = await w.call(method, `/v1/box/desktops/${DOG}${path}`, body);
      expect({ route: `${method} ${path}`, status: refused.status }).toEqual({ route: `${method} ${path}`, status: 409 });
    }
    expect((await w.call("POST", "/v1/box/desktops/dog-b/share-login", { site: "example.test" })).status).toBe(409);
    expect(w.code(await w.promote())).toBe("move_in_progress");
    expect(w.code(await w.demote())).toBe("move_in_progress");

    const shared = w.machine(w.names.shared);
    shared.write(`${boxHome(DOG)}/late.txt`, "must not be published", 0);
    shared.write(`${boxHome("dog-b")}/more.txt`, "other work", 0);
    shared.used = 0.7 * shared.total;
    w.kv(w.names.shared).put("saved-at", 0);
    w.kv(w.names.shared).put("dog-used", {});
    (w.raw(w.names.shared) as unknown as { used: Map<string, number> }).used.clear();
    shared.seen.length = 0;
    await w.raw(w.names.shared).alarm();
    expect(shared.seen).not.toContain(`rest ${DOG}`);
    expect(sha(w.stored()!.bytes)).toBe(copy);
    expect(w.storedHome("dog-b")).toMatchObject({ "more.txt": "other work" });
    const journal = () => [...w.bucket.objects.entries()].filter(([key]) => key.includes("/journal/")).map(([, value]) => new TextDecoder().decode(value.bytes));
    expect(journal().filter((line) => line.includes(`could not save ${DOG}`))).toEqual([]);
    expect(journal().filter((line) => line.includes("save round")).join()).toContain("0 failed");

    for (const name of [w.names.shared, w.names.own()]) {
      w.kv(name).put("box", { ...w.kv(name).get<object>("box"), image: "laterdog-box:older" });
      const generation = w.kv(name).get<{ generation: number }>("box")!.generation;
      expect(await w.raw(name).ensure("trial:person-1")).toEqual({ started: false, generation });
      w.kv(name).put("box", { ...w.kv(name).get<object>("box"), image: "laterdog-box:test" });
      w.kv(name).delete("restart-put-off-at");
      w.kv(name).put("asked-at", Date.now() - 3 * 60 * 60_000);
      w.kv(name).delete("sleep-tried-at");
      w.kv(name).put("saved-at", Date.now() + 3_600_000);
      await w.raw(name).alarm();
      expect(w.machine(name).running).toBe(true);
    }
    expect(journal().filter((line) => line.includes("is moving to or from it")).length).toBeGreaterThanOrEqual(3);
    expect(sha(w.stored()!.bytes)).toBe(copy);
    release();
    const moved = await moving;
    expect(moved.body).toMatchObject({ ok: false, error: { code: "changed" } });
    expect(await w.admits()).toEqual([w.names.shared]);
    expect(w.homeOn(w.names.shared)).toMatchObject({ "late.txt": "must not be published" });
  });

  const workFolder = (w: World) => {
    const logical = "/data/project";
    const folder = `/var/lib/laterdog/dogs/${DOG}/engine-upper/work-folders/${createHash("sha256").update(logical).digest("hex")}`;
    w.machine(w.names.shared).write(`${folder}/grant.json`, JSON.stringify({ path: logical, grant: {} }));
    w.machine(w.names.shared).write(`/var/lib/laterdog/dogs/${DOG}/data/project/unsynced.txt`, "not synced yet");
  };
  const uid = (w: World) => (w.raw(w.names.shared) as unknown as { dog(name: string): { uid: number } }).dog(DOG).uid;

  const REFUSALS: Array<[string, string, number, (w: World) => void | Promise<void>]> = [
    ["an open process stream", "dog_working", 409, (w) => { (w.raw(w.names.shared) as unknown as { dogStreams: Map<string, number> }).dogStreams.set(DOG, 1); }],
    ["a running program", "dog_working", 409, (w) => w.machine(w.names.shared).runProgram(uid(w), "node")],
    ["a screen used a minute ago", "dog_working", 409, (w) => { w.machine(w.names.shared).desktops.set(DOG, 60_000); }],
    ["a command a moment ago", "dog_working", 409, async (w) => { await w.box(w.names.shared).machineExec(PERSON, DOG, { command: "true", timeoutMs: 5_000 }); }],
    ["a work folder that is not synced", "dog_leftovers", 409, workFolder],
    ["a stray file under /data", "dog_leftovers", 409, (w) => w.machine(w.names.shared).write(`${place}/data/stray.txt`, "only here")],
    ["a conversation not yet written down", "dog_leftovers", 409, (w) => w.machine(w.names.shared).write(`${place}/data/.laterdog/providers/hosted/turn.jsonl`, "{}")],
    ["files changing while packed", "save_failed", 502, (w) => w.stepOn(w.names.shared, (label) => (label === "pack-state" ? { after: (out) => out.replace("rc 0", "rc 1") } : undefined))],
    ["a save that fails", "save_failed", 502, (w) => w.stepOn(w.names.shared, (label) => (label === "pack-state" ? { after: (out) => out.replace("rc 0", "rc 2") } : undefined))],
    ["a stored copy that arrives damaged", "restore_failed", 502, (w) => w.stepOn(w.names.shared, (label) => {
      if (label !== "adopt") return;
      const copy = w.stored()!;
      const bytes = copy.bytes.slice();
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
      w.bucket.objects.set(profileKey(PERSON, DOG), { ...copy, bytes });
    })],
    ["a full disk on its new computer", "no_room", 409, (w) => { w.machine(w.names.own()).used = 0.9 * w.machine(w.names.own()).total; }],
    ["a stored copy replaced while moving", "copy_changed", 409, (w) => w.stepOn(w.names.own(), (label) => {
      if (label !== "du") return;
      w.bucket.objects.set(profileKey(PERSON, DOG), { bytes: new Uint8Array([1]), customMetadata: { sha256: "c".repeat(64) }, uploaded: new Date() });
    })],
  ];

  it.each(REFUSALS)("refuses %s with %s and leaves the dog as it was", async (_name, code, status, arrange) => {
    const w = world();
    await w.seed();
    await arrange(w);
    const before = { home: w.homeOn(w.names.shared), place: w.placeOn(w.names.shared), programs: w.machine(w.names.shared).programs() };
    const moved = await w.promote();
    expect({ code: w.code(moved), status: moved.body.error.status ?? moved.status }).toEqual({ code, status });
    expect(w.record()?.tier ?? "shared").toBe("shared");
    expect(w.record()?.migrating).toBeUndefined();
    expect(await w.admits()).toEqual([w.names.shared]);
    expect({ home: w.homeOn(w.names.shared), place: w.placeOn(w.names.shared), programs: w.machine(w.names.shared).programs() }).toEqual(before);
    if (code !== "restore_failed" && code !== "copy_changed") expect(w.storedHome()).toEqual({ "notes.txt": "first notes" });
    expect(w.machine(w.names.own()).running).toBe(false);
  });

  it("refuses a leftover home on the shared computer that changed, and leaves the own computer as the holder", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const shared = w.machine(w.names.shared);
    shared.write(`${boxHome(DOG)}/unknown.txt`, "written by something", 0);
    const copy = sha(w.stored()!.bytes);
    const back = await w.demote();
    expect(w.code(back)).toBe("leftover_home");
    expect(shared.read(`${boxHome(DOG)}/unknown.txt`)).toBe("written by something");
    expect(sha(w.stored()!.bytes)).toBe(copy);
    expect(await w.admits()).toEqual([w.names.own()]);
  });

  it("kills nothing without stop, and with stop ends the dog's programs and moves it", async () => {
    const w = world();
    await w.seed();
    const shared = w.machine(w.names.shared);
    shared.runProgram(uid(w), "node");
    shared.runProgram(uid(w) + 1, "other-dog");
    shared.desktops.set(DOG, 1_000);
    await w.box(w.names.shared).machineExec(PERSON, DOG, { command: "true", timeoutMs: 5_000 });
    expect(w.code(await w.promote())).toBe("dog_working");
    expect(shared.programs()).toEqual([`${uid(w)} node`, `${uid(w) + 1} other-dog`]);
    expect(shared.desktops.has(DOG)).toBe(true);
    const moved = await w.promote({ stop: true });
    expect(moved.body).toMatchObject({ ok: true, tier: "dedicated" });
    expect(shared.programs()).toEqual([`${uid(w) + 1} other-dog`]);
    expect(await w.admits()).toEqual([w.names.own()]);
  });

  it("says why a save was not published when it cannot confirm which computer holds the dog", async () => {
    const w = world();
    const holder = await w.seed();
    const kept = sha(w.stored()!.bytes);
    w.machine(holder).write(`${boxHome(DOG)}/notes.txt`, "later notes");
    vi.spyOn(w.raw(holder) as unknown as { holdersFor(person: string, dogs: string[]): Promise<undefined> }, "holdersFor").mockResolvedValue(undefined);

    expect(await w.raw(holder).save(DOG)).toBeUndefined();

    const journal = [...w.bucket.objects.entries()].filter(([key]) => key.includes("/journal/")).map(([, value]) => new TextDecoder().decode(value.bytes)).join("\n");
    expect(journal).toContain("it could not be confirmed which computer holds this dog");
    expect(sha(w.stored()!.bytes)).toBe(kept);
    vi.restoreAllMocks();
  });

  it("refuses a call that chose the old computer before the move and arrives after it, and writes nothing", async () => {
    const w = world();
    await w.seed();
    const old = w.box(w.names.shared);
    expect((await w.promote()).body.ok).toBe(true);
    const copy = sha(w.stored()!.bytes);
    expect(await old.machineWrite(PERSON, DOG, "stale.txt", new TextEncoder().encode("late"))).toMatchObject({ status: 409, body: { error: { code: "dog_moved" } } });
    expect(await old.saveAsked(DOG)).toMatchObject({ refusal: { code: "dog_moved" } });
    expect(await old.save(DOG)).toBeUndefined();
    expect(w.machine(w.names.shared).exists(boxHome(DOG))).toBe(false);
    expect(sha(w.stored()!.bytes)).toBe(copy);
  });

  it("refuses to move anything in the first five minutes of a version", async () => {
    const w = world();
    await w.seed();
    w.env.CF_VERSION_METADATA = { timestamp: new Date(Date.now() - 60_000).toISOString() };
    w.raw(w.names.shared);
    (w.raw(w.names.shared) as unknown as { env: Record<string, unknown> }).env.CF_VERSION_METADATA = w.env.CF_VERSION_METADATA;
    const moved = await w.promote();
    expect({ status: moved.status, code: w.code(moved) }).toEqual({ status: 503, code: "too_soon" });
    expect(w.record()).toBeUndefined();
  });

  it("takes a dog that has rested off the shared computer, or whose computer is off, from storage", async () => {
    for (const away of ["rested", "stopped"] as const) {
      const w = world();
      await w.seed();
      const shared = w.machine(w.names.shared);
      shared.seen.length = 0;
      if (away === "rested") rmSync(shared.path(`/home/dog/box/${DOG}`), { recursive: true, force: true });
      else await shared.destroy();
      const moved = await w.promote();
      expect(moved.body).toMatchObject({ ok: true, tier: "dedicated" });
      expect(shared.seen).not.toContain("pack-run");
      expect(w.homeOn(w.names.own())).toEqual({ "notes.txt": "first notes" });
      expect((await w.demote()).body).toMatchObject({ ok: true, tier: "shared" });
    }
  });

  it("refuses a dog whose home has rested while files it has not synced stay behind", async () => {
    const w = world();
    await w.seed();
    workFolder(w);
    rmSync(w.machine(w.names.shared).path(`/home/dog/box/${DOG}`), { recursive: true, force: true });
    expect(w.code(await w.promote())).toBe("dog_leftovers");
    expect(w.machine(w.names.shared).read(`${place}/data/project/unsynced.txt`)).toBe("not synced yet");
  });

  it("deletes nothing before the commit, and clears rebuildable files only after it", async () => {
    const w = world();
    await w.seed();
    const shared = w.machine(w.names.shared);
    shared.write(`${place}/data/.laterdog/attachments/picture.png`, "rebuildable");
    shared.write(`${place}/data/keep.txt`, "stray");
    expect(w.code(await w.promote())).toBe("dog_leftovers");
    expect(shared.read(`${place}/data/.laterdog/attachments/picture.png`)).toBe("rebuildable");
    rmSync(shared.path(`${place}/data/keep.txt`));
    expect((await w.promote()).body.ok).toBe(true);
    expect(shared.exists(`${place}/data/.laterdog/attachments/picture.png`)).toBe(false);
  });

  it("moves back with its own computer's latest files, then goes back to a daily copy there", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const own = w.machine(w.names.own());
    const copy = w.stored()!;
    w.bucket.objects.set(profileKey(PERSON, DOG), { ...copy, customMetadata: { ...copy.customMetadata, savedAt: "2026-01-02T03:04:05.000Z" } });
    own.write(`${boxHome(DOG)}/notes.txt`, "written on its own computer");
    expect((await w.call("POST", `/v1/box/desktops/${DOG}/save`)).status).toBe(200);
    expect([...w.bucket.objects.keys()]).toContain(`box/${PERSON}/profiles-daily/${DOG}/2026-01-02.tgz`);
    const went = await w.call("POST", `/v1/box/desktops/${DOG}/go-back`, { copy: { kind: "day", name: "2026-01-02" } });
    expect(went.body).toMatchObject({ went: { went: true } });
    expect(w.homeOn(w.names.own())).toMatchObject({ "notes.txt": "first notes" });
    own.write(`${boxHome(DOG)}/notes.txt`, "newer still");
    w.quiet(w.names.own());
    const back = await w.demote();
    expect(back.body).toMatchObject({ ok: true, tier: "shared", cleaned: true });
    expect(w.homeOn(w.names.shared)).toMatchObject({ "notes.txt": "newer still" });
    expect(await w.admits()).toEqual([w.names.shared]);
    expect(own.running).toBe(false);
  });

  it("moves back to another shared computer when the first has no room, without needing its disk", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const shared = w.machine(w.names.shared);
    shared.used = 0.9 * shared.total;
    const back = await w.demote();
    expect(back.body).toMatchObject({ ok: true, tier: "shared", placement: { shard: 1 } });
    expect(w.homeOn(w.names.shard(1))).toEqual({ "notes.txt": "first notes" });
    expect(await w.admits()).toEqual([w.names.shard(1)]);
  });

  it("removes the extra shared computer it started for a move that then failed", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const shared = w.machine(w.names.shared);
    shared.used = 0.9 * shared.total;
    w.stepOn(w.names.shard(1), (label) => {
      if (label !== "du") return;
      w.bucket.objects.set(profileKey(PERSON, DOG), { bytes: new Uint8Array([1]), customMetadata: { sha256: "c".repeat(64) }, uploaded: new Date() });
    });
    const back = await w.demote();
    expect(back.body).toMatchObject({ ok: false, error: { code: "copy_changed" } });
    expect(w.machine(w.names.shard(1)).seen).toContain("unpack");
    expect(w.machine(w.names.shard(1)).running).toBe(false);
    expect(w.record()?.leftover).toBeUndefined();
    expect(await w.admits()).toEqual([w.names.own()]);
  });

  it("removes an emptied extra computer once it is free, and keeps trying until it is", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const shared = w.machine(w.names.shared);
    shared.used = 0.9 * shared.total;
    expect((await w.demote()).body).toMatchObject({ ok: true, placement: { shard: 1 } });
    const extra = w.raw(w.names.shard(1)) as unknown as { moveDogs: Set<string> };
    extra.moveDogs.add("arriving");
    w.quiet(w.names.shard(1));
    expect((await w.promote()).body).toMatchObject({ ok: true, cleaned: true });
    expect(w.machine(w.names.shard(1)).running).toBe(true);
    expect(w.record()?.leftover).toBe(1);
    extra.moveDogs.delete("arriving");
    expect((await w.promote()).body).toMatchObject({ ok: true, already: true, cleaned: true });
    expect(w.machine(w.names.shard(1)).running).toBe(false);
    expect(w.record()?.leftover).toBeUndefined();
  });

  it("clears an upload this computer left half made when its copy of a dog is dropped", async () => {
    const w = world();
    await w.seed();
    w.stepOn(w.names.shared, (label) => (label === "rest" ? { stdout: "kept unknown\n" } : undefined));
    expect((await w.promote()).body).toMatchObject({ ok: true, cleaned: false });
    w.stepOn(w.names.shared, undefined);
    const writer = (w.raw(w.names.shared) as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString();
    const stranded = incomingKey(PERSON, DOG, writer);
    w.bucket.objects.set(stranded, { bytes: new Uint8Array([1]), customMetadata: {}, uploaded: new Date() });
    expect((await w.promote()).body).toMatchObject({ ok: true, already: true, cleaned: true });
    expect([...w.bucket.objects.keys()]).not.toContain(stranded);
  });

  it("removes a home that landed after the unpack was given up on", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const shared = w.machine(w.names.shared);
    shared.used = 0.9 * shared.total;
    w.stepOn(w.names.shard(1), (label) => (label === "unpack" ? { after: () => "still unpacking\n" } : undefined));
    const back = await w.demote();
    expect(back.body).toMatchObject({ ok: false, error: { code: "restore_failed" } });
    expect(w.machine(w.names.shard(1)).exists(boxHome(DOG))).toBe(false);
    expect(w.machine(w.names.shard(1)).running).toBe(false);
    expect(w.record()?.leftover).toBeUndefined();
    expect(await w.admits()).toEqual([w.names.own()]);
  });

  it("clears what a move left behind when asked for the same move again", async () => {
    const w = world();
    await w.seed();
    w.stepOn(w.names.shared, (label) => (label === "rest" ? { stdout: "kept unknown\n" } : undefined));
    expect((await w.promote()).body).toMatchObject({ ok: true, cleaned: false });
    expect(w.record()?.leftover).toBe(0);
    expect(w.machine(w.names.shared).exists(boxHome(DOG))).toBe(true);
    expect(await w.admits()).toEqual([w.names.own()]);
    w.stepOn(w.names.shared, undefined);
    expect((await w.promote()).body).toMatchObject({ ok: true, already: true, cleaned: true });
    expect(w.record()?.leftover).toBeUndefined();
    expect(w.machine(w.names.shared).exists(boxHome(DOG))).toBe(false);
  });

  it("refuses the move from an old computer of its own while the dog moves or once it has its own box", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    expect(await w.box(w.names.shared).importComputer(PERSON, DOG, "cmp_old")).toMatchObject({ ok: false, code: "own_computer" });
    const refused = world();
    await refused.seed();
    (refused.raw(refused.names.shared) as unknown as { movers: Map<string, string> }).movers.set(DOG, "another");
    expect(await refused.box(refused.names.shared).importComputer(PERSON, DOG, "cmp_old")).toMatchObject({ ok: false, code: "move_in_progress" });
  });

  it("installs shared tools on running own computers without waking others, and shares no sign-in from one", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const own = w.machine(w.names.own());
    await w.call("POST", "/v1/box/shared/tools", { manager: "npm", packages: ["typescript"] });
    expect(own.seen.filter((label) => label === "agent POST /shared/tools")).toHaveLength(1);
    await own.destroy();
    const started = own.starts.length;
    await w.call("POST", "/v1/box/shared/tools", { manager: "npm", packages: ["tsx"] });
    expect(own.starts).toHaveLength(started);
    const refused = await w.call("POST", `/v1/box/desktops/${DOG}/share-login`, { site: "example.test" });
    expect({ status: refused.status, code: w.code(refused) }).toEqual({ status: 409, code: "own_computer" });
    expect(own.starts).toHaveLength(started);
    own.seen.length = 0;
    await w.call("GET", `/v1/box/desktops/${DOG}/files?path=notes.txt`);
    expect(own.seen.filter((label) => label === "agent POST /shared/tools").length).toBeGreaterThan(0);
  });

  it("stops own computers before the directory that holds their records", async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const stopped: string[] = [];
    for (const name of [w.names.shared, w.names.own()]) {
      const container = w.machine(name);
      const destroy = container.destroy.bind(container);
      container.running = true;
      container.destroy = async () => { stopped.push(name); await destroy(); };
    }
    expect((await w.call("DELETE", "/v1/box")).body).toEqual({ stopped: true });
    expect(stopped).toEqual([w.names.own(), w.names.shared]);
  });
});

describe("a dog's own computer", { timeout: 120_000 }, () => {
  const settled = async () => {
    const w = world();
    await w.seed();
    expect((await w.promote()).body.ok).toBe(true);
    const own = w.machine(w.names.own());
    w.quiet(w.names.own());
    const idle = () => {
      w.kv(w.names.own()).put("asked-at", Date.now() - 3 * 60 * 60_000);
      w.kv(w.names.own()).delete("sleep-tried-at");
      return w.raw(w.names.own()).alarm();
    };
    return { w, own, idle };
  };

  it("sleeps when clean, even for the owner, and brings back its own last save on waking", async () => {
    const { w, own, idle } = await settled();
    own.write(`${boxHome(DOG)}/notes.txt`, "the latest work", 0);
    await idle();
    expect(own.running).toBe(false);
    expect(w.storedHome()).toMatchObject({ "notes.txt": "the latest work" });
    expect(await w.call("GET", `/v1/box/desktops/${DOG}/files?path=notes.txt`)).toEqual({ status: 200, body: "the latest work" });
    expect(own.running).toBe(true);
  });

  it("stays awake while programs run or files sit outside the saved home", async () => {
    const { w, own, idle } = await settled();
    const dogUid = (w.raw(w.names.own()) as unknown as { dog(name: string): { uid: number } }).dog(DOG).uid;
    own.runProgram(dogUid, "node");
    await idle();
    expect(own.running).toBe(true);
    (await own.exec(["/bin/sh", "-c", `pkill -KILL -U ${dogUid}`]));
    own.write(`${place}/data/only-here.txt`, "x");
    await idle();
    expect(own.running).toBe(true);
    const journal = [...w.bucket.objects.entries()].filter(([key]) => key.includes("/journal/") && key.includes("sleep-put-off")).map(([, value]) => new TextDecoder().decode(value.bytes)).join("\n");
    expect(journal).toContain("/data/only-here.txt");
    rmSync(own.path(`${place}/data/only-here.txt`));
    await idle();
    expect(own.running).toBe(false);
  });

  it("never rests its one dog, and bills as the smaller machine", async () => {
    const { w, own } = await settled();
    own.used = 0.9 * own.total;
    w.kv(w.names.own()).put("dog-used", {});
    (w.raw(w.names.own()) as unknown as { used: Map<string, number> }).used.clear();
    w.kv(w.names.own()).put("billed-at", Date.now() - 100_000);
    own.seen.length = 0;
    await w.raw(w.names.own()).alarm();
    expect(own.seen).not.toContain("rest");
    expect(own.exists(boxHome(DOG))).toBe(true);
    const billed = w.spends.at(-1)!.spend;
    expect(billed.units).toBe(100);
    expect(billed.micros).toBeLessThan(1_800);
  });
});

describe("a move cut short at any step", { timeout: 300_000 }, () => {
  async function prepared(to: "promote" | "demote") {
    const w = world();
    await w.seed();
    if (to === "demote") {
      expect((await w.promote()).body.ok).toBe(true);
      w.quiet(w.names.own());
    }
    return w;
  }

  async function invariants(w: World) {
    const holder = w.record()?.tier === "dedicated" ? w.names.own() : w.names.shard(w.raw(w.names.shared).placements().dogs[DOG] ?? 0);
    expect(await w.admits()).toEqual([holder]);
    expect(w.record()?.migrating).toBeUndefined();
    await w.box(holder).ensure(PERSON);
    const read = await w.box(holder).machineRead(PERSON, DOG, "notes.txt");
    expect(new TextDecoder().decode(read.bytes)).toBe("first notes");
    expect(w.storedHome()).toEqual({ "notes.txt": "first notes" });
    const copy = sha(w.stored()!.bytes);
    for (const name of [w.names.shared, w.names.own()]) if (name !== holder) expect(await w.raw(name).save(DOG)).toBeUndefined();
    expect(sha(w.stored()!.bytes)).toBe(copy);
  }

  async function steps(to: "promote" | "demote"): Promise<string[]> {
    const w = await prepared(to);
    const seen: string[] = [];
    for (const [side, name] of [["shared", w.names.shared], ["own", w.names.own()]] as const) w.stepOn(name, (label) => { seen.push(`${side} ${label}`); });
    expect((await w[to]()).body.ok).toBe(true);
    return seen;
  }

  async function cut(to: "promote" | "demote", at: number, how: "fails" | "restarts") {
    const w = await prepared(to);
    const both = [w.names.shared, w.names.own()];
    let count = 0;
    let lost!: () => void;
    const gone = new Promise<void>((resolve) => { lost = resolve; });
    for (const name of both) {
      w.stepOn(name, async (label) => {
        if ((count += 1) !== at) return;
        for (const each of both) w.stepOn(each, undefined);
        if (how === "fails") {
          if (label.startsWith("agent ")) return { status: 500 };
          throw new Error("the computer did not answer");
        }
        w.restartDirectory();
        lost();
        if (name === w.names.shared) await new Promise(() => undefined);
      });
    }
    const finished = w[to]();
    if (how === "fails") await finished;
    else await Promise.race([gone.then(() => new Promise((resolve) => setTimeout(resolve, 500))), finished]);
    await invariants(w);
  }

  async function everyStep(to: "promote" | "demote", how: "fails" | "restarts") {
    const seen = await steps(to);
    expect(seen.length).toBeGreaterThan(20);
    for (let first = 0; first < seen.length; first += 6) {
      await Promise.all(seen.slice(first, first + 6).map((step, offset) => cut(to, first + offset + 1, how).catch((error: Error) => {
        error.message = `${to} ${how} at call ${first + offset + 1} (${step}): ${error.message}`;
        throw error;
      })));
    }
  }

  it.each(["promote", "demote"] as const)("when any step of %s fails, one computer holds the dog with its latest files", async (to) => {
    await everyStep(to, "fails");
  });

  it.each(["promote", "demote"] as const)("when the directory restarts in the middle of any step of %s, one computer holds the dog with its latest files", async (to) => {
    await everyStep(to, "restarts");
  });
});
