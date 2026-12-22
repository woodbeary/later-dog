import { afterEach, describe, expect, it } from "vitest";
import { RESTORE_RUNS, UNPACK_LIMIT_MS, readUnpack, stagingPlace, unpackFromStream, unpackName, unpackScript, type UnpackBox, type UnpackPlaces } from "../src/box-restore";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const streamModule = "node:stream";
const { execFileSync, spawn } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { Readable, Writable } = await import(streamModule);

const made: string[] = [];
const started: Array<{ kill: (signal: string) => void }> = [];
const idOf = (flag: string): number => Number(execFileSync("id", [flag], { encoding: "utf8" }).trim());
const me = { uid: idOf("-u"), gid: idOf("-g") };

afterEach(() => {
  for (const child of started.splice(0)) { try { child.kill("SIGKILL"); } catch { continue; } }
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

function place(): UnpackPlaces & { root: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-restore-")));
  made.push(root);
  const profiles = join(root, "profiles");
  mkdirSync(profiles, { recursive: true });
  return { root, profiles, runs: join(root, "runs") };
}

function packedHome(root: string, dog = "dog-a", files: Record<string, string> = { "home/notes.txt": "kept", "home/work/plan.md": "the plan" }): Uint8Array {
  const source = join(root, "source");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(source, dog, path, ".."), { recursive: true });
    writeFileSync(join(source, dog, path), text);
  }
  const packed = execFileSync("tar", ["-czf", "-", "-C", source, dog], { maxBuffer: 64 * 1024 * 1024 });
  rmSync(source, { recursive: true, force: true });
  return new Uint8Array(packed);
}

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const whole = (bytes: Uint8Array): ReadableStream<Uint8Array> => new Blob([bytes]).stream() as ReadableStream<Uint8Array>;

const realBox: UnpackBox = async (argv, copy) => {
  const child = spawn(argv[0]!.replace(/^\/bin\//, ""), argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
  started.push(child);
  child.stdin.on("error", () => undefined);
  void copy.pipeTo(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>).catch(() => undefined);
  return { stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array> };
};

describe("bringing a dog's home back from its saved copy", () => {
  it("keeps its limits and names where callers expect them", () => {
    expect(RESTORE_RUNS).toBe("/var/tmp/laterdog-box-restore");
    expect(UNPACK_LIMIT_MS).toBe(45 * 60_000);
    expect(unpackName("dog-a")).toBe("laterdog-unpack-dog-a");
    expect(stagingPlace("dog-a", { profiles: "/p", runs: "/r" })).toBe("/p/.incoming-dog-a");
  });

  it("refuses a dog, a user or a checksum that could not be real", () => {
    const good = "a".repeat(64);
    const dog = { uid: 30_001, gid: 30_001 };
    expect(() => unpackScript("dog a", dog, good)).toThrow("bad dog id");
    expect(() => unpackScript("../x", dog, good)).toThrow("bad dog id");
    expect(() => unpackScript("dog-a", { uid: -1, gid: 1 }, good)).toThrow("bad owner");
    expect(() => unpackScript("dog-a", { uid: 1, gid: 1.5 }, good)).toThrow("bad owner");
    expect(() => unpackScript("dog-a", dog, "zz")).toThrow("bad checksum");
    expect(() => unpackScript("dog-a", dog, `${good}'; rm -rf /`)).toThrow("bad checksum");
    expect(unpackScript("dog-a", dog, good)).toContain("chown -R -h 30001:30001 ");
  });

  it("unpacks the copy as it arrives and puts the home in place, the dog's own and closed to others", async () => {
    const places = place();
    const copy = packedHome(places.root);
    expect(await unpackFromStream(realBox, "dog-a", me, whole(copy), sha(copy), 30_000, places)).toBe(true);
    expect(readFileSync(join(places.profiles, "dog-a", "home", "notes.txt"), "utf8")).toBe("kept");
    expect(readFileSync(join(places.profiles, "dog-a", "home", "work", "plan.md"), "utf8")).toBe("the plan");
    expect(statSync(join(places.profiles, "dog-a")).mode & 0o777).toBe(0o700);
    expect(readdirSync(places.profiles)).toEqual(["dog-a"]);
    expect(existsSync(join(places.runs, "dog-a"))).toBe(false);
  });

  it("keeps no copy of the package on the box while it unpacks, only short notes", async () => {
    const places = place();
    const noise = Array.from({ length: 40_000 }, (_, index) => (index * 2_654_435_761 % 4_294_967_296).toString(36)).join("");
    const copy = packedHome(places.root, "dog-a", { "home/big.bin": noise });
    expect(copy.byteLength).toBeGreaterThan(60_000);
    const half = Math.floor(copy.byteLength / 2);
    let goOn = (): void => undefined;
    const paused = new Promise<void>((resolve) => { goOn = resolve; });
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(copy.subarray(0, half));
        await paused;
        controller.enqueue(copy.subarray(half));
        controller.close();
      },
    });
    const going = unpackFromStream(realBox, "dog-a", me, slow, sha(copy), 30_000, places);
    await expect.poll(() => existsSync(join(places.runs, "dog-a", "pid")), { timeout: 10_000 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const notes = readdirSync(join(places.runs, "dog-a")).sort();
    expect(notes).toEqual(["err", "pid", "pipe", "sum"]);
    for (const note of notes.filter((name: string) => name !== "pipe")) expect(statSync(join(places.runs, "dog-a", note)).size).toBeLessThan(200);
    expect(readdirSync(places.root).sort()).toEqual(["profiles", "runs"]);
    expect(existsSync(join(places.profiles, "dog-a"))).toBe(false);
    goOn();
    expect(await going).toBe(true);
    expect(readFileSync(join(places.profiles, "dog-a", "home", "big.bin"), "utf8")).toBe(noise);
  });

  it("stops an unpack it gives up on, so it cannot put the home in place later", async () => {
    const places = place();
    const copy = packedHome(places.root);
    const signals: Array<number | undefined> = [];
    const silent = async () => ({ stdout: new ReadableStream<Uint8Array>(), kill: (signal?: number) => { signals.push(signal); } });
    expect(await unpackFromStream(silent, "dog-a", me, whole(copy), sha(copy), 5, places)).toBe("late: the copy was not unpacked within 0 min");
    expect(signals).toEqual([9]);
  });

  it("refuses a copy that is not the saved one, and leaves the home that was there", async () => {
    const places = place();
    mkdirSync(join(places.profiles, "dog-a", "home"), { recursive: true });
    writeFileSync(join(places.profiles, "dog-a", "home", "notes.txt"), "the home that was there");
    const copy = packedHome(places.root);
    expect(await unpackFromStream(realBox, "dog-a", me, whole(copy), "b".repeat(64), 30_000, places)).toBe("checksum: what arrived differs from the saved copy");
    expect(readFileSync(join(places.profiles, "dog-a", "home", "notes.txt"), "utf8")).toBe("the home that was there");
    expect(readdirSync(places.profiles)).toEqual(["dog-a"]);
    expect(existsSync(join(places.runs, "dog-a"))).toBe(false);
  });

  it("refuses a copy cut short, whichever checksum it came with", async () => {
    const places = place();
    const copy = packedHome(places.root, "dog-a", { "home/big.bin": Array.from({ length: 20_000 }, (_, index) => (index * 7_919).toString(36)).join("") });
    const cut = copy.subarray(0, Math.floor(copy.byteLength / 2));
    expect(await unpackFromStream(realBox, "dog-a", me, whole(cut), sha(copy), 30_000, places)).toBe("checksum: what arrived differs from the saved copy");
    const unreadable = await unpackFromStream(realBox, "dog-a", me, whole(cut), sha(cut), 30_000, places);
    expect(unreadable).toMatch(/^unreadable: tar exit [1-9]/);
    expect(readdirSync(places.profiles)).toEqual([]);
  });

  it("refuses a readable copy that holds no home for this dog", async () => {
    const places = place();
    const copy = packedHome(places.root, "dog-b");
    expect(await unpackFromStream(realBox, "dog-a", me, whole(copy), sha(copy), 30_000, places)).toBe("unreadable: the copy holds no home for this dog");
    expect(readdirSync(places.profiles)).toEqual([]);
  });

  it("gives up on a copy that stops arriving, and the next try clears what it left and brings the home back", async () => {
    const places = place();
    const copy = packedHome(places.root);
    const stuck = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(copy.subarray(0, 10)); } });
    expect(await unpackFromStream(realBox, "dog-a", me, stuck, sha(copy), 600, places)).toBe("late: the copy was not unpacked within 0 min");
    expect(existsSync(stagingPlace("dog-a", places))).toBe(true);
    expect(await unpackFromStream(realBox, "dog-a", me, whole(copy), sha(copy), 30_000, places)).toBe(true);
    expect(readFileSync(join(places.profiles, "dog-a", "home", "notes.txt"), "utf8")).toBe("kept");
    expect(readdirSync(places.profiles)).toEqual(["dog-a"]);
  });

  it("says so when the box cannot run the unpack at all", async () => {
    const copy = new Uint8Array([1, 2, 3]);
    const broken: UnpackBox = async () => { throw new Error("the box is not answering"); };
    expect(await unpackFromStream(broken, "dog-a", me, whole(copy), sha(copy))).toBe("failed: the box is not answering");
    const silent: UnpackBox = async () => ({ stdout: whole(new Uint8Array()) });
    expect(await unpackFromStream(silent, "dog-a", me, whole(copy), sha(copy))).toBe("the unpack stopped without a result");
  });

  it("reads only the last line the unpack wrote", () => {
    expect(readUnpack("ok\n")).toBe(true);
    expect(readUnpack("noise\nok\n")).toBe(true);
    expect(readUnpack("ok\nrefused the home could not be put in place\n")).toBe("refused: the home could not be put in place");
    expect(readUnpack("")).toBe("the unpack stopped without a result");
    expect(readUnpack("okay\n")).toBe("the unpack stopped without a result");
    expect(readUnpack(`unreadable tar exit 2 ${"x".repeat(300)}\n`)).toBe(`unreadable: ${"x".repeat(100)}`);
  });
});
