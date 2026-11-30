import { describe, expect, it, vi } from "vitest";
import { BOX_INSTANCE, BOX_KEY_HEADER, BOX_UID_HEADER, PersonalBox } from "../src/box";
import { ENTER_DOG } from "../src/box-machine";
import { FakeContainer, fakeState } from "./fakes";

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

function box() {
  const container = new FakeContainer();
  const env = { BOX_STATE: { get: async () => null } } as unknown as Env;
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

