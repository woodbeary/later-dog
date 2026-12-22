import { describe, expect, it, vi } from "vitest";
import { ALARM_WAIT_MS, BOX_INSTANCE, PersonalBox, UPKEEP_STUCK_MS } from "../src/box";
import { KEEP_TRIES_END, SEND_TRIES } from "../src/box-keeping";
import { OWNER_BOX, SLEEP_AFTER_MS, SLEEP_RETRY_MS, maySleep, type SleepFacts } from "../src/box-sleep";
import { FakeContainer, fakeState, loneBoxes } from "./fakes";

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

const START = Date.parse("2026-12-20T12:00:00Z");
const GB = 1024 ** 3;

describe("when a box may sleep", () => {
  const idle: SleepFacts = { person: "trial:trl_a", desktops: 0, streams: 0, keeping: false, askedAt: START - SLEEP_AFTER_MS, triedAt: 0, now: START, load1: 0.05 };

  it("sleeps a customer's box after two hours with no request, desktop, stream or load", () => {
    expect(maySleep(idle)).toBe(true);
  });

  it("never sleeps the owner's box", () => {
    expect(maySleep({ ...idle, person: OWNER_BOX })).toBe(false);
  });

  it("stays awake while anything is going on or was asked for recently", () => {
    expect(maySleep({ ...idle, desktops: 1 })).toBe(false);
    expect(maySleep({ ...idle, streams: 1 })).toBe(false);
    expect(maySleep({ ...idle, keeping: true })).toBe(false);
    expect(maySleep({ ...idle, askedAt: START - SLEEP_AFTER_MS + 1 })).toBe(false);
    expect(maySleep({ ...idle, load1: 0.6 })).toBe(false);
    const { load1: _unread, ...unknownLoad } = idle;
    expect(maySleep(unknownLoad)).toBe(false);
  });

  it("waits before trying again after a try that stayed awake", () => {
    expect(maySleep({ ...idle, triedAt: START - SLEEP_RETRY_MS + 1 })).toBe(false);
    expect(maySleep({ ...idle, triedAt: START - SLEEP_RETRY_MS })).toBe(true);
  });
});

class Agent {
  constructor(private readonly desktops: string[] = []) {}
  readonly fetch = async (input: string): Promise<Response> => {
    const path = new URL(input).pathname;
    if (path === "/status") return Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 1, memory: null }, desktops: this.desktops.map((dog) => ({ dog })) });
    if (path === "/profiles") return Response.json({ profiles: [{ dog: "dog-a" }, { dog: "dog-b" }] });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
}

function quietBox(options: { person: string; load?: number; working?: string[]; unsent?: string[]; unsentSays?: string; unpacked?: boolean; desktops?: string[]; charged?: Array<{ person: string; spend: unknown }> }) {
  const container = new FakeContainer();
  container.running = true;
  container.agent = new Agent(options.desktops);
  const uids: Record<string, number> = {};
  container.reply = (cmd) => {
    const script = cmd[2] ?? "";
    if (script.includes("df -B1")) return { stdout: `${options.load ?? 0.02} 0.1 0.1 1/100 1\n4\n/dev/root ${19 * GB} ${4 * GB} ${15 * GB} 20% /\n90\n` };
    const uid = /ps -o comm= -U (\d+)/.exec(script)?.[1];
    if (uid) return { stdout: Object.entries(uids).some(([dog, id]) => String(id) === uid && options.working?.includes(dog)) ? "node x2, sleep x1\n" : "" };
    if (/-newermt/.test(script)) return { stdout: "" };
    if (script.includes("LATERDOG_KEEP") && options.unpacked) return { exitCode: 1, stderr: "the disk has no room" };
    if (script.includes("flush-all") && options.unsent?.some((dog) => script.includes(`'${dog}'`))) return { exitCode: 1, stderr: options.unsentSays ?? "the home did not answer" };
    return undefined;
  };
  const registry = { recordPersonSpend: async (input: { person: string; spend: unknown }) => { options.charged?.push(input); return true; } };
  const env = { BOX: loneBoxes, BOX_STATE: { get: async () => null, head: async () => null, put: async () => undefined }, TRIALS: { idFromName: (name: string) => name, get: () => registry } } as unknown as Env;
  const instance = new PersonalBox(fakeState({ alarm: null } as never, container), env);
  const storage = (instance as unknown as { ctx: DurableObjectState }).ctx.storage;
  storage.kv.put("box", { person: options.person, generation: 3, startedAt: 1, key: "a".repeat(64), image: "laterdog-box:test", instance: BOX_INSTANCE });
  storage.kv.put("dog-users", { next: 30003, dogs: { "dog-a": 30001, "dog-b": 30002 } });
  Object.assign(uids, { "dog-a": 30001, "dog-b": 30002 });
  storage.kv.put("asked-at", START - SLEEP_AFTER_MS - 60_000);
  storage.kv.put("saved-at", START + 24 * 60 * 60_000);
  storage.kv.put("room-checked-at", START + 24 * 60 * 60_000);
  storage.kv.put("reaped-at", START + 24 * 60 * 60_000);
  return { container, instance, storage };
}

const timed = async (run: (said: string[]) => Promise<void>) => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
  const said: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { said.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { said.push(line); });
  try {
    await run(said);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
};

describe("a save that outlasts one alarm", () => {
  it("lets the alarm end while the pass goes on, keeps waking and billing the computer, and starts no second pass", async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const charged: Array<{ person: string; spend: unknown }> = [];
      const { instance, storage } = quietBox({ person: "trial:trl_a", charged });
      storage.kv.put("saved-at", 0);
      storage.kv.put("asked-at", START);
      let finish = (): void => undefined;
      const round = vi.spyOn(instance as unknown as { saveRound: () => Promise<void> }, "saveRound").mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
      const first = instance.alarm();
      await vi.waitFor(() => expect(round).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(ALARM_WAIT_MS);
      await first;
      expect(await storage.getAlarm()).toBeGreaterThanOrEqual(START + ALARM_WAIT_MS + 30_000);
      expect(await storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 30_000);

      storage.kv.put("saved-at", 0);
      await vi.advanceTimersByTimeAsync(30_000);
      const before = charged.length;
      await instance.alarm();
      expect(charged.length).toBeGreaterThan(before);
      expect(round).toHaveBeenCalledTimes(1);
      expect(await storage.getAlarm()).toBe(Date.now() + 30_000);

      finish();
      await vi.advanceTimersByTimeAsync(0);
      storage.kv.put("saved-at", 0);
      const next = instance.alarm();
      await vi.waitFor(() => expect(round).toHaveBeenCalledTimes(2));
      finish();
      await next;
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("restarts the object when a pass has not ended for hours", async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { instance, storage } = quietBox({ person: "trial:trl_a" });
      storage.kv.put("saved-at", 0);
      storage.kv.put("asked-at", START);
      const abort = vi.fn();
      Object.assign((instance as unknown as { ctx: object }).ctx, { abort });
      const round = vi.spyOn(instance as unknown as { saveRound: () => Promise<void> }, "saveRound").mockImplementation(() => new Promise<void>(() => undefined));
      const first = instance.alarm();
      await vi.waitFor(() => expect(round).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(ALARM_WAIT_MS);
      await first;

      vi.setSystemTime(START + UPKEEP_STUCK_MS);
      await instance.alarm();
      expect(abort).not.toHaveBeenCalled();
      vi.setSystemTime(START + UPKEEP_STUCK_MS + 60_000);
      await instance.alarm();
      expect(abort).toHaveBeenCalledWith("laterdog computers: [box] upkeep stuck");
      expect(errors.mock.calls.flat().join(" ")).toContain("the upkeep pass has run for 181 min");
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("stays quiet when a waking alarm finds the computer was put to sleep", () => timed(async (said) => {
    const { container, instance, storage } = quietBox({ person: "trial:trl_a" });
    await instance.alarm();
    expect(container.running).toBe(false);
    await storage.setAlarm(0);
    await instance.alarm();
    expect(said.some((line) => line.includes("is not running"))).toBe(false);
    expect(await storage.getAlarm()).toBe(0);
  }));
});

describe("a customer's idle box goes to sleep", () => {
  it("saves its dogs, stops, and says so; the next request starts it on a new generation", () => timed(async (said) => {
    const { container, instance } = quietBox({ person: "trial:trl_a" });
    await instance.alarm();
    expect(container.running).toBe(false);
    expect(said.filter((line) => line.includes("went to sleep"))).toEqual([
      "laterdog computers: [box] generation 3 went to sleep after 121 min with no request, desktop or running work; saved the 0 of 2 dogs with changes (2 had none), and the next request starts it again",
    ]);
    expect(await instance.ensure("trial:trl_a")).toEqual({ started: true, generation: 4 });
    expect(container.running).toBe(true);
    expect(said.some((line) => line.includes("found") && line.includes("stopped"))).toBe(false);
  }));

  it("keeps the cause of a failed folder save in its log when later folders report progress", () => timed(async () => {
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: string) => { warned.push(line); });
    const unsentSays = `access renewal returned 401\n${"folder-progress\n".repeat(60)}Working folder checkout did not complete\n`;
    const { instance } = quietBox({ person: "trial:trl_a", unsent: ["dog-a"], unsentSays });
    await instance.alarm();
    const line = warned.find((said) => said.includes("working folder flush for dog-a"));
    expect(line).toContain("access renewal returned 401");
    expect(line).not.toContain("folder-progress");
  }));

  it("a request that comes while the box is stopping waits for the stop and starts it again", () => timed(async () => {
    const { container, instance } = quietBox({ person: "trial:trl_a" });
    const destroy = container.destroy.bind(container);
    let asked: Promise<{ started: boolean; generation: number }> | undefined;
    container.destroy = async () => {
      asked = instance.ensure("trial:trl_a");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await destroy();
    };
    await instance.alarm();
    expect(await asked).toEqual({ started: true, generation: 4 });
    expect(container.running).toBe(true);
  }));

  it("charges the time since its last check to its person, at most ten minutes for one check", () => timed(async () => {
    const charged: Array<{ person: string; spend: unknown }> = [];
    const { instance, storage } = quietBox({ person: "trial:trl_a", working: ["dog-a"], charged });
    storage.kv.put("billed-at", START - 30_000);
    await instance.alarm();
    storage.kv.put("billed-at", START - 60 * 60_000);
    await instance.alarm();
    expect(charged).toEqual([
      { person: "trial:trl_a", spend: { service: "box", provider: "cloudflare", units: 30, micros: 954 } },
      { person: "trial:trl_a", spend: { service: "box", provider: "cloudflare", units: 600, micros: 19_080 } },
    ]);
  }));

  it("keeps the owner's box running", () => timed(async () => {
    const { container, instance } = quietBox({ person: OWNER_BOX });
    await instance.alarm();
    expect(container.running).toBe(true);
  }));

  it("stays awake while a dog has programs running, says which, and looks again later", () => timed(async (said) => {
    const { container, instance } = quietBox({ person: "trial:trl_a", working: ["dog-b"] });
    await instance.alarm();
    expect(container.running).toBe(true);
    expect(said.filter((line) => line.includes("stays awake"))).toEqual([
      "laterdog computers: [box] generation 3 stays awake: 1 dog has programs running (dog-b: node x2, sleep x1); it looks again after 30 min",
    ]);
    await instance.alarm();
    expect(said.filter((line) => line.includes("stays awake"))).toHaveLength(1);
  }));

  it("sleeps after six hours with no request even while a dog's programs still run, and says which ran", () => timed(async (said) => {
    const { container, instance, storage } = quietBox({ person: "trial:trl_a", working: ["dog-b"] });
    storage.kv.put("asked-at", START - 6 * 60 * 60_000);
    await instance.alarm();
    expect(container.running).toBe(false);
    expect(said.filter((line) => line.includes("sleeps with programs"))).toEqual([
      "laterdog computers: [box] generation 3 sleeps with programs still running after 6 h with no request (dog-b: node x2, sleep x1); their files are saved first",
    ]);
  }));

  it("stays awake while a dog's working folder files cannot be sent home, and says which", () => timed(async (said) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { container, instance } = quietBox({ person: "trial:trl_a", unsent: ["dog-b"] });
    await instance.alarm();
    expect(container.running).toBe(true);
    expect(said.filter((line) => line.includes("stays awake"))).toEqual([
      "laterdog computers: [box] generation 3 stays awake: working folder files of 1 of its dogs could not be sent home (dog-b); it tries again after 30 min",
    ]);
  }));

  it("sleeps at the fourth try though a dog's working folder files cannot be sent home, having packed them into its home", () => timed(async (said) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { container, instance } = quietBox({ person: "trial:trl_a", unsent: ["dog-b"] });
    const saves = vi.spyOn(instance, "save").mockResolvedValue({ bytes: 1 } as never);
    for (let tried = 1; tried < SEND_TRIES; tried++) {
      await instance.alarm();
      expect(container.running).toBe(true);
      vi.setSystemTime(Date.now() + SLEEP_RETRY_MS + 1000);
    }
    expect(saves).not.toHaveBeenCalled();
    await instance.alarm();
    expect(container.running).toBe(false);
    expect(saves).toHaveBeenCalledWith("dog-b", "before sleeping");
    expect(said.filter((line) => line.includes("goes ahead"))).toEqual([
      "laterdog computers: [box] generation 3 goes ahead though the working folder files of 1 of its dogs could not be sent home in 4 tries (dog-b); what could be packed is in each dog's home under unsent-work/",
    ]);
  }));

  it("stays awake while unsent files cannot be packed either, and only gives them up after eight tries", () => timed(async (said) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { container, instance } = quietBox({ person: "trial:trl_a", unsent: ["dog-b"], unpacked: true });
    for (let tried = 1; tried < KEEP_TRIES_END; tried++) {
      await instance.alarm();
      expect(container.running).toBe(true);
      vi.setSystemTime(Date.now() + SLEEP_RETRY_MS + 1000);
    }
    expect(said.filter((line) => line.includes("could not be packed into its home")).at(-1)).toBe(
      "laterdog computers: [box] generation 3 stays awake: working folder files of 1 of its dogs could not be sent home (dog-b), and those of dog-b could not be packed into its home either; it tries again after 30 min",
    );
    await instance.alarm();
    expect(container.running).toBe(false);
    expect(said.filter((line) => line.includes("goes ahead"))).toEqual([
      "laterdog computers: [box] generation 3 goes ahead though the working folder files of 1 of its dogs could not be sent home in 4 tries (dog-b); what could be packed is in each dog's home under unsent-work/, but not all of it could be packed for dog-b: the rest does not come back",
    ]);
  }));

  it("stays awake while a desktop is open or the machine is busy", () => timed(async () => {
    const open = quietBox({ person: "trial:trl_a", desktops: ["dog-a"] });
    await open.instance.alarm();
    expect(open.container.running).toBe(true);
    const busy = quietBox({ person: "trial:trl_a", load: 1.4 });
    await busy.instance.alarm();
    expect(busy.container.running).toBe(true);
  }));

  it("stays awake when it was asked for within two hours", () => timed(async () => {
    const { container, instance, storage } = quietBox({ person: "trial:trl_a" });
    storage.kv.put("asked-at", START - 60_000);
    await instance.alarm();
    expect(container.running).toBe(true);
  }));
});

describe("a command on a shared computer", () => {
  it("is not reported as never sent when the computer was sent it and did not answer", () => timed(async () => {
    const { container, instance } = quietBox({ person: "trial:trl_a", desktops: ["dog-a"] });
    const agent = container.agent!;
    container.agent = { fetch: async (input, init) => {
      if (new URL(input).pathname.endsWith("/run")) throw new Error("the connection dropped");
      return agent.fetch(input, init);
    } };
    const ran = await instance.run("dog-a", { command: "true" });
    expect(ran?.status).toBe(504);
    expect(JSON.parse(ran!.text)).toEqual({ error: { code: "run_unconfirmed", message: "The computer was sent the command and did not answer" } });
  }));
});
