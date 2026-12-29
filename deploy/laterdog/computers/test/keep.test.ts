import { afterEach, describe, expect, it, vi } from "vitest";
import { MINUTE } from "../src/idle";
import { KEEP_EVERY_MS, KEEP_GAP_MS, KEEP_QUIET_MS, STOP_NOTE_SCRIPT, keepAt } from "../src/keep";
import { OWNER_KEY, type World, apiRequest, body, world } from "./fakes";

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function started(w: World): Promise<string> {
  const response = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: {} }));
  const id = (await body(response)).computer.id;
  await w.advance(MINUTE);
  return id;
}

const command = (w: World, id: string) => w.fetch(apiRequest("POST", `/v1/computers/${id}/exec`, OWNER_KEY, { body: { command: "make list" } }));
const read = async (w: World, id: string) => (await body(await w.fetch(apiRequest("GET", `/v1/computers/${id}`, OWNER_KEY)))).computer;
const wake = (w: World, id: string) => w.fetch(apiRequest("POST", `/v1/computers/${id}/wake`, OWNER_KEY, { body: {} }));
const notes = (w: World, id: string) => w.containers.get(id)!.execs.filter(({ cmd }) => cmd.includes(STOP_NOTE_SCRIPT)).map(({ cmd }) => cmd.at(-1)!);

describe("when a computer's disk is next saved while it is awake", () => {
  const since = 1_000_000;

  it("is not at all until something has happened", () => {
    expect(keepAt({ since, lastActiveAt: since, inFlight: 0 })).toBeUndefined();
  });

  it("is soon after it goes quiet, but not straight after the last save", () => {
    expect(keepAt({ since, lastActiveAt: since + 5 * MINUTE, inFlight: 0 })).toBe(since + 5 * MINUTE + KEEP_QUIET_MS);
    expect(keepAt({ since, lastActiveAt: since + 1, inFlight: 0 })).toBe(since + KEEP_GAP_MS);
  });

  it("is at least every so often while it stays busy", () => {
    expect(keepAt({ since, lastActiveAt: since, inFlight: 1 })).toBe(since + KEEP_EVERY_MS);
    expect(keepAt({ since, lastActiveAt: since, inFlight: 0, job: true })).toBe(since + KEEP_EVERY_MS);
    expect(keepAt({ since, lastActiveAt: since + 9 * MINUTE, inFlight: 0 })).toBe(since + KEEP_EVERY_MS);
  });
});

describe("a computer that stops on its own", () => {
  it("comes back from the save made while it was awake, and leaves a note saying so", async () => {
    const w = await world();
    const id = await started(w);
    const container = w.containers.get(id)!;
    expect((await command(w, id)).status).toBe(200);
    await w.advance(6 * MINUTE);
    expect(container.snapshots).toBe(1);
    expect((await read(w, id)).state).toBe("running");

    container.running = false;
    expect((await wake(w, id)).status).toBe(200);
    await w.advance(MINUTE);

    expect(container.starts.at(-1)).toMatchObject({ containerSnapshot: { id: "snapshot-1" } });
    expect(notes(w, id)).toHaveLength(1);
    expect(notes(w, id)[0]).toContain("It is back from its save of");
  });

  it("says it started from an empty disk when nothing had been saved", async () => {
    const w = await world();
    const id = await started(w);
    const container = w.containers.get(id)!;
    container.running = false;
    expect((await read(w, id)).state).toBe("error");
    expect((await wake(w, id)).status).toBe(200);
    await w.advance(MINUTE);
    expect(container.starts.at(-1)).not.toHaveProperty("containerSnapshot");
    expect(notes(w, id)).toHaveLength(1);
    expect(notes(w, id)[0]).toContain("empty disk");
  });

  it("does not save a computer nothing was done on", async () => {
    const w = await world();
    const id = await started(w);
    await w.advance(6 * MINUTE);
    expect(w.containers.get(id)!.snapshots).toBe(0);
  });

  it("leaves it running when a save fails, and does not try again until something else happens", async () => {
    const w = await world();
    const id = await started(w);
    const container = w.containers.get(id)!;
    const tried = vi.spyOn(container, "snapshotContainer").mockRejectedValue(new Error("The snapshot service is busy."));
    await command(w, id);
    await w.advance(8 * MINUTE);
    expect(tried).toHaveBeenCalledTimes(1);
    expect((await read(w, id)).state).toBe("running");
  });
});
