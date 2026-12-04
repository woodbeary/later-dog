import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { backoffMs, coolFor, createMountGuard, mountFiles, MountBusy, MountDown, MountWaking, untilFolderAnswers, type ComputerState } from "./mount-guard.ts";

const ROOT = "/mnt/dogs";
const never = () => new Promise<never>(() => {});
const fast = (value = "ok") => Promise.resolve(value);

function lagSampler(everyMs = 20) {
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - everyMs);
    last = now;
  }, everyMs);
  return { stop: () => { clearInterval(timer); return worst; } };
}

afterEach(() => { vi.useRealTimers(); });

describe("the dog-folder mount guard", () => {
  it("passes paths outside the mounted roots straight through", async () => {
    const guard = createMountGuard({ roots: () => [ROOT] });
    expect(guard.folderOf("/data/config.json")).toBeNull();
    expect(await guard.run("/data/config.json", () => fast("home"))).toBe("home");
  });

  it("keys each dog's folder separately", () => {
    const guard = createMountGuard({ roots: () => [ROOT] });
    expect(guard.folderOf(`${ROOT}/dog-a/memory/MEMORY.md`)).toBe(`${ROOT}/dog-a`);
    expect(guard.folderOf(`${ROOT}/dog-b`)).toBe(`${ROOT}/dog-b`);
  });

  it("marks a folder down after one call that never answers, then fails fast without touching it", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 50, coolMs: 10_000 });
    await expect(guard.run(`${ROOT}/stuck/MEMORY.md`, never)).rejects.toBeInstanceOf(MountDown);
    const op = vi.fn(fast);
    const began = performance.now();
    await expect(guard.run(`${ROOT}/stuck/memory/a.md`, op)).rejects.toBeInstanceOf(MountDown);
    expect(performance.now() - began).toBeLessThan(20);
    expect(op).not.toHaveBeenCalled();
    expect(guard.isDown(`${ROOT}/stuck`)).toBe(true);
  });

  it("trips on an I/O error from the folder", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], coolMs: 10_000 });
    await expect(guard.run(`${ROOT}/eio/x`, () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })))).rejects.toBeInstanceOf(MountDown);
    expect(guard.isDown(`${ROOT}/eio/y`)).toBe(true);
  });

  it("keeps ordinary errors such as a missing file as they are and stays up", async () => {
    const guard = createMountGuard({ roots: () => [ROOT] });
    const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
    await expect(guard.run(`${ROOT}/fine/x`, () => Promise.reject(missing))).rejects.toBe(missing);
    expect(guard.isDown(`${ROOT}/fine`)).toBe(false);
  });

  it("lets one call into a folder at a time and eight in all, so stuck folders cannot use up the file-system threads", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 200, coolMs: 10_000, perFolder: 1 });
    let started = 0;
    const stuck = () => { started += 1; return never(); };
    const calls = Array.from({ length: 6 }, () => guard.run(`${ROOT}/busy/f`, stuck).catch((error: unknown) => error));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toBe(1);
    const results = await Promise.all(calls);
    expect(results.every((result) => result instanceof MountDown)).toBe(true);
    expect(started).toBe(1);
    const all = createMountGuard({ roots: () => [ROOT], timeoutMs: 100, coolMs: 10_000 });
    let begun = 0;
    const stuckEach = Array.from({ length: 10 }, (_, i) => all.run(`${ROOT}/dog-${i}/f`, () => { begun += 1; return never(); }).catch(() => "down"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(begun).toBe(8);
    await Promise.all(stuckEach);
  });

  it("answers a healthy dog at once while four dogs' folders never answer", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 300, coolMs: 10_000 });
    const stuck = Array.from({ length: 4 }, (_, i) => guard.run(`${ROOT}/stuck-${i}/MEMORY.md`, never).catch(() => "down"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const began = performance.now();
    expect(await guard.run(`${ROOT}/healthy/MEMORY.md`, () => fast("reply"))).toBe("reply");
    expect(performance.now() - began).toBeLessThan(50);
    await Promise.all(stuck);
    const after = performance.now();
    expect(await guard.run(`${ROOT}/healthy/MEMORY.md`, () => fast("again"))).toBe("again");
    expect(performance.now() - after).toBeLessThan(50);
    expect(guard.state().filter((entry) => entry.folder.includes("stuck")).every((entry) => entry.running === 1 && entry.counted === 0)).toBe(true);
  });

  it("stops counting slow and tripped folders against the shared cap, so more stuck dogs than the cap still leave room", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 5_000, coolMs: 10_000, inAll: 2, slowMs: 100 });
    const stuck = Array.from({ length: 3 }, (_, i) => guard.run(`${ROOT}/stuck-${i}/f`, never).catch(() => "down"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const began = performance.now();
    expect(await guard.run(`${ROOT}/healthy/f`, () => fast("reply"))).toBe("reply");
    const waited = performance.now() - began;
    expect(waited).toBeGreaterThan(50);
    expect(waited).toBeLessThan(400);
    void stuck;
  });

  it("keys a dog's chat folders one by one under the chat root", () => {
    const guard = createMountGuard({ roots: () => [ROOT], chatRoots: () => ["/mnt/chats"] });
    expect(guard.folderOf("/mnt/chats/dog/chat-a/.claude/settings.json")).toBe("/mnt/chats/dog/chat-a");
    expect(guard.folderOf("/mnt/chats/dog")).toBe("/mnt/chats/dog");
    expect(guard.folderOf("/mnt/chats")).toBe("/mnt/chats");
  });

  it("treats a mounted project folder as one folder", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], folders: () => ["/home/dog/site"], timeoutMs: 30, coolMs: 10_000 });
    expect(guard.folderOf("/home/dog/site/src/index.ts")).toBe("/home/dog/site");
    expect(guard.folderOf("/home/dog/site-two/x")).toBeNull();
    await expect(guard.run("/home/dog/site/a", never)).rejects.toBeInstanceOf(MountDown);
    expect(guard.isDown("/home/dog/site/b/c")).toBe(true);
  });

  it("keeps the home answering and another dog's folder fast while one folder never answers", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 300, coolMs: 10_000 });
    const sampler = lagSampler();
    const stuckCalls = Array.from({ length: 20 }, () => guard.run(`${ROOT}/stuck/memory/a.md`, never).catch(() => "down"));
    const began = performance.now();
    const other = await guard.run(`${ROOT}/healthy/MEMORY.md`, () => fast("reply"));
    const otherMs = performance.now() - began;
    await Promise.all(stuckCalls);
    const worstLag = sampler.stop();
    expect(other).toBe("reply");
    expect(otherMs).toBeLessThan(50);
    expect(worstLag).toBeLessThan(300);
  });

  it("probes once after the cool-off and lets calls through again when the folder answers", async () => {
    let now = 0;
    let probes = 0;
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 30, coolMs: 1_000, now: () => now, probe: async () => { probes += 1; } });
    await expect(guard.run(`${ROOT}/back/x`, () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })))).rejects.toBeInstanceOf(MountDown);
    now = 500;
    await expect(guard.run(`${ROOT}/back/x`, fast)).rejects.toBeInstanceOf(MountDown);
    expect(probes).toBe(0);
    now = 1_500;
    expect(await guard.run(`${ROOT}/back/x`, () => fast("again"))).toBe("again");
    expect(probes).toBe(1);
    expect(guard.isDown(`${ROOT}/back`)).toBe(false);
  });

  it("stays down while an earlier call on the folder has still not returned", async () => {
    let now = 0;
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 30, coolMs: 1_000, now: () => now, probe: fast });
    await expect(guard.run(`${ROOT}/held/x`, never)).rejects.toBeInstanceOf(MountDown);
    now = 1_500;
    await expect(guard.run(`${ROOT}/held/x`, fast)).rejects.toBeInstanceOf(MountDown);
  });

  it("says nothing about a healthy folder, refuses at once while cooling, then checks back with one probe once the cool-off ends", async () => {
    let now = 0;
    let probes = 0;
    let answering = false;
    const ioError = () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" }));
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 30, coolMs: 1_000, now: () => now, probe: () => { probes += 1; return answering ? fast() : ioError(); } });
    expect(guard.checkBack(`${ROOT}/fine/x`)).toBeNull();
    await expect(guard.run(`${ROOT}/flaky/x`, ioError)).rejects.toBeInstanceOf(MountDown);
    await expect(guard.checkBack(`${ROOT}/flaky/x`)).resolves.toBe(false);
    expect(probes).toBe(0);
    now = 1_500;
    const first = guard.checkBack(`${ROOT}/flaky`);
    await expect(guard.checkBack(`${ROOT}/flaky/y`)).resolves.toBe(false);
    await expect(first).resolves.toBe(false);
    expect(probes).toBe(1);
    now = 10_000;
    answering = true;
    await expect(guard.checkBack(`${ROOT}/flaky/x`)).resolves.toBe(true);
    expect(guard.checkBack(`${ROOT}/flaky/x`)).toBeNull();
  });

  it("stays down when the probe after the cool-off does not answer", async () => {
    let now = 0;
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 30, coolMs: 1_000, now: () => now, probe: never });
    await expect(guard.run(`${ROOT}/gone/x`, never)).rejects.toBeInstanceOf(MountDown);
    now = 1_500;
    const op = vi.fn(fast);
    await expect(guard.run(`${ROOT}/gone/x`, op)).rejects.toBeInstanceOf(MountDown);
    expect(op).not.toHaveBeenCalled();
  });
});

describe("many dogs' folders answering at once", () => {
  const slowRead = (ms: number) => () => new Promise<string>((resolve) => setTimeout(() => resolve("ok"), ms));

  it("lets twelve dogs each read fifteen notes at once without calling any folder down", async () => {
    const lines: string[] = [];
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 1_000, log: (line) => lines.push(line) });
    const dogs = Array.from({ length: 12 }, (_, dog) => Promise.all(Array.from({ length: 15 }, (_, note) => guard.run(`${ROOT}/dog-${dog}/memory/n${note}.md`, slowRead(150)))));
    const results = await Promise.all(dogs);
    expect(results.flat().every((value) => value === "ok")).toBe(true);
    expect(lines.filter((line) => line.includes("not answering"))).toEqual([]);
    expect(guard.state()).toEqual([]);
  });

  it("never ties up more than twelve file threads in folders, and lets a slow folder run one call at a time", async () => {
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 60_000, slowMs: 20 });
    let started = 0;
    const hung = () => { started += 1; return never(); };
    const calls = Array.from({ length: 10 }, (_, dog) => Array.from({ length: 4 }, () => guard.run(`${ROOT}/hung-${dog}/f`, hung).catch(() => "down"))).flat();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(started).toBe(12);
    const slowOne = createMountGuard({ roots: () => [ROOT], timeoutMs: 60_000, slowMs: 20 });
    let inSlow = 0;
    void slowOne.run(`${ROOT}/slow/a`, () => { inSlow += 1; return never(); });
    await new Promise((resolve) => setTimeout(resolve, 60));
    void slowOne.run(`${ROOT}/slow/b`, () => { inSlow += 1; return never(); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inSlow).toBe(1);
    void calls;
  });

  it("says busy, without calling the folder down, when a call waits too long for its turn", async () => {
    const lines: string[] = [];
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 5_000, perFolder: 1, queueMs: 60, log: (line) => lines.push(line) });
    const first = guard.run(`${ROOT}/queued/a`, slowRead(200));
    const second = guard.run(`${ROOT}/queued/b`, fast).catch((error: unknown) => error);
    const waited = await second;
    expect(waited).toBeInstanceOf(MountBusy);
    expect((waited as MountBusy).reason).toBe("busy");
    expect((waited as MountBusy).code).toBe("EMOUNTBUSY");
    expect(guard.isDown(`${ROOT}/queued`)).toBe(false);
    expect(await first).toBe("ok");
    expect(await guard.run(`${ROOT}/queued/c`, () => fast("now"))).toBe("now");
    expect(lines).toEqual([expect.stringMatching(/^mount guard: 1 call waited 0\.06 s for a turn and got none, the last on \/mnt\/dogs\/queued; 1 of 12 file threads are held, the longest for 0 s on \/mnt\/dogs\/queued$/)]);
  });

  it("says which call has held a file thread longest when calls keep getting no turn, once a minute at most", async () => {
    const lines: string[] = [];
    let clock = 1_000_000;
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 20, queueMs: 30, threadsInAll: 2, coolMs: 1, now: () => clock, log: (line) => lines.push(line) });
    await Promise.all(["a", "b"].map((dog) => guard.run(`${ROOT}/never-${dog}/f`, never).catch(() => "down")));
    clock += 19 * 60_000;
    const refusals = await Promise.all(["c", "d", "e"].map((dog) => guard.run(`${ROOT}/fine-${dog}/f`, fast).catch((error: unknown) => error)));
    expect(refusals.every((refusal) => refusal instanceof MountBusy)).toBe(true);
    clock += 61_000;
    expect(await guard.run(`${ROOT}/fine-f/f`, fast).catch((error: unknown) => error)).toBeInstanceOf(MountBusy);
    expect(lines.filter((line) => line.includes("for a turn"))).toEqual([
      `mount guard: 1 call waited 0.03 s for a turn and got none, the last on ${ROOT}/fine-c; 2 of 2 file threads are held, the longest for 1140 s on ${ROOT}/never-a`,
      `mount guard: 3 calls waited 0.03 s for a turn and got none, the last on ${ROOT}/fine-f; 2 of 2 file threads are held, the longest for 1201 s on ${ROOT}/never-a`,
    ]);
  });

  it("says waking, not down, when the dog's computer is still starting, and lets it try again soon", async () => {
    let now = 0;
    const lines: string[] = [];
    const states: ComputerState[] = ["starting"];
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 30, coolMs: 5_000, now: () => now, probe: fast, computerState: async () => states[0]!, log: (line) => lines.push(line) });
    const error = await guard.run(`${ROOT}/sleepy/MEMORY.md`, never).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MountWaking);
    expect(error).toBeInstanceOf(MountDown);
    expect(guard.trouble(`${ROOT}/sleepy`)).toBe("waking");
    expect(lines.join("\n")).toMatch(/waiting for its computer to wake/);
    expect(lines.join("\n")).not.toMatch(/not answering/);
    now = 5_001;
    expect(await guard.run(`${ROOT}/sleepy/MEMORY.md`, () => fast("awake"))).toBe("awake");
    expect(lines.at(-1)).toMatch(/answers again/);
  });

  it("backs off longer each time a folder stays down, and starts short again once it answers", async () => {
    expect([1, 2, 3, 4, 9].map((streak) => coolFor("down", streak, 5_000, 120_000))).toEqual([5_000, 10_000, 20_000, 40_000, 120_000]);
    expect(coolFor("busy", 1, 5_000)).toBe(2_000);
    let now = 0;
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 30, coolMs: 1_000, now: () => now, probe: () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })) });
    await expect(guard.run(`${ROOT}/flaky/x`, () => Promise.reject(Object.assign(new Error("io"), { code: "EIO" })))).rejects.toBeInstanceOf(MountDown);
    expect(guard.state()[0]!.downForMs).toBe(1_000);
    now = 1_001;
    await expect(guard.run(`${ROOT}/flaky/x`, fast)).rejects.toBeInstanceOf(MountDown);
    expect(guard.state()[0]!.downForMs).toBe(2_000);
    expect(guard.state()[0]!.streak).toBe(2);
  });

  it("keeps a patient caller trying with back-off until the folder answers", async () => {
    let failing = 3;
    const guard = createMountGuard({ roots: () => [ROOT], timeoutMs: 1_000, coolMs: 20 });
    const op = () => failing-- > 0 ? Promise.reject(Object.assign(new Error("io"), { code: "EIO" })) : fast("done");
    expect(await guard.run(`${ROOT}/patient/x`, op, { patienceMs: 5_000 })).toBe("done");
    const impatient = createMountGuard({ roots: () => [ROOT], timeoutMs: 1_000, coolMs: 20 });
    failing = 1;
    await expect(impatient.run(`${ROOT}/patient/x`, op)).rejects.toBeInstanceOf(MountDown);
  });

  it("wakes each folder once and at most a few at a time, however many turns queue", async () => {
    let running = 0;
    let most = 0;
    let warmed = 0;
    const guard = createMountGuard({ roots: () => [ROOT], wakesInAll: 3 });
    const warm = async () => { running += 1; warmed += 1; most = Math.max(most, running); await new Promise((resolve) => setTimeout(resolve, 30)); running -= 1; };
    const wakes = Array.from({ length: 10 }, (_, dog) => [guard.wake(`${ROOT}/dog-${dog}`, warm), guard.wake(`${ROOT}/dog-${dog}/memory`, warm)]).flat();
    expect(guard.trouble(`${ROOT}/dog-9`)).toBe("waking");
    expect(await Promise.all(wakes)).toEqual(Array(20).fill(true));
    expect(warmed).toBe(10);
    expect(most).toBe(3);
    expect(guard.state()).toEqual([]);
  });

  it("retries a whole read with back-off only while the folder is unavailable", async () => {
    let calls = 0;
    expect(await untilFolderAnswers(async () => { calls += 1; if (calls < 3) throw new MountWaking("/f"); return "read"; }, 5_000)).toBe("read");
    const other = new Error("plain");
    await expect(untilFolderAnswers(() => Promise.reject(other), 5_000)).rejects.toBe(other);
    expect(backoffMs(0, () => 0.5)).toBe(250);
    expect(backoffMs(10, () => 0.5)).toBe(8_000);
  });
});

describe("writing to a dog's folder while its computer sleeps", () => {
  it("wakes the computer once, outside the file system, then gives the first call time to open the folder", async () => {
    let state: ComputerState = "asleep";
    let wakes = 0;
    const lines: string[] = [];
    const guard = createMountGuard({
      roots: () => [ROOT], timeoutMs: 30, firstOpenMs: 1_000,
      computerState: async () => state,
      wakeComputer: async () => { wakes += 1; await new Promise((resolve) => setTimeout(resolve, 80)); state = "running"; },
      log: (line) => lines.push(line),
    });
    const write = (name: string) => guard.run(`${ROOT}/sleeper/${name}`, () => new Promise<string>((resolve) => setTimeout(() => resolve(name), 120)), { op: "write", needsComputer: true });
    expect(guard.trouble(`${ROOT}/sleeper`)).toBeNull();
    const writes = Promise.all([write("a"), write("b")]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(guard.trouble(`${ROOT}/sleeper`)).toBe("waking");
    expect(await writes).toEqual(["a", "b"]);
    expect(wakes).toBe(1);
    expect(lines.some((line) => line.includes("computer is up"))).toBe(true);
    expect(await guard.run(`${ROOT}/sleeper/c`, () => fast("c"), { op: "write", needsComputer: true })).toBe("c");
    expect(wakes).toBe(1);
  });

  it("says waking when the computer does not come up within the caller's patience, and never touches the folder", async () => {
    const op = vi.fn(fast);
    const guard = createMountGuard({ roots: () => [ROOT], computerState: async () => "asleep", wakeComputer: () => new Promise(() => {}) });
    const began = Date.now();
    const error = await guard.run(`${ROOT}/deep/x`, op, { op: "write", needsComputer: true, patienceMs: 100 }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(MountWaking);
    expect(op).not.toHaveBeenCalled();
    expect(Date.now() - began).toBeLessThan(2_000);
  });

  it("keeps to the caller's patience when a retry starts with none of it left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    vi.spyOn(Date, "now").mockReturnValueOnce(start).mockReturnValueOnce(start + 1);
    const guard = createMountGuard({ roots: () => [ROOT], computerState: async () => "asleep", wakeComputer: () => new Promise(() => {}), log: () => {} });
    let settled: unknown = "pending";
    void guard.run(`${ROOT}/edge/x`, fast, { op: "write", needsComputer: true, patienceMs: 100 }).catch((thrown: unknown) => { settled = thrown; });
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBeInstanceOf(MountWaking);
    vi.restoreAllMocks();
  });

  it("wakes the computer to make a folder inside a dog's folder, but not to make the dog's or a chat's own folder", async () => {
    const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const root = mkdtempSync(join(tmpdir(), "guard-mkdir-"));
    const woken: string[] = [];
    const guard = createMountGuard({ roots: () => [root], computerState: async () => "asleep", wakeComputer: async (folder) => { woken.push(folder); } });
    const files = mountFiles(guard);
    await files.mkdir(join(root, "dog-a"));
    expect(woken).toEqual([]);
    await files.mkdir(join(root, "dog-a", "memory", "log"));
    expect(woken).toEqual([join(root, "dog-a")]);
    await files.mkdir(join(root, "dog-a", "memory"));
    expect(woken).toHaveLength(1);
    expect(existsSync(join(root, "dog-a", "memory", "log"))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("reads a sleeping dog's folder without waking its computer", async () => {
    let wakes = 0;
    const guard = createMountGuard({ roots: () => [ROOT], computerState: async () => "asleep", wakeComputer: async () => { wakes += 1; } });
    expect(await guard.run(`${ROOT}/cold/MEMORY.md`, () => fast("notes"), { op: "read" })).toBe("notes");
    expect(wakes).toBe(0);
  });
});

describe("Claude's working-folder lookup on mounted dog folders", () => {
  it("does not resolve links on a mounted dog folder, so a stuck folder cannot hold the home", async () => {
    const { onMountedDogFolder } = await import("./claude-project.ts");
    const env = { LATERDOG_CLOUD_ROLE: "home", LATERDOG_WORK_FOLDER_LAYOUT: "{}" };
    expect(onMountedDogFolder("/data/.laterdog/task-workspaces/dog/thread", env)).toBe(true);
    expect(onMountedDogFolder("/data/.laterdog/workspaces/dog", env)).toBe(true);
    expect(onMountedDogFolder("/data/.laterdog/accounts/a/.claude", env)).toBe(false);
    expect(onMountedDogFolder("/data/.laterdog/workspaces/dog", {})).toBe(false);
  });
});

describe("the first write after a reply, while the folder service opens the dog's folder on its computer", () => {
  const OPEN_MS = 9_400;
  const WRITE_MS = 1_200;

  it("waits for the folder to open instead of calling it down at ten seconds, and keeps reads flowing meanwhile", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const guard = createMountGuard({ roots: () => [ROOT], log: (line) => lines.push(line) });
    const began = Date.now();
    const write = guard.run(`${ROOT}/lab/memory/logs/today.md`, () => new Promise<string>((resolve) => setTimeout(() => resolve("written"), OPEN_MS + WRITE_MS)), { op: "write", needsComputer: true });
    await vi.advanceTimersByTimeAsync(2_000);
    let read: string | undefined;
    void guard.run(`${ROOT}/lab/MEMORY.md`, () => new Promise<string>((resolve) => setTimeout(() => resolve("memory"), 300)), { op: "read" }).then((value) => { read = value; });
    await vi.advanceTimersByTimeAsync(300);
    expect(read).toBe("memory");
    await vi.advanceTimersByTimeAsync(OPEN_MS + WRITE_MS);
    await expect(write).resolves.toBe("written");
    expect(Date.now() - began).toBeGreaterThanOrEqual(OPEN_MS + WRITE_MS);
    expect(guard.trouble(`${ROOT}/lab`)).toBeNull();
    expect(lines).toEqual([]);
  });

  it("still calls a write down when it never finishes, and says when the called-down write finally returns", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const guard = createMountGuard({ roots: () => [ROOT], log: (line) => lines.push(line) });
    const write = guard.run(`${ROOT}/lab/notes.md`, () => new Promise<string>((resolve) => setTimeout(() => resolve("late"), 110_000)), { op: "write", needsComputer: true }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await write).toBeInstanceOf(MountDown);
    expect(lines[0]).toContain("is not answering (write ETIMEDOUT after 45 s)");
    await vi.advanceTimersByTimeAsync(65_000);
    expect(lines.at(-1)).toBe(`mount guard: ${ROOT}/lab write that was called down finished after 110 s (ok)`);
  });

  it("keeps the ten second limit for reads", async () => {
    vi.useFakeTimers();
    const guard = createMountGuard({ roots: () => [ROOT], log: () => {} });
    const read = guard.run(`${ROOT}/lab/MEMORY.md`, never, { op: "read" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await read).toBeInstanceOf(MountDown);
  });
});
