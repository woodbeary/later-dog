import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineEgress, EgressMachine } from "./computer-egress.ts";

const engine = vi.hoisted(() => ({
  prepared: [] as Array<Record<string, string | undefined>>,
  link: null as unknown,
}));

vi.mock("../computers.ts", () => ({ engineComputer: async () => { throw new Error("not opened here"); }, ENGINE_BOOT_BUDGET_MS: 1 }));
vi.mock("./engine-computer.ts", () => ({
  ENGINE_PREPARE_BUDGET_MS: 1,
  ENGINE_STEP_BUDGET_MS: 1,
  engineScripts: () => ({ relay: "/engine/relay.js", proxy: "/engine/proxy.js" }),
  prepareEngineComputer: async (_box: unknown, plan: { launch: { env: Record<string, string | undefined> } }) => { engine.prepared.push({ ...plan.launch.env }); },
  prepareEngineFolderTools: async () => {},
  processStreamLink: () => engine.link,
  relayCommand: () => "node /engine/relay.js",
}));

const { openEngineOnMachine } = await import("./engine-opener.ts");

const launchEnv = () => ({ HOME: "/home/dog", ANTHROPIC_BASE_URL: "https://gateway.example.test/v1" });
const plan = () => ({ threadId: "t1", launch: { env: launchEnv() as Record<string, string | undefined>, cwd: "/data/work", roots: [], outputIds: [] } });
const machine = (home?: string) => ({
  box: { computerId: "cmp_own", exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }), write: async () => {} },
  stream: async () => ({}),
  ...(home ? { home } : {}),
});

interface Asked { threadId: string; botId: string; machine: EgressMachine; env: Record<string, string | undefined> | undefined }
const source = (answer: (asked: Asked) => Promise<EngineEgress | null>, asked: Asked[] = []) => ({
  forEngine: (threadId: string, botId: string, machine: EgressMachine, env?: Record<string, string | undefined>) => {
    const question = { threadId, botId, machine, env: env && { ...env } };
    asked.push(question);
    return answer(question);
  },
});

beforeEach(() => {
  engine.prepared.length = 0;
  engine.link = new EventEmitter();
});

describe("an engine opened on a computer while web traffic may leave through the Mac", () => {
  it("starts with the proxy variables and tells the relay when the engine's link closes", async () => {
    const asked: Asked[] = [];
    const linked: unknown[] = [];
    const proxy = { HTTPS_PROXY: "http://127.0.0.1:18080", NO_PROXY: "localhost,gateway.example.test", NODE_USE_ENV_PROXY: "1" };
    const opening = plan();
    const link = await openEngineOnMachine(machine() as never, "dog-1", opening as never, {
      egress: source(async () => ({ env: proxy, linked: each => { linked.push(each); } }), asked),
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ threadId: "t1", botId: "dog-1", env: launchEnv() });
    expect(asked[0].machine).toMatchObject({ key: "cmp_own", personalBox: false });
    expect(engine.prepared).toEqual([{ ...launchEnv(), ...proxy }]);
    expect(linked).toEqual([link]);
  });

  it("names the personal box as one, after moving the dog's home", async () => {
    const asked: Asked[] = [];
    await openEngineOnMachine(machine("/home/dog/box/dog-1/home") as never, "dog-1", plan() as never, { egress: source(async () => null, asked) });
    expect(asked[0].machine.personalBox).toBe(true);
    expect(asked[0].env?.HOME).toBe("/home/dog/box/dog-1/home");
  });

  it.each<[string, Parameters<typeof source>[0] | undefined]>([
    ["the relay has no proxy for it", async () => null],
    ["the relay fails", async () => { throw new Error("computer asleep"); }],
    ["there is no relay", undefined],
  ])("starts with exactly today's environment when %s", async (_why, answer) => {
    await openEngineOnMachine(machine() as never, "dog-1", plan() as never, answer ? { egress: source(answer) } : {});
    expect(engine.prepared).toEqual([launchEnv()]);
  });
});
