import { describe, expect, it, vi } from "vitest";
import { BOX_INSTANCE, BOX_KEY_HEADER, BOX_UID_HEADER, CRITICAL_RECLAIM_AT, CRITICAL_RECLAIM_MS, PersonalBox } from "../src/box";
import { HEAVY_DOG_PROMOTE_BYTES, HEAVY_DOG_SAVE_BYTES, HEAVY_DOG_SAVE_EVERY_MS, REST_AFTER_MS, RESTART_RETRY_MS, ROOM_CHECK_EVERY_MS, SEND_TRIES } from "../src/box-keeping";
import { ENTER_DOG } from "../src/box-machine";
import { profileKey } from "../src/box-routes";
import { besidePrefix, changesBeside, changesIncomingKey, changesSwitchKey } from "../src/box-changes";
import { applyChangesScript, unpackScript } from "../src/box-restore";
import { adoptListScript, beginPackScript, clearPackScript, packProgram, packStateScript } from "../src/box-save";
import { incomingKey } from "../src/box-store";
import { FakeContainer, fakeState, loneBoxes } from "./fakes";
import { memoryBucket, workerStreams } from "./memory-bucket";

const cryptoModule = "node:crypto";
const { createHash } = await import(cryptoModule);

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

class FakeBoxAgent {
  readonly calls: Array<{ path: string; method: string; key: string | null; uid: string | null; body?: string }> = [];
  constructor(private readonly keyOf: () => string | undefined) {}
  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    this.calls.push({ path: url.pathname, method: init?.method ?? "GET", key: headers.get(BOX_KEY_HEADER), uid: headers.get(BOX_UID_HEADER), ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const expected = this.keyOf();
    if (expected !== undefined && headers.get(BOX_KEY_HEADER) !== expected) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    if (url.pathname === "/status") return Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 1, memory: null }, desktops: [] });
    if (url.pathname === "/profiles") return Response.json({ profiles: [{ dog: "dog-a" }, { dog: "dog-b" }] });
    if (url.pathname.startsWith("/desktops/") && init?.method === "POST") return Response.json({ desktop: { dog: "dog-a", display: 11, viewerPort: 6101, openedAt: 1, idleMs: 0, restarts: 0 } });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
}

function everyDogChanged(cmd: string[]): { stdout: string } | undefined {
  return /-newermt/.test(cmd[2] ?? "") ? { stdout: "dog-a\ndog-b\n" } : undefined;
}

function box(saved: (key: string) => unknown = () => null) {
  const container = new FakeContainer();
  container.reply = everyDogChanged;
  const env = { BOX: loneBoxes, BOX_STATE: { get: async () => null, head: async (key: string) => saved(key), put: async () => undefined } } as unknown as Env;
  const instance = new PersonalBox(fakeState({ alarm: null } as never, container), env);
  const agent = new FakeBoxAgent(() => (container.starts.at(-1) as { env?: Record<string, string> } | undefined)?.env?.LATERDOG_BOX_KEY);
  container.agent = agent;
  return { container, instance, agent };
}

describe("the personal box keeps dogs apart", () => {
  it("starts each box with its own key and sends it on every call to the box program", async () => {
    const { container, instance, agent } = box();
    await instance.ensure("person-1");
    const key = (container.starts[0] as { env: Record<string, string> }).env.LATERDOG_BOX_KEY!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await instance.status()).toBeDefined();
    await instance.open("dog-a");
    expect(agent.calls.length).toBeGreaterThan(2);
    expect(agent.calls.every((call) => call.key === key)).toBe(true);
    container.running = false;
    await instance.ensure("person-1");
    expect((container.starts[1] as { env: Record<string, string> }).env.LATERDOG_BOX_KEY).not.toBe(key);
  });

  it("restarts a box that an earlier version started without a key or on another image, saving its dogs first", async () => {
    const { container, instance, agent } = box();
    container.running = true;
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    storage.kv.put("box", { person: "person-1", generation: 3, startedAt: 1 });
    const saves: string[] = [];
    (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => { saves.push(dog); return { dog }; };
    expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 4 });
    expect(saves).toEqual(["dog-a", "dog-b"]);
    expect(agent.calls[0]).toMatchObject({ path: "/profiles", key: null });
    expect((container.starts[0] as { env: Record<string, string> }).env.LATERDOG_BOX_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 4 });
    storage.kv.put("box", { ...storage.kv.get<Record<string, unknown>>("box"), image: "laterdog-box:older" });
    expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 5 });
    expect(container.starts).toHaveLength(2);
  });

  it("starts the box on the machine size twenty dogs' engines need, and moves a running box from the smaller size, saving its dogs first", async () => {
    const { container, instance } = box();
    await instance.ensure("person-1");
    expect((container.starts[0] as { instance?: string }).instance).toBe(BOX_INSTANCE);
    expect(BOX_INSTANCE).toBe("standard-4");
    container.running = true;
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 1 });
    storage.kv.put("box", { ...storage.kv.get<Record<string, unknown>>("box"), instance: "standard-3" });
    const saves: string[] = [];
    (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => { saves.push(dog); return { dog }; };
    expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 2 });
    expect(saves).toEqual(["dog-a", "dog-b"]);
    expect((container.starts[1] as { instance?: string }).instance).toBe("standard-4");
    expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 2 });
  });

  it("runs each dog's commands as that dog's own user, and opens its desktop as that user", async () => {
    const { container, instance, agent } = box();
    for (const dog of ["dog-a", "dog-b", "dog-a"]) await instance.machineExec("person-1", dog, { command: "id", timeoutMs: 5_000 });
    const commands = container.execs.filter((one) => one.cmd[0] === ENTER_DOG).map((one) => one.cmd.slice(1, 3));
    expect(commands).toEqual([["dog-a", "30001"], ["dog-b", "30002"], ["dog-a", "30001"]]);
    expect(container.execs.filter((one) => one.cmd[0] === ENTER_DOG).every((one) => one.options?.user === undefined)).toBe(true);
    const prepared = container.execs.filter((one) => one.cmd[0] === "/bin/bash" && /useradd/.test(one.cmd[2] ?? ""));
    expect(prepared.map((one) => /useradd -u (\d+)/.exec(one.cmd[2]!)![1])).toEqual(["30001", "30002"]);
    await instance.open("dog-b");
    const opened = agent.calls.find((call) => call.path === "/desktops/dog-b" && call.method === "POST");
    expect(JSON.parse(opened!.body!)).toEqual({ uid: 30002 });
  });

  it("restarts a box once when several calls find it on an older image at the same time, so the running box keeps the key the object holds", async () => {
    const { container, instance } = box();
    container.running = true;
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    storage.kv.put("box", { person: "person-1", generation: 2, startedAt: 1, key: "a".repeat(64), image: "laterdog-box:older" });
    let saving = 0;
    (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => { saving += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return { dog }; };
    const answers = await Promise.all([instance.ensure("person-1"), instance.ensure("person-1"), instance.ensure("person-1")]);
    expect(answers).toEqual([{ started: true, generation: 3 }, { started: true, generation: 3 }, { started: true, generation: 3 }]);
    expect(container.starts).toHaveLength(1);
    expect(saving).toBe(2);
    expect((container.starts[0] as { env: Record<string, string> }).env.LATERDOG_BOX_KEY).toBe(storage.kv.get<{ key: string }>("box")!.key);
    expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 3 });
  });
});

describe("the personal box restarts without losing a dog's files", () => {
  const signals = (container: FakeContainer) => container.execs.map((one) => one.cmd[2] ?? "").filter((script) => /pkill -(STOP|CONT)/.test(script));
  const older = (instance: PersonalBox) => {
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    storage.kv.put("box", { person: "person-1", generation: 2, startedAt: 1, key: "a".repeat(64), image: "laterdog-box:older", instance: BOX_INSTANCE });
    return storage;
  };

  it("holds every dog's programs, saves only the dogs whose files changed since their last copy, then restarts", async () => {
    const { container, instance } = box();
    container.running = true;
    container.reply = (cmd) => (/-newermt/.test(cmd[2] ?? "") ? { stdout: "dog-b\n" } : undefined);
    older(instance);
    const order: string[] = [];
    (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => { order.push(`save ${dog} after ${signals(container).length} signals`); return { dog }; };
    expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 3 });
    expect(order).toEqual(["save dog-b after 1 signals"]);
    expect(signals(container)).toEqual(["pkill -STOP -U 30001\npkill -STOP -U 30002\ntrue"]);
    expect(container.starts).toHaveLength(1);
  });

  it("keeps running when a dog with changes cannot be saved, lets the dogs go on, and tries again only after half an hour", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-18T17:00:00Z"), toFake: ["Date"] });
    try {
      const { container, instance } = box();
      container.running = true;
      const storage = older(instance);
      const tried: string[] = [];
      let room = false;
      (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => { tried.push(dog); return dog === "dog-a" && !room ? undefined : { dog }; };
      expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 2 });
      expect(container.running).toBe(true);
      expect(container.starts).toHaveLength(0);
      expect(tried).toEqual(["dog-a", "dog-b"]);
      expect(signals(container)).toEqual(["pkill -STOP -U 30001\npkill -STOP -U 30002\ntrue", "pkill -CONT -U 30001\npkill -CONT -U 30002\ntrue"]);
      expect(storage.kv.get<{ image: string }>("box")!.image).toBe("laterdog-box:older");
      vi.setSystemTime(Date.now() + RESTART_RETRY_MS - 1000);
      expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 2 });
      expect(tried).toHaveLength(2);
      room = true;
      vi.setSystemTime(Date.now() + 2000);
      expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 3 });
      expect(tried).toEqual(["dog-a", "dog-b", "dog-a", "dog-b"]);
      expect(container.starts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends every dog's working folder files home before holding them and again while they are held, busy dogs included", async () => {
    const { container, instance } = box();
    container.running = true;
    older(instance);
    (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => ({ dog });
    expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 3 });
    const scripts = container.execs.map((one) => one.cmd[2] ?? "");
    const stopAt = scripts.findIndex((script) => script.includes("pkill -STOP"));
    const sends = (from: string[]) => from.filter((script) => script.includes("flush-all"));
    expect(sends(scripts.slice(0, stopAt))).toHaveLength(2);
    expect(sends(scripts.slice(stopAt))).toHaveLength(2);
    expect(sends(scripts).map((script) => script.includes("pgrep"))).toEqual([false, false, false, false]);
  });

  it("keeps running while a dog's working folder files cannot be sent home, and goes ahead after the fourth try, naming that dog", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-21T17:00:00Z"), toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => { said.push(line); });
    try {
      const { container, instance } = box();
      container.running = true;
      older(instance);
      container.reply = (cmd) => ((cmd[2] ?? "").includes("flush-all") && (cmd[2] ?? "").includes("'dog-b'") ? { exitCode: 1 } : everyDogChanged(cmd));
      (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => ({ dog });
      for (let tried = 1; tried < SEND_TRIES; tried++) {
        expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 2 });
        expect(signals(container).at(-1)).toBe("pkill -CONT -U 30001\npkill -CONT -U 30002\ntrue");
        vi.setSystemTime(Date.now() + RESTART_RETRY_MS + 1000);
      }
      expect(said.join("\n")).toContain("working folder files of 1 of its dogs could not be sent home (dog-b)");
      expect(container.starts).toHaveLength(0);
      expect(await instance.ensure("person-1")).toEqual({ started: true, generation: 3 });
      expect(said.join("\n")).toContain("the working folder files of 1 of its dogs could not be sent home in 4 tries (dog-b); what could be packed is in each dog's home under unsent-work/");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("keeps running when the box does not say which dogs are on it", async () => {
    const { container, instance, agent } = box();
    container.running = true;
    older(instance);
    const answer = agent.fetch;
    (agent as { fetch: typeof agent.fetch }).fetch = async (input, init) => (new URL(input).pathname === "/profiles" ? Response.json({ error: { code: "busy" } }, { status: 503 }) : answer(input, init));
    expect(await instance.ensure("person-1")).toEqual({ started: false, generation: 2 });
    expect(container.running).toBe(true);
    expect(container.starts).toHaveLength(0);
    expect(signals(container)).toEqual([]);
  });

  it("streams a dog's packed home off the box into storage with its size and checksum, keeps no copy on the box, and leaves one object behind", async () => {
    workerStreams();
    const container = new FakeContainer();
    const sum = createHash("sha256").update("packed").digest("hex");
    container.reply = (cmd) => {
      if (cmd[0] === "/bin/bash" && cmd[1] === packProgram("dog-a")) return { stdout: "packed" };
      const script = cmd[2] ?? "";
      if (script === beginPackScript("dog-a")) return { stdout: "started\n" };
      if (script === packStateScript("dog-a")) return { stdout: `rc 1\nsum ${sum}\nsaid tar: dog-a/home/app.log: file changed as we read it\n` };
      return script === clearPackScript() ? { stdout: "cleared\n" } : undefined;
    };
    const bucket = memoryBucket();
    const instance = new PersonalBox(fakeState({ alarm: null } as never, container), { BOX: loneBoxes, BOX_STATE: bucket } as unknown as Env);
    const agent = new FakeBoxAgent(() => (container.starts.at(-1) as { env?: Record<string, string> } | undefined)?.env?.LATERDOG_BOX_KEY);
    container.agent = agent;
    await instance.ensure("person-1");
    const before = Date.now();
    const saved = await instance.save("dog-a");
    expect(saved).toMatchObject({ dog: "dog-a", bytes: 6, sha256: sum });
    expect(Date.parse(saved!.savedAt)).toBeGreaterThanOrEqual(before);
    const homes = [...bucket.objects.entries()].filter(([key]) => key.includes("/profiles"));
    expect(homes.map(([key, stored]) => ({ key, text: new TextDecoder().decode(stored.bytes), facts: stored.customMetadata }))).toEqual([{ key: profileKey("person-1", "dog-a"), text: "packed", facts: { sha256: sum, savedAt: saved!.savedAt } }]);
    expect(bucket.uploads.map((upload) => [upload.key, upload.state])).toEqual([[incomingKey("person-1", "dog-a", "lone box"), "complete"], [profileKey("person-1", "dog-a"), "complete"]]);
    const ran = container.execs.map((one) => (one.cmd[0] === "/bin/bash" && one.cmd[1] !== "-c" ? `run ${one.cmd[1]}` : one.cmd[2] ?? ""));
    const from = ran.indexOf(beginPackScript("dog-a"));
    expect(ran.slice(from)).toEqual([beginPackScript("dog-a"), `run ${packProgram("dog-a")}`, packStateScript("dog-a"), clearPackScript(), adoptListScript("dog-a", sum)]);
    expect(container.execs.slice(from).every((one) => one.options?.env?.HOME === "/root")).toBe(true);
    expect(agent.calls.some((call) => call.path.startsWith("/profiles/"))).toBe(false);
  });

  function changesBox(listed: boolean, on = true, wholeAge = 60_000) {
    workerStreams();
    const container = new FakeContainer();
    const whole = createHash("sha256").update("the whole copy").digest("hex") as string;
    const sum = createHash("sha256").update("packed").digest("hex") as string;
    container.reply = (cmd) => {
      if (cmd[0] === "/bin/bash" && cmd[1] === packProgram("dog-a")) return { stdout: "packed" };
      const script = cmd[2] ?? "";
      if (script === beginPackScript("dog-a", undefined, whole)) return { stdout: listed ? "started\n" : "nolist\n" };
      if (script === beginPackScript("dog-a")) return { stdout: "started\n" };
      if (script === packStateScript("dog-a")) return { stdout: `rc 0\nsum ${sum}\nsaid \n` };
      if (script === adoptListScript("dog-a", sum)) return { stdout: "adopted\n" };
      return script === clearPackScript() ? { stdout: "cleared\n" } : undefined;
    };
    const bucket = memoryBucket();
    const key = profileKey("person-1", "dog-a");
    const wholeAt = new Date(Date.now() - wholeAge).toISOString();
    const instance = new PersonalBox(fakeState({ alarm: null } as never, container), { BOX: loneBoxes, BOX_STATE: bucket } as unknown as Env);
    container.agent = new FakeBoxAgent(() => (container.starts.at(-1) as { env?: Record<string, string> } | undefined)?.env?.LATERDOG_BOX_KEY);
    const ran = (): string[] => container.execs.map((one) => (one.cmd[0] === "/bin/bash" && one.cmd[1] !== "-c" ? `run ${one.cmd[1]}` : one.cmd[2] ?? "")).filter((script) => /pack|laterdog-box-save/.test(script));
    const ready = async (): Promise<void> => {
      await bucket.put(key, "the whole copy", { customMetadata: { sha256: whole, savedAt: wholeAt } });
      if (on) await bucket.put(changesSwitchKey("person-1"), "on");
      await instance.ensure("person-1");
    };
    return { container, bucket, instance, key, whole, wholeAt, sum, ran, ready };
  }

  it("sends only what changed over the whole copy the box has a list for, and leaves that whole copy as it is", async () => {
    const { bucket, instance, key, whole, wholeAt, sum, ran, ready } = changesBox(true);
    await ready();
    const saved = await instance.save("dog-a");
    expect(saved).toEqual({ dog: "dog-a", bytes: 14, sha256: whole, savedAt: saved!.savedAt, changesBytes: 6 });
    expect(ran()).toEqual([beginPackScript("dog-a", undefined, whole), `run ${packProgram("dog-a")}`, packStateScript("dog-a"), clearPackScript()]);
    expect(bucket.objects.get(key)!.customMetadata).toEqual({ sha256: whole, savedAt: wholeAt });
    const changes = bucket.objects.get(changesBeside(key, whole))!;
    expect(new TextDecoder().decode(changes.bytes)).toBe("packed");
    expect(changes.customMetadata).toEqual({ sha256: sum, savedAt: saved!.savedAt, over: whole });
    expect(bucket.objects.has(changesIncomingKey("person-1", "dog-a", "lone box"))).toBe(false);
    expect(await instance.saved()).toEqual([{ dog: "dog-a", bytes: 14, sha256: whole, savedAt: saved!.savedAt, changesBytes: 6 }]);
  });

  it("saves a whole copy when the box has no list for the stored one, and drops the changes that belonged to it", async () => {
    const { bucket, instance, key, whole, wholeAt, sum, ran, ready } = changesBox(false);
    await ready();
    await bucket.put(changesBeside(key, whole), "old", { customMetadata: { sha256: "c".repeat(64), over: whole, savedAt: wholeAt } });
    const saved = await instance.save("dog-a");
    expect(saved).toEqual({ dog: "dog-a", bytes: 6, sha256: sum, savedAt: saved!.savedAt });
    expect(ran()).toEqual([beginPackScript("dog-a", undefined, whole), beginPackScript("dog-a"), `run ${packProgram("dog-a")}`, packStateScript("dog-a"), clearPackScript(), adoptListScript("dog-a", sum)]);
    expect(bucket.objects.get(key)!.customMetadata).toEqual({ sha256: sum, savedAt: saved!.savedAt });
    expect([...bucket.objects.keys()].filter((name) => name.startsWith(besidePrefix(key)))).toEqual([]);
  });

  it("saves whole copies for a person whose switch is off, and once the whole copy is a day old", async () => {
    const off = changesBox(true, false);
    await off.ready();
    expect(await off.instance.save("dog-a")).toMatchObject({ sha256: off.sum, bytes: 6 });
    expect(off.ran()[0]).toBe(beginPackScript("dog-a"));
    const old = changesBox(true, true, 24 * 60 * 60_000 + 1_000);
    await old.ready();
    const saved = await old.instance.save("dog-a");
    expect(saved).toEqual({ dog: "dog-a", bytes: 6, sha256: old.sum, savedAt: saved!.savedAt });
    expect(old.ran()[0]).toBe(beginPackScript("dog-a"));
  });

  it("brings a home back from its whole copy and then the changes saved over it", async () => {
    const { container, bucket, instance, key, whole, sum, ready } = changesBox(true);
    await ready();
    await instance.save("dog-a");
    const uid = 30_001;
    container.agent = { fetch: async (input: string) => (new URL(input).pathname === "/profiles" ? Response.json({ profiles: [] }) : Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 1, memory: null }, desktops: [] })) } as never;
    const scripts = (): string[] => container.execs.map((one) => one.cmd[2] ?? "").filter((script) => script.includes(".incoming-dog-a"));
    const owner = (): { uid: number; gid: number } => { const found = /chown -R -h (\d+):(\d+) /.exec(scripts().at(-1) ?? ""); return { uid: Number(found?.[1] ?? uid), gid: Number(found?.[2] ?? uid) }; };
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("echo staged")) return { stdout: "staged\n" };
      return script.includes("--listed-incremental=/dev/null") ? { stdout: "ok\n" } : undefined;
    };
    container.stdins.length = 0;
    expect(await instance.restore("dog-a")).toBe("restored");
    expect(scripts()).toEqual([unpackScript("dog-a", owner(), whole, undefined, true), applyChangesScript("dog-a", owner(), sum)]);
    expect(container.stdins.map((bytes) => new TextDecoder().decode(bytes))).toEqual(["the whole copy", "packed"]);
    expect(bucket.objects.has(key)).toBe(true);
    container.reply = (cmd) => ((cmd[2] ?? "").includes("echo staged") ? { stdout: "staged\n" } : (cmd[2] ?? "").includes("--listed-incremental=/dev/null") ? { stdout: "checksum what arrived differs from the saved copy\n" } : undefined);
    expect(await instance.restore("dog-a")).toBe("refused");
  });

  it("reads the changes only once the whole copy is unpacked, since a large one takes longer than an unread download lasts", async () => {
    const { container, bucket, instance, key, ready } = changesBox(true);
    await ready();
    await instance.save("dog-a");
    container.agent = unlisted(() => Response.json({ profiles: [] }));
    const order: string[] = [];
    const get = bucket.get.bind(bucket);
    vi.spyOn(bucket, "get").mockImplementation(async (name: string, options?: Parameters<typeof get>[1]) => {
      order.push(name === key ? "read the whole copy" : "read the changes");
      return get(name, options);
    });
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("echo staged")) {
        order.push("unpack the whole copy");
        return { stdout: "staged\n" };
      }
      if (!script.includes("--listed-incremental=/dev/null")) return undefined;
      order.push("apply the changes");
      return { stdout: "ok\n" };
    };
    expect(await instance.restore("dog-a")).toBe("restored");
    expect(order).toEqual(["read the whole copy", "unpack the whole copy", "read the changes", "apply the changes"]);
  });

  const unlisted = (profiles: () => Response) => ({ fetch: async (input: string) => (new URL(input).pathname === "/profiles" ? profiles() : Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 1, memory: null }, desktops: [] })) }) as never;
  const scriptsOf = (container: FakeContainer) => container.execs.map((one) => one.cmd[2] ?? "");

  it("gives a dog no home at all when its saved copy cannot be brought back, so nothing can ever be saved over that copy", async () => {
    const { container, bucket, instance, key, ready } = changesBox(true);
    await ready();
    container.agent = unlisted(() => Response.json({ profiles: [] }));
    container.reply = (cmd) => ((cmd[2] ?? "").includes(".incoming-dog-a") ? { stdout: "unreadable tar exit 2\n" } : undefined);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const from = container.execs.length;
    try {
      expect((await instance.open("dog-a"))?.status).toBe(422);
      expect((await instance.open("dog-a"))?.status).toBe(422);
    } finally {
      said.mockRestore();
    }
    const ran = scriptsOf(container).slice(from);
    expect(ran.filter((script) => script.includes(".incoming-dog-a"))).toHaveLength(2);
    expect(ran.some((script) => script.includes("useradd"))).toBe(false);
    expect(new TextDecoder().decode(bucket.objects.get(key)!.bytes)).toBe("the whole copy");
  });

  it("leaves a home alone when the box cannot list its homes, instead of unpacking the saved copy over it", async () => {
    const { container, instance, ready } = changesBox(true);
    await ready();
    container.agent = unlisted(() => new Response("busy", { status: 500 }));
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const from = container.execs.length;
    try {
      expect(await instance.restore("dog-a")).toBe("refused");
    } finally {
      said.mockRestore();
    }
    expect(scriptsOf(container).slice(from).some((script) => script.includes(".incoming-dog-a"))).toBe(false);
  });

  it("makes no room while going back, where making room would wait on the very save the going back holds", async () => {
    const { container, instance, ready } = changesBox(true);
    await ready();
    container.agent = unlisted(() => Response.json({ profiles: [] }));
    container.reply = (cmd) => ((cmd[2] ?? "").includes("echo staged") || (cmd[2] ?? "").includes(".incoming-dog-a") ? { stdout: "ok\n" } : undefined);
    const inner = instance as unknown as { usage(): Promise<unknown>; makeRoom(): Promise<void> };
    vi.spyOn(inner, "usage").mockResolvedValue({ diskTotalBytes: 100, diskUsedBytes: 90 });
    const made = vi.spyOn(inner, "makeRoom").mockResolvedValue(undefined);
    await instance.restore("dog-a", { room: false });
    expect(made).not.toHaveBeenCalled();
    await instance.restore("dog-a");
    expect(made).toHaveBeenCalledTimes(1);
  });

  it("puts a new dog on the first box however large the saved homes there are, where its shared sign-ins and tools live", async () => {
    const state = fakeState({ alarm: null } as never, new FakeContainer());
    state.storage.kv.put("placement", { dogs: { heavy: 0 }, used: { heavy: Date.now() }, weights: { heavy: 40 * 1024 ** 3 } });
    expect(new PersonalBox(state, { BOX: loneBoxes, BOX_STATE: memoryBucket() } as unknown as Env).place("new-dog", 30)).toBe(0);
  });

  it("keeps the last good copy when the copy that arrives is not the one the box packed", async () => {
    workerStreams();
    const container = new FakeContainer();
    container.reply = (cmd) => {
      if (cmd[0] === "/bin/bash" && cmd[1] === packProgram("dog-a")) return { stdout: "pack" };
      const script = cmd[2] ?? "";
      if (script === beginPackScript("dog-a")) return { stdout: "started\n" };
      return script === packStateScript("dog-a") ? { stdout: `rc 0\nsum ${createHash("sha256").update("packed").digest("hex")}\nsaid \n` } : undefined;
    };
    const bucket = memoryBucket();
    bucket.objects.set(profileKey("person-1", "dog-a"), { bytes: new TextEncoder().encode("last good"), customMetadata: { sha256: "d".repeat(64), savedAt: new Date().toISOString() }, uploaded: new Date() });
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const instance = new PersonalBox(fakeState({ alarm: null } as never, container), { BOX: loneBoxes, BOX_STATE: bucket } as unknown as Env);
      container.agent = new FakeBoxAgent(() => (container.starts.at(-1) as { env?: Record<string, string> } | undefined)?.env?.LATERDOG_BOX_KEY);
      await instance.ensure("person-1");
      expect(await instance.save("dog-a")).toBeUndefined();
      expect(said.mock.calls.some(([line]) => String(line).includes("the copy that arrived differs from the one the box packed"))).toBe(true);
    } finally {
      said.mockRestore();
    }
    expect([...bucket.objects.keys()].filter((key) => key.includes("/profiles"))).toEqual([profileKey("person-1", "dog-a")]);
    expect(new TextDecoder().decode(bucket.objects.get(profileKey("person-1", "dog-a"))!.bytes)).toBe("last good");
    expect(bucket.uploads.map((upload) => upload.state)).toEqual(["aborted"]);
  });

  it("says why a home was not saved when the box could not pack it, and stores nothing", async () => {
    const container = new FakeContainer();
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script === beginPackScript("dog-a")) return { stdout: "started\n" };
      if (cmd[0] === "/bin/bash" && cmd[1] === packProgram("dog-a")) return { stdout: "half" };
      return script === packStateScript("dog-a") ? { stdout: "rc 2\nsum \nsaid tar: dog-a/home/locked: Cannot open: Permission denied\n" } : undefined;
    };
    workerStreams();
    const bucket = memoryBucket();
    const puts: string[] = [];
    const lines: string[] = [];
    const said = vi.spyOn(console, "error").mockImplementation((line: string) => { lines.push(line); });
    try {
      const instance = new PersonalBox(fakeState({ alarm: null } as never, container), { BOX: loneBoxes, BOX_STATE: bucket } as unknown as Env);
      container.agent = new FakeBoxAgent(() => (container.starts.at(-1) as { env?: Record<string, string> } | undefined)?.env?.LATERDOG_BOX_KEY);
      await instance.ensure("person-1");
      expect(await instance.save("dog-a")).toBeUndefined();
      puts.push(...bucket.objects.keys());
    } finally {
      said.mockRestore();
    }
    expect(puts.filter((key) => key.includes("/profiles/"))).toEqual([]);
    expect(lines.some((line) => line.includes("could not save dog-a") && line.includes("this dog's home could not be packed: tar exit 2: tar: dog-a/home/locked: Cannot open: Permission denied"))).toBe(true);
    expect(container.execs.at(-1)?.cmd[2]).not.toBe(packStateScript("dog-a"));
  });

  it("packs one dog at a time, and its regular saves wait while a restart is saving", async () => {
    const { container, instance, agent } = box();
    await instance.ensure("person-1");
    let packing = 0;
    let most = 0;
    const listed = () => agent.calls.filter((call) => call.path === "/profiles").length;
    const exec = container.exec.bind(container);
    container.exec = async (cmd, options) => {
      if (!(cmd[2] ?? "").includes("pack.sh")) return exec(cmd, options);
      packing += 1;
      most = Math.max(most, packing);
      await new Promise((resolve) => setTimeout(resolve, 5));
      packing -= 1;
      return { exitCode: Promise.resolve(0), stdout: new Blob(["missing\n"]).stream() as ReadableStream<Uint8Array>, stderr: null, kill: () => undefined };
    };
    await Promise.all([instance.save("dog-a"), instance.save("dog-b"), instance.save("dog-a")]);
    expect(most).toBe(1);
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    storage.kv.put("box", { ...storage.kv.get<Record<string, unknown>>("box"), image: "laterdog-box:older" });
    const before = listed();
    const restarting = instance.ensure("person-1");
    await new Promise((resolve) => setTimeout(resolve, 2));
    await instance.alarm();
    expect(await restarting).toEqual({ started: false, generation: 1 });
    expect(listed() - before).toBe(1);
    expect(most).toBe(1);
  });
});

describe("the personal box makes room on a full disk", () => {
  const GB = 1024 ** 3;
  const START = Date.parse("2026-12-18T20:00:00Z");
  const leaving = (container: FakeContainer) => container.execs.map((one) => one.cmd[2] ?? "").filter((script) => script.includes(".leaving-")).map((script) => /\.leaving-([a-z-]+)/.exec(script)![1]);
  const full = (usedGb: number, sizesGb: Record<string, number>, kept: Record<string, string> = {}) => (cmd: string[]) => {
    const script = cmd[2] ?? "";
    if (script.includes("df -B1")) return { stdout: `0.5 1/100 1\n4\n/dev/root ${19 * GB} ${usedGb * GB} ${(19 - usedGb) * GB} 50% /\n90\n` };
    const dog = /\.leaving-([a-z-]+)/.exec(script)?.[1];
    if (dog) return { stdout: kept[dog] ? `kept ${kept[dog]}\n` : `gone ${(sizesGb[dog] ?? 0) * 1024 * 1024}\n` };
    return undefined;
  };
  const running = (instance: PersonalBox, saves: Record<string, number>) => {
    const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
    storage.kv.put("box", { person: "person-1", generation: 2, startedAt: 1, key: "a".repeat(64), image: "laterdog-box:test", instance: BOX_INSTANCE });
    storage.kv.put("dog-saves-2", saves);
    storage.kv.put("saved-at", Date.now() + 24 * 60 * 60_000);
    return storage;
  };
  const lines = () => {
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { said.push(line); });
    vi.spyOn(console, "error").mockImplementation((line: string) => { said.push(line); });
    return said;
  };
  const timed = async (run: () => Promise<void>) => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    try {
      await run();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  };

  it("takes the homes of resting dogs off, the oldest copy first, and stops once there is room", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = full(15, { "dog-a": 3, "dog-b": 7 });
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    const said = lines();
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    await instance.alarm();
    expect(leaving(container)).toEqual(["dog-b"]);
    expect(said.filter((line) => line.includes("made room"))).toEqual([
      "laterdog computers: [box] made room: took the home of 1 resting dog off the box (7.0 GB); the box's disk now holds 8.0 of 19.0 GB; each comes back from its saved copy at its next use: dog-b 2026-12-18T19:00:00.000Z",
    ]);
    await instance.alarm();
    expect(leaving(container)).toEqual(["dog-b"]);
    vi.setSystemTime(Date.now() + ROOM_CHECK_EVERY_MS);
    await instance.alarm();
    expect(leaving(container)).toEqual(["dog-b", "dog-b"]);
  }));

  it("remembers when each dog was last used across a restart of the box object, so a deploy does not make every dog look busy", () => timed(async () => {
    vi.setSystemTime(START + 2 * REST_AFTER_MS);
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = full(15, { "dog-a": 3, "dog-b": 7 });
    const storage = running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    storage.kv.put("dog-used", { "dog-a": START, "dog-b": START });
    vi.setSystemTime(START + 2 * REST_AFTER_MS + 1000);
    await instance.alarm();
    expect(leaving(container)).toEqual(["dog-b"]);
  }));

  it("leaves every home where it is while the disk has room", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = full(9, { "dog-a": 3, "dog-b": 7 });
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    await instance.alarm();
    expect(leaving(container)).toEqual([]);
  }));

  it("leaves a dog used in the last half hour, a dog with an open desktop, a dog never saved and a dog with no copy in storage", () => timed(async () => {
    const { container, instance } = box((key) => (key.includes("dog-c") ? null : { size: 1 }));
    container.running = true;
    container.reply = full(17, {});
    (container.agent as unknown as { fetch: (input: string) => Promise<Response> }).fetch = async (input: string) => {
      const path = new URL(input).pathname;
      if (path === "/status") return Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 1, memory: null }, desktops: [{ dog: "dog-b" }] });
      if (path === "/profiles") return Response.json({ profiles: [{ dog: "dog-a" }, { dog: "dog-b" }, { dog: "dog-c" }, { dog: "dog-d" }] });
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    };
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 60_000, "dog-c": START - 60_000 });
    const said = lines();
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    (instance as unknown as { used: Map<string, number> }).used.set("dog-a", Date.now() - 60_000);
    await instance.alarm();
    expect(leaving(container)).toEqual([]);
    expect(said.filter((line) => line.includes("no dog's home can leave"))).toEqual([
      "laterdog computers: [box] the box's disk holds 17.0 of 19.0 GB and no dog's home can leave it (3 in use, 1 unsaved)",
    ]);
    vi.setSystemTime(Date.now() + ROOM_CHECK_EVERY_MS);
    await instance.alarm();
    expect(said.filter((line) => line.includes("no dog's home can leave"))).toHaveLength(1);
  }));

  it("keeps a home whose dog has programs running or files changed since its copy, and says so", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = full(17, {}, { "dog-a": "working", "dog-b": "changed" });
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    const said = lines();
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    await instance.alarm();
    expect(leaving(container)).toEqual(["dog-b", "dog-a"]);
    expect(said.filter((line) => line.includes("no dog's home can leave"))).toEqual([
      "laterdog computers: [box] the box's disk holds 17.0 of 19.0 GB and no dog's home can leave it (1 changed, 1 working)",
    ]);
  }));

  it("leaves a home whose dog came back between the disk check and its turn to leave", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = full(17, { "dog-a": 3, "dog-b": 7 });
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    const inner = instance as unknown as { used: Map<string, number>; rest(dog: string, savedAt: number): Promise<unknown> };
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    const rest = inner.rest.bind(instance);
    inner.rest = async (dog, savedAt) => {
      const outcome = await rest(dog, savedAt);
      inner.used.set("dog-a", Date.now());
      return outcome;
    };
    await instance.alarm();
    expect(leaving(container)).toEqual(["dog-b"]);
    inner.used.set("dog-b", Date.now());
    expect(await rest("dog-b", START - 3_600_000)).toEqual({ kept: "in use" });
    expect(leaving(container)).toEqual(["dog-b"]);
  }));

  it("makes a use that arrives while a home is leaving wait, then brings the home back", () => timed(async () => {
    const { container, instance, agent } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = full(17, { "dog-b": 7 });
    running(instance, { "dog-b": START - 3_600_000 });
    let letGo = () => {};
    let reached = () => {};
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    const leavingNow = new Promise<void>((resolve) => { reached = resolve; });
    const exec = container.exec.bind(container);
    container.exec = async (cmd, options) => {
      if ((cmd[2] ?? "").includes(".leaving-")) {
        reached();
        await held;
      }
      return exec(cmd, options);
    };
    const inner = instance as unknown as { rest(dog: string, savedAt: number): Promise<unknown>; dogHome(dog: string): Promise<boolean> };
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    const gone = inner.rest("dog-b", START - 3_600_000);
    await leavingNow;
    const back = inner.dogHome("dog-b");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.execs.some((one) => /useradd/.test(one.cmd[2] ?? ""))).toBe(false);
    expect(agent.calls.filter((call) => call.path === "/profiles")).toEqual([]);
    letGo();
    expect(await gone).toEqual({ goneBytes: 7 * GB });
    await back;
    const scripts = container.execs.map((one) => one.cmd[2] ?? "");
    expect(scripts.findIndex((script) => /useradd/.test(script))).toBeGreaterThan(scripts.findIndex((script) => script.includes(".leaving-dog-b")));
    expect(agent.calls.filter((call) => call.path === "/profiles").length).toBeGreaterThan(0);
  }));

  it("reclaims caches and deduplicates extents before evicting active dogs, and skips eviction once headroom is back", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    let usedGb = 16;
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("df -B1")) return { stdout: `0.5 1/100 1\n4\n/dev/root ${19 * GB} ${usedGb * GB} ${(19 - usedGb) * GB} 50% /\n90\n` };
      if (cmd[0] === "python3" && (cmd[3] ?? "").includes("FIDEDUPERANGE")) {
        usedGb = 7;
        return {
          stdout: [
            `caches_bytes=${2 * GB}`,
            "tmp_bytes=0",
            `dedup_bytes=${7 * GB}`,
            "dedup_files=48",
            "dedup_status=ok",
            `used_before=${16 * GB}`,
            `used_after=${7 * GB}`,
            `total_bytes=${19 * GB}`,
          ].join("\n") + "\n",
        };
      }
      return undefined;
    };
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    const said = lines();
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    await instance.alarm();
    expect(leaving(container)).toEqual([]);
    expect(said.filter((line) => line.includes("made room"))).toEqual([
      "laterdog computers: [box] made room: cleared 2.0 GB of caches and temp files and deduplicated 7.0 GB across 48 files; the box's disk now holds 7.0 of 19.0 GB",
    ]);
  }));

  it("resumes deduplication after 5 minutes instead of waiting 30 minutes when a pass hits the time budget", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    let usedGb = 16;
    let passes = 0;
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("df -B1")) return { stdout: `0.5 1/100 1\n4\n/dev/root ${19 * GB} ${usedGb * GB} ${(19 - usedGb) * GB} 50% /\n90\n` };
      if (cmd[0] === "python3" && (cmd[3] ?? "").includes("FIDEDUPERANGE")) {
        passes += 1;
        usedGb = passes === 1 ? 13 : 8;
        return {
          stdout: [
            "caches_bytes=0",
            "tmp_bytes=0",
            `dedup_bytes=${(passes === 1 ? 3 : 5) * GB}`,
            `dedup_files=${passes === 1 ? 40 : 120}`,
            `dedup_status=${passes === 1 ? "budget" : "ok"}`,
            `used_before=${(passes === 1 ? 16 : 13) * GB}`,
            `used_after=${usedGb * GB}`,
            `total_bytes=${19 * GB}`,
          ].join("\n") + "\n",
        };
      }
      return undefined;
    };
    running(instance, { "dog-a": START - 60_000 });
    vi.setSystemTime(START + 6 * 60_000);
    await instance.alarm();
    expect(passes).toBe(1);
    vi.setSystemTime(START + 11 * 60_000 + 1_000);
    await instance.alarm();
    expect(passes).toBe(2);
  }));

  it("bypasses the 5m room-check and 30m reclaim cooldowns above 85% disk, running emergency reclaim every 2m until below 85%", () => timed(async () => {
    expect(CRITICAL_RECLAIM_AT).toBe(0.85);
    expect(CRITICAL_RECLAIM_MS).toBe(2 * 60_000);
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    let usedGb = 18;
    const calls: string[][] = [];
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("df -B1")) return { stdout: `0.5 1/100 1\n4\n/dev/root ${19 * GB} ${usedGb * GB} ${(19 - usedGb) * GB} 95% /\n90\n` };
      if (cmd[0] === "python3" && (cmd[3] ?? "").includes("FIDEDUPERANGE")) {
        calls.push(cmd);
        const before = usedGb;
        usedGb = calls.length === 1 ? 17 : 14;
        return {
          stdout: [
            `caches_bytes=${GB}`,
            `tmp_bytes=${GB}`,
            "dedup_bytes=0",
            "dedup_files=0",
            "dedup_status=ok",
            `used_before=${before * GB}`,
            `used_after=${usedGb * GB}`,
            `total_bytes=${19 * GB}`,
          ].join("\n") + "\n",
        };
      }
      return undefined;
    };
    const storage = running(instance, { "dog-a": START - 60_000 });
    storage.kv.put("room-checked-at", START);
    storage.kv.put("reclaimed-at", START - CRITICAL_RECLAIM_MS);

    vi.setSystemTime(START + 30_000);
    await instance.alarm();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(11, 14)).toEqual(["300", "10", "1"]);

    vi.setSystemTime(START + 90_000);
    await instance.alarm();
    expect(calls).toHaveLength(1);

    vi.setSystemTime(START + 30_000 + CRITICAL_RECLAIM_MS);
    await instance.alarm();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.slice(11, 14)).toEqual(["300", "10", "1"]);

    vi.setSystemTime(START + 30_000 + 2 * CRITICAL_RECLAIM_MS);
    await instance.alarm();
    expect(calls).toHaveLength(2);
  }));

  it("keeps a resting dog's home on the box when its working folder files cannot be sent home first", () => timed(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("df -B1")) return { stdout: `0.5 1/100 1\n4\n/dev/root ${19 * GB} ${15 * GB} ${4 * GB} 79% /\n90\n` };
      if (script.includes("flush-all")) return { exitCode: 1 };
      return undefined;
    };
    running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    await instance.alarm();
    const scripts = container.execs.map((one) => one.cmd[2] ?? "");
    expect(scripts.some((script) => script.includes("flush-all"))).toBe(true);
    expect(scripts.filter((script) => script.includes(".leaving-"))).toEqual([]);
  }));

  it("flushes registered WorkFolders before resting a dog and throttles >500 MiB dogs to 30m save rounds while noticing >=1.5 GiB dogs", () => timed(async () => {
    const { container, instance } = box(() => ({ size: 1 }));
    container.running = true;
    container.reply = (cmd) => {
      const script = cmd[2] ?? "";
      if (script.includes("df -B1")) return { stdout: `0.5 1/100 1\n4\n/dev/root ${19 * GB} ${15 * GB} ${4 * GB} 79% /\n90\n` };
      if (script.includes(".leaving-dog-b")) return { stdout: `gone ${7 * 1024 * 1024}\n` };
      if (/-newermt/.test(script)) return { stdout: "dog-a\ndog-b\n" };
      return undefined;
    };
    const storage = running(instance, { "dog-a": START - 60_000, "dog-b": START - 3_600_000 });
    vi.setSystemTime(START + REST_AFTER_MS + 1000);
    await instance.alarm();
    const scripts = container.execs.map((one) => one.cmd[2] ?? "");
    const flushAt = scripts.findIndex((s) => s.includes("flush-all") && s.includes("dog-b"));
    const restAt = scripts.findIndex((s) => s.includes(".leaving-dog-b"));
    expect(flushAt).toBeGreaterThanOrEqual(0);
    expect(restAt).toBeGreaterThan(flushAt);

    const savedDogs: string[] = [];
    (instance as unknown as { save: (dog: string) => Promise<unknown> }).save = async (dog: string) => { savedDogs.push(dog); return { dog }; };
    const now = Date.now();
    storage.kv.put("dog-saves-2", { "dog-a": now - 10 * 60_000, "dog-b": now - 10 * 60_000 });
    storage.kv.put("dog-sizes", { "dog-a": HEAVY_DOG_SAVE_BYTES + 1, "dog-b": 10 * 1024 * 1024 });
    storage.kv.put("saved-at", 0);
    await (instance as unknown as { saveRound(open: string[]): Promise<void> }).saveRound([]);
    expect(savedDogs).toEqual(["dog-b"]);

    vi.setSystemTime(now + HEAVY_DOG_SAVE_EVERY_MS);
    savedDogs.length = 0;
    await (instance as unknown as { saveRound(open: string[]): Promise<void> }).saveRound([]);
    expect(savedDogs).toEqual(["dog-a", "dog-b"]);

    const warns: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: string) => { warns.push(line); });
    const recordDogSize = (instance as unknown as { recordDogSize(dog: string, bytes: number): void }).recordDogSize.bind(instance);
    recordDogSize("dog-huge", HEAVY_DOG_PROMOTE_BYTES);
    recordDogSize("dog-huge", HEAVY_DOG_PROMOTE_BYTES + 1024);
    expect(warns.filter((w) => w.includes("heavy dog dog-huge"))).toHaveLength(1);

    (instance as unknown as { homes: Map<string, Promise<boolean>> }).homes.set("dog-awake", Promise.resolve(true));
    (instance as unknown as { leaving: Map<string, Promise<unknown>> }).leaving.set("dog-resting", Promise.resolve());
    container.execs.length = 0;
    await (instance as unknown as { reclaimSpace(): Promise<unknown> }).reclaimSpace();
    const reclaimCmd = container.execs.find((one) => one.cmd[0] === "python3")?.cmd;
    expect(reclaimCmd?.[17]).toBe("/run/laterdog-box-locks");
    expect((reclaimCmd?.[18] ?? "").split(",").sort()).toEqual(["dog-awake", "dog-resting"]);
  }));
});
