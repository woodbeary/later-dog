import { beforeAll, describe, expect, it } from "vitest";
import {
  GO_BACK_STEPS, KEEP_BEFORE, beforeKey, beforePrefix, bringHomeBack, copyFacts, copyKey, copyObject, copyRef, findCopy, findHome, goBackBy, keepBefore, leaveScript, pointLatestAtCopy,
  quietDog, refuseWorking, saveCurrent, savedCopies, takeHomeOff, tidyBefore, wentBackLine, workingScript,
  type BroughtBack, type CopyRef, type GoBackPorts, type GoBackStep, type WentBack,
} from "../src/box-go-back";
import { dailyKey, keepDailyCopy, type Rested } from "../src/box-keeping";
import { profileKey } from "../src/box-routes";

type Stored = { bytes: Uint8Array; customMetadata: Record<string, string>; uploaded: Date };

function memoryBucket(objects = new Map<string, Stored>()) {
  const view = (key: string, stored: Stored) => ({ key, size: stored.bytes.length, customMetadata: stored.customMetadata, uploaded: stored.uploaded });
  const bucket = {
    objects,
    async head(key: string) { const stored = objects.get(key); return stored ? view(key, stored) : null; },
    async get(key: string) { const stored = objects.get(key); return stored ? { ...view(key, stored), body: new Blob([stored.bytes]).stream() } : null; },
    async put(key: string, body: ReadableStream<Uint8Array>, options: { customMetadata?: Record<string, string> }) {
      objects.set(key, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), customMetadata: options.customMetadata ?? {}, uploaded: new Date() });
    },
    async list({ prefix }: { prefix: string }) { return { objects: [...objects.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, stored]) => view(key, stored)) }; },
    async delete(key: string) { objects.delete(key); },
  };
  return bucket as typeof bucket & R2Bucket;
}

beforeAll(() => {
  const scope = globalThis as unknown as { FixedLengthStream?: unknown };
  scope.FixedLengthStream ??= class extends TransformStream<Uint8Array, Uint8Array> { constructor(_length: number) { super(); } };
});

const PERSON = "registry";
const DOG = "dog-a";
const SUM = "a".repeat(64);
const TODAY = new Date("2026-12-19T12:00:00.000Z");
const LATEST = profileKey(PERSON, DOG);
const text = (stored: Stored | undefined) => (stored ? new TextDecoder().decode(stored.bytes) : undefined);

type Programs = "none" | "running" | "held";
type Chosen = "day" | "before" | "missing" | "unsound";

interface Start { home: boolean; programs: "none" | "running"; latest: boolean; rotation: boolean; befores: number; chosen: Chosen; stop: boolean }
interface Plan { fail: number[]; dieAt?: number; forgetPin?: true }

class World {
  readonly bucket = memoryBucket();
  home: { content: string; changedAt: number } | undefined;
  programs: Programs = "none";
  dead = false;
  calls = 0;
  clock = 0;
  readonly removed: string[] = [];
  readonly saves: string[] = [];
  removeFailed = false;
  readonly copy: CopyRef;

  constructor(readonly start: Start, readonly plan: Plan) {
    const put = (key: string, content: string, savedAt: string, sound = true) =>
      this.bucket.objects.set(key, { bytes: new TextEncoder().encode(content), customMetadata: { savedAt, ...(sound ? { sha256: SUM } : {}) }, uploaded: new Date(savedAt) });
    const days = start.rotation ? [11, 12, 13, 14, 15, 16, 17] : [16, 17];
    for (const day of days) put(dailyKey(PERSON, DOG, `2026-12-${day}`), `day:2026-12-${day}`, `2026-12-${day}T20:00:00.000Z`, !(start.chosen === "unsound" && day === days[0]));
    for (let hour = 1; hour <= start.befores; hour += 1) put(beforeKey(PERSON, DOG, `2026-12-10T0${hour}:00:00.000Z`), `before:${hour}`, `2026-12-10T0${hour}:00:00.000Z`);
    if (start.latest) put(LATEST, "latest0", start.rotation ? "2026-12-18T20:00:00.000Z" : "2026-12-19T08:00:00.000Z");
    if (start.home) {
      this.home = { content: "home0", changedAt: 0 };
      this.programs = start.programs;
    }
    this.copy = start.chosen === "before" ? { kind: "before", name: "2026-12-10T01:00:00.000Z" } : { kind: "day", name: start.chosen === "missing" ? "2026-12-01" : `2026-12-${days[0]}` };
  }

  private tick(): boolean {
    const call = this.calls;
    this.calls += 1;
    this.clock += 1;
    if (this.plan.dieAt === call) {
      this.dead = true;
      this.home = undefined;
      this.programs = "none";
    }
    if (this.home && this.programs === "running") this.home = { content: `${this.home.content}+w`, changedAt: this.clock };
    return this.plan.fail.includes(call);
  }

  private storage<T>(work: () => Promise<T>): Promise<T> {
    if (this.tick()) return Promise.reject(new Error("storage did not answer"));
    return work();
  }

  readonly ports: GoBackPorts = {
    facts: (key) => this.storage(() => copyFacts(this.bucket, key)),
    copy: (from, to, savedAt) => this.storage(() => copyObject(this.bucket, from, to, savedAt)),
    keys: (prefix) => this.storage(async () => (await this.bucket.list({ prefix })).objects.map((object) => object.key)),
    remove: (key) => this.storage(() => this.bucket.delete(key)).catch((error: unknown) => {
      this.removeFailed = true;
      throw error;
    }),
    onBox: async () => (this.tick() || this.dead ? undefined : this.home !== undefined),
    working: async () => this.tick() || this.dead || this.programs !== "none",
    quiet: async () => {
      if (this.tick() || this.dead) return;
      if (this.programs === "running") this.programs = "held";
    },
    letGo: async () => {
      this.tick();
      if (this.programs === "held") this.programs = "running";
    },
    saveNow: async (_dog, keep) => {
      if (this.tick() || this.dead || !this.home) return undefined;
      await keepDailyCopy(this.bucket, PERSON, DOG, TODAY, this.plan.forgetPin ? undefined : keep);
      this.bucket.objects.set(LATEST, { bytes: new TextEncoder().encode(this.home.content), customMetadata: { sha256: SUM, savedAt: TODAY.toISOString() }, uploaded: TODAY });
      this.saves.push(this.home.content);
      return this.clock;
    },
    takeOff: async (_dog, savedAt, stop): Promise<Rested> => {
      if (this.tick() || this.dead) return { kept: "unknown" };
      if (!this.home) return { kept: "missing" };
      if (this.programs !== "none" && !stop) return { kept: "working" };
      if (this.home.changedAt > savedAt) return { kept: "changed" };
      this.programs = "none";
      this.removed.push(this.home.content);
      this.home = undefined;
      return { goneBytes: 1024 };
    },
    bringBack: async (): Promise<BroughtBack> => {
      if (this.tick() || this.dead) return "refused";
      if (this.home) return "present";
      const latest = this.bucket.objects.get(LATEST);
      if (!latest) return "none";
      if (latest.customMetadata.sha256 !== SUM) return "refused";
      this.home = { content: text(latest)!, changedAt: this.clock };
      return "restored";
    },
    moment: () => new Date(TODAY.getTime() + this.clock).toISOString(),
  };
}

type Outcome = { went: WentBack } | { threw: string };

function broken(world: World, outcome: Outcome): string[] {
  const { start, plan } = world;
  const found: string[] = [];
  const say = (rule: string) => found.push(rule);
  const stored = (key: string) => text(world.bucket.objects.get(key));
  const latest = stored(LATEST);
  const home = world.home?.content;
  const chosenKey = copyKey(PERSON, DOG, world.copy);
  const chosen = start.chosen === "before" ? "before:1" : start.chosen === "missing" ? undefined : `day:${world.copy.name}`;
  const befores = [...world.bucket.objects.keys()].filter((key) => key.startsWith(beforePrefix(PERSON, DOG))).map(stored);
  const taken = world.removed[0];
  const newestSave = world.saves.at(-1) ?? (start.latest ? "latest0" : undefined);
  const faulty = plan.fail.length > 0 || plan.dieAt !== undefined;

  if (world.removed.length > 1) say("a home leaves the box at most once");
  if (newestSave !== undefined && latest !== newestSave && !befores.includes(newestSave)) say("storage always holds the newest save of the dog");
  if (taken !== undefined && home !== taken && latest !== taken && !befores.includes(taken)) say("what was taken off the box is kept");
  if ("threw" in outcome) {
    if (!plan.fail.includes(0)) say("only the first look at the copy may fail outright");
    return found;
  }
  const went = outcome.went;
  if (world.dead) return found;
  const prior = start.home ? taken : start.latest ? "latest0" : undefined;
  const keptBefore = () => went.went !== false && went.before !== undefined ? stored(beforeKey(PERSON, DOG, went.before)) : undefined;
  if (went.went === true) {
    if (home !== chosen || latest !== chosen) say("went back means the box and the latest save hold the chosen copy");
    if (start.home && taken === undefined) say("a home on the box leaves it before another takes its place");
    if (prior !== undefined && keptBefore() !== prior) say("the state just before is kept and named");
    if (world.programs !== "none") say("no program of the old home runs on the new one");
    if (!faulty && befores.length > KEEP_BEFORE) say("at most a few states from before are kept");
  } else if (went.went === "at next use") {
    if (home !== undefined || latest !== chosen) say("at next use means the latest save holds the chosen copy and the box holds no home");
    if (prior !== undefined && keptBefore() !== prior) say("the state just before is kept and named");
    if (!faulty) say("at next use is an answer to failures only");
  } else {
    if (chosen !== undefined && latest === chosen) say("a refusal leaves the latest save as it was");
    if (chosen !== undefined && stored(chosenKey) !== chosen) say("a refusal leaves the chosen copy in storage");
    if (start.home) {
      const back = home !== undefined && home.startsWith("home0") && (taken === undefined || home === taken);
      const waiting = home === undefined && taken !== undefined && latest === taken;
      if (!back && !waiting) say("a refusal leaves the home as it was");
    } else if (home !== undefined || latest !== (start.latest ? "latest0" : undefined)) say("a refusal leaves a resting dog as it was");
    if (world.programs === "held") say("a refusal lets the dog's programs go on");
    if (befores.length !== start.befores && !world.removeFailed) say("a refusal leaves no copy of its own behind");
    if (taken !== undefined && start.stop && start.programs === "running" && went.stopped !== true) say("a refusal says when the dog's programs were stopped");
  }
  if (!faulty) {
    const expected = start.chosen === "missing" ? "no such copy" : start.chosen === "unsound" ? "copy not sound" : start.home && start.programs === "running" && !start.stop ? "working" : true;
    const got = went.went === false ? went.why : went.went;
    if (got !== expected) say(`with nothing failing the answer is ${String(expected)}`);
    if (expected === "working" && world.saves.length > 0) say("a working dog is refused before anything is saved");
  }
  return found;
}

function starts(): Start[] {
  const all: Start[] = [];
  for (const home of [true, false]) for (const programs of home ? (["none", "running"] as const) : (["none"] as const)) for (const latest of [true, false])
    for (const rotation of [true, false]) for (const befores of [0, KEEP_BEFORE + 1]) for (const chosen of ["day", "before", "missing", "unsound"] as const) for (const stop of [true, false]) {
      if (chosen === "before" && befores === 0) continue;
      all.push({ home, programs, latest, rotation, befores, chosen, stop });
    }
  return all;
}

const LONGEST = 16;

function plans(start: Start): Plan[] {
  const single = Array.from({ length: LONGEST }, (_, at): Plan => ({ fail: [at] }));
  const deaths = Array.from({ length: LONGEST }, (_, at): Plan => ({ fail: [], dieAt: at }));
  const busiest = start.home && start.programs === "running" && start.stop && start.latest && (start.chosen === "day" || start.chosen === "before");
  const pairs: Plan[] = [];
  if (busiest) for (let first = 0; first < LONGEST; first += 1) for (let second = first + 1; second < LONGEST; second += 1) pairs.push({ fail: [first, second] });
  return [{ fail: [] }, ...single, ...deaths, ...pairs];
}

interface Walked { runs: number; longest: number; broken: Array<{ start: Start; plan: Plan; rules: string[] }> }

async function walk(steps: readonly GoBackStep[], bend: Partial<Plan> = {}): Promise<Walked> {
  const walked: Walked = { runs: 0, longest: 0, broken: [] };
  const run = goBackBy(steps);
  for (const start of starts()) for (const base of plans(start)) {
    const plan = { ...base, ...bend };
    const world = new World(start, plan);
    const outcome: Outcome = await run(world.ports, { person: PERSON, dog: DOG, latest: LATEST, copy: world.copy, stop: start.stop }).then((went) => ({ went }), (error: unknown) => ({ threw: String(error) }));
    walked.runs += 1;
    walked.longest = Math.max(walked.longest, world.calls);
    const rules = broken(world, outcome);
    if (rules.length) walked.broken.push({ start, plan, rules });
  }
  return walked;
}

const without = (step: GoBackStep): GoBackStep[] => GO_BACK_STEPS.filter((one) => one !== step);
const rulesOf = (walked: Walked): string[] => [...new Set(walked.broken.flatMap((one) => one.rules))].sort();

describe("taking a dog's home back to a saved copy", () => {
  it("holds every rule from every start, with each step failing, each pair of steps failing on a busy dog, and the box stopping at each step", async () => {
    const walked = await walk(GO_BACK_STEPS);
    expect(walked.broken.slice(0, 3)).toEqual([]);
    expect(walked.runs).toBeGreaterThan(5_000);
    expect(walked.longest).toBeLessThan(LONGEST);
  });

  it("is caught going on after a save that failed", async () => {
    const goesOn: GoBackStep = async (going, ports) => {
      if (going.onBox) going.savedAt = (await ports.saveNow(going.dog, going.from)) ?? Number.MAX_SAFE_INTEGER;
      return undefined;
    };
    const walked = await walk(GO_BACK_STEPS.map((step) => (step === saveCurrent ? goesOn : step)));
    expect(rulesOf(walked)).toContain("what was taken off the box is kept");
  });

  it("is caught when the day's rotation may drop the copy it goes back to", async () => {
    const walked = await walk(GO_BACK_STEPS, { forgetPin: true });
    expect(rulesOf(walked)).toContain("a refusal leaves the chosen copy in storage");
    expect(walked.broken.every((one) => one.start.rotation && one.start.home && one.start.latest && one.start.chosen === "day")).toBe(true);
  });

  it("is caught leaving the old copy as the latest save when the box will not take it", async () => {
    const leaves: GoBackStep = async (going, ports) => {
      const brought = await ports.bringBack(going.dog);
      if (brought !== "restored") return { went: false, why: "could not bring the copy back" };
      going.done = { went: true, copy: going.copy, savedAt: going.facts?.savedAt ?? "", ...(going.before ? { before: going.before } : {}) };
      return undefined;
    };
    const walked = await walk(GO_BACK_STEPS.map((step) => (step === bringHomeBack ? leaves : step)));
    expect(rulesOf(walked)).toContain("a refusal leaves the latest save as it was");
  });

  it.each([
    ["skipping the save", without(saveCurrent), "with nothing failing the answer is true"],
    ["saving a working dog before refusing it", without(refuseWorking), "a working dog is refused before anything is saved"],
    ["keeping nothing of the state before", without(keepBefore), "the state just before is kept and named"],
    ["leaving the home on the box", without(takeHomeOff), "with nothing failing the answer is true"],
    ["not holding the dog's programs", without(quietDog), "with nothing failing the answer is true"],
    ["setting the copy before keeping the state before", [findCopy, findHome, refuseWorking, quietDog, saveCurrent, pointLatestAtCopy, keepBefore, takeHomeOff, bringHomeBack, tidyBefore], "storage always holds the newest save of the dog"],
    ["taking the home off before saving it", [findCopy, findHome, refuseWorking, quietDog, takeHomeOff, saveCurrent, keepBefore, pointLatestAtCopy, bringHomeBack, tidyBefore], "with nothing failing the answer is true"],
    ["never tidying the states from before", without(tidyBefore), "at most a few states from before are kept"],
  ] as Array<[string, GoBackStep[], string]>)("is caught %s", async (_name, steps, rule) => {
    expect(rulesOf(await walk(steps))).toContain(rule);
  });

  it("takes a working dog back to a day, keeps what it had, and says so", async () => {
    const world = new World({ home: true, programs: "running", latest: true, rotation: true, befores: 0, chosen: "day", stop: true }, { fail: [] });
    const went = await goBackBy(GO_BACK_STEPS)(world.ports, { person: PERSON, dog: DOG, latest: LATEST, copy: world.copy, stop: true });
    expect(went).toMatchObject({ went: true, copy: { kind: "day", name: "2026-12-11" }, savedAt: "2026-12-11T20:00:00.000Z" });
    expect(world.home?.content).toBe("day:2026-12-11");
    expect(world.programs).toBe("none");
    const before = went.went === true ? went.before! : "";
    expect(text(world.bucket.objects.get(beforeKey(PERSON, DOG, before)))).toBe("home0+w+w+w");
    expect(workingScript(2001)).toBe("if pgrep -U 2001 >/dev/null 2>&1; then echo working; else echo idle; fi");
    expect(workingScript(0)).toBe("echo working");
    expect(text(world.bucket.objects.get(dailyKey(PERSON, DOG, "2026-12-18")))).toBe("latest0");
    expect(wentBackLine(DOG, went)).toBe(`laterdog computers: [box] dog-a went back to the daily copy 2026-12-11 (saved 2026-12-11T20:00:00.000Z); its state just before is kept as the copy of ${before}`);
    expect((await savedCopies(world.bucket, PERSON, DOG))[0]).toMatchObject({ kind: "before", name: before });
  });

  it("refuses a dog whose programs run unless asked to stop them, and changes nothing", async () => {
    const world = new World({ home: true, programs: "running", latest: true, rotation: false, befores: 0, chosen: "day", stop: false }, { fail: [] });
    const went = await goBackBy(GO_BACK_STEPS)(world.ports, { person: PERSON, dog: DOG, latest: LATEST, copy: world.copy, stop: false });
    expect(went).toEqual({ went: false, why: "working" });
    expect(world.programs).toBe("running");
    expect(world.home?.content.startsWith("home0")).toBe(true);
    expect(wentBackLine(DOG, went)).toBe("laterdog computers: [box] dog-a did not go back to a saved copy: working; its home is as it was");
  });

  it("reads a copy's name only in the two shapes it writes", () => {
    expect(copyRef({ kind: "day", name: "2026-12-11" })).toEqual({ kind: "day", name: "2026-12-11" });
    expect(copyRef({ kind: "before", name: "2026-12-19T12:00:00.004Z" })).toEqual({ kind: "before", name: "2026-12-19T12:00:00.004Z" });
    for (const bad of [{ kind: "day", name: "../x" }, { kind: "day", name: "2026-12-19T12:00:00.004Z" }, { kind: "before", name: "2026-12-11" }, { kind: "latest", name: "2026-12-11" }, { name: "2026-12-11" }, null, "2026-12-11"]) expect(copyRef(bad)).toBeUndefined();
    expect(copyKey("p", "d", { kind: "day", name: "2026-12-11" })).toBe("box/p/profiles-daily/d/2026-12-11.tgz");
    expect(copyKey("p", "d", { kind: "before", name: "2026-12-19T12:00:00.004Z" })).toBe("box/p/profiles-before/d/2026-12-19T12:00:00.004Z.tgz");
  });

  it("lists a dog's copies newest first and copies one with its checksum", async () => {
    const world = new World({ home: false, programs: "none", latest: true, rotation: false, befores: 2, chosen: "day", stop: false }, { fail: [] });
    expect((await savedCopies(world.bucket, PERSON, DOG)).map((copy) => `${copy.kind} ${copy.name}`)).toEqual(["day 2026-12-17", "day 2026-12-16", "before 2026-12-10T02:00:00.000Z", "before 2026-12-10T01:00:00.000Z"]);
    await copyObject(world.bucket, dailyKey(PERSON, DOG, "2026-12-16"), "box/registry/elsewhere.tgz", "2026-12-19T12:00:00.000Z");
    expect(world.bucket.objects.get("box/registry/elsewhere.tgz")?.customMetadata).toEqual({ sha256: SUM, savedAt: "2026-12-19T12:00:00.000Z" });
    expect(await copyFacts(world.bucket, "box/registry/elsewhere.tgz")).toEqual({ savedAt: "2026-12-19T12:00:00.000Z", bytes: 14, sound: true });
    await expect(copyObject(world.bucket, "box/registry/none.tgz", "box/registry/elsewhere.tgz")).rejects.toThrow("no copy at box/registry/none.tgz");
  });

  it("takes a home off only when nothing changed since the save, and ends its programs only when asked", () => {
    const resting = leaveScript("dog-a", 2001, 1_765_000_000_500, false);
    expect(resting).toContain("if pgrep -U 2001 >/dev/null 2>&1; then echo 'kept working'; exit 0; fi");
    expect(resting).not.toContain("pkill");
    expect(resting).toContain("-newermt @1765000000 -print -quit");
    const stopping = leaveScript("dog-a", 2001, 1_765_000_000_500, true);
    expect(stopping.indexOf("echo 'kept changed'")).toBeLessThan(stopping.indexOf("pkill -KILL -U 2001"));
    expect(stopping.indexOf("pkill -KILL -U 2001")).toBeLessThan(stopping.indexOf("mv '/home/dog/box/dog-a' '/home/dog/box/.leaving-dog-a'"));
    for (const bad of [leaveScript("dog a", 2001, 1, true), leaveScript("dog-a", 0, 1, true), leaveScript("dog-a", 2001, 0, true)]) expect(bad).toBe("echo 'kept unknown'");
  });
});
