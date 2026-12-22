import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { WHOLE_EVERY_MS, WHOLE_WHEN_CHANGES_PASS, changesBeside, changesIncomingKey, changesOver, changesSwitchKey, changesUnder, copyHome, dropChanges, homeFacts, removeHome, savesChanges } from "../src/box-changes";
import { savedCopies } from "../src/box-go-back";
import { dailyKey, keepDailyCopy } from "../src/box-keeping";
import { applyChangesScript, unpackFromStream, type UnpackBox } from "../src/box-restore";
import { LIST_EARLIER_S, NO_LIST, SAVE_LISTS, adoptListScript, SAVE_RULES, beginPackScript, dropListScript, packInParts, type PackBox, type PackPlaces, type PackRun, type Packed } from "../src/box-save";
import { memoryBucket, workerStreams } from "./memory-bucket";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const streamModule = "node:stream";
const { execFileSync, spawn } = await import(childProcessModule);
const { createHash, randomBytes } = await import(cryptoModule);
const { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } = await import(fsModule);
const { platform, tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { Readable, Writable } = await import(streamModule);

beforeAll(workerStreams);

const made: string[] = [];
const started: Array<{ kill: (signal: string) => void }> = [];

afterEach(() => {
  for (const child of started.splice(0)) { try { child.kill("SIGKILL"); } catch { continue; } }
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const LATEST = "box/person-1/profiles/dog-a.tgz";
const DAY = "box/person-1/profiles-daily/dog-a/2026-12-18.tgz";
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const stream = (bytes: Uint8Array): ReadableStream<Uint8Array> => new Blob([bytes]).stream() as ReadableStream<Uint8Array>;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function put(bucket: ReturnType<typeof memoryBucket>, key: string, words: string, customMetadata: Record<string, string>): Promise<void> {
  await bucket.put(key, words, { customMetadata });
}

describe("where a home's changes are kept", () => {
  it("puts changes beside the whole copy they belong to, under a place no list of homes reads", () => {
    expect(changesBeside(LATEST, A)).toBe(`box/person-1/changes/profiles/dog-a.${A}.tgz`);
    expect(changesBeside(DAY, B)).toBe(`box/person-1/changes/profiles-daily/dog-a/2026-12-18.${B}.tgz`);
    expect(changesIncomingKey("person-1", "dog-a", "box-1")).toBe("box/person-1/changes-incoming/dog-a.box-1.tgz");
    expect(changesSwitchKey("person-1")).toBe("box/person-1/changes-on");
    expect(() => changesBeside(LATEST, "zz")).toThrow("checksum");
    expect(() => changesBeside(changesBeside(LATEST, A), A)).toThrow("no place for changes");
    expect(() => changesBeside("elsewhere/dog-a.tgz", A)).toThrow("no place for changes");
    expect(SAVE_LISTS).toBe("/var/lib/laterdog-box-save");
  });

  it("counts changes only for the whole copy they were made over", async () => {
    const bucket = memoryBucket();
    await put(bucket, changesBeside(LATEST, A), "changes", { sha256: C, over: A, savedAt: "2026-12-19T10:00:00.000Z" });
    expect(await changesOver(bucket, LATEST, A)).toEqual({ key: changesBeside(LATEST, A), sha256: C, over: A, savedAt: "2026-12-19T10:00:00.000Z", bytes: 7 });
    expect(await changesOver(bucket, LATEST, B)).toBeUndefined();
    expect(await changesOver(bucket, LATEST, undefined)).toBeUndefined();
    expect(await changesOver(bucket, LATEST, "")).toBeUndefined();
    await put(bucket, changesBeside(LATEST, B), "changes", { sha256: C, over: A, savedAt: "2026-12-19T10:00:00.000Z" });
    expect(await changesOver(bucket, LATEST, B)).toBeUndefined();
    await put(bucket, changesBeside(DAY, A), "changes", { sha256: "not a checksum", over: A });
    expect(await changesOver(bucket, DAY, A)).toBeUndefined();
  });

  it("says when a home was last saved and how big it is, changes included", async () => {
    const bucket = memoryBucket();
    expect(await homeFacts(bucket, LATEST)).toBeUndefined();
    await put(bucket, LATEST, "whole copy", { sha256: A, savedAt: "2026-12-19T08:00:00.000Z" });
    expect(await homeFacts(bucket, LATEST)).toEqual({ savedAt: "2026-12-19T08:00:00.000Z", bytes: 10, sound: true });
    await put(bucket, changesBeside(LATEST, A), "more", { sha256: C, over: A, savedAt: "2026-12-19T11:30:00.000Z" });
    expect(await homeFacts(bucket, LATEST)).toEqual({ savedAt: "2026-12-19T11:30:00.000Z", bytes: 14, sound: true, changesBytes: 4 });
    await put(bucket, LATEST, "newer whole", { sha256: B, savedAt: "2026-12-19T12:00:00.000Z" });
    expect(await homeFacts(bucket, LATEST)).toEqual({ savedAt: "2026-12-19T12:00:00.000Z", bytes: 11, sound: true });
  });

  it("copies a home with its changes, and the copy never reads as a mix of two homes", async () => {
    const bucket = memoryBucket();
    await put(bucket, DAY, "day whole", { sha256: A, savedAt: "2026-12-18T09:00:00.000Z" });
    await put(bucket, changesBeside(DAY, A), "day changes", { sha256: C, over: A, savedAt: "2026-12-18T23:50:00.000Z" });
    await put(bucket, LATEST, "latest whole", { sha256: B, savedAt: "2026-12-19T09:00:00.000Z" });
    await put(bucket, changesBeside(LATEST, B), "latest changes", { sha256: C, over: B, savedAt: "2026-12-19T11:00:00.000Z" });
    const seen: string[] = [];
    const watched = new Proxy(bucket, {
      get(target, name, receiver) {
        if (name !== "createMultipartUpload") return Reflect.get(target, name, receiver) as unknown;
        return async (key: string, options: unknown) => {
          const facts = await homeFacts(target, LATEST);
          seen.push(`${facts?.savedAt} ${facts?.bytes}`);
          return target.createMultipartUpload(key, options as never);
        };
      },
    });
    await copyHome(watched, DAY, LATEST, "2026-12-19T12:00:00.000Z");
    expect(seen).toEqual(["2026-12-19T11:00:00.000Z 26", "2026-12-19T11:00:00.000Z 26"]);
    expect(await homeFacts(bucket, LATEST)).toEqual({ savedAt: "2026-12-19T12:00:00.000Z", bytes: 20, sound: true, changesBytes: 11 });
    expect([...bucket.objects.keys()].filter((key) => key.includes("/changes/profiles/")).sort()).toEqual([changesBeside(LATEST, A)]);
    expect(bucket.objects.get(LATEST)!.customMetadata).toEqual({ sha256: A, savedAt: "2026-12-19T12:00:00.000Z" });
    expect(bucket.objects.get(changesBeside(LATEST, A))!.customMetadata).toEqual({ sha256: C, over: A, savedAt: "2026-12-19T12:00:00.000Z" });
    expect(await homeFacts(bucket, DAY)).toEqual({ savedAt: "2026-12-18T23:50:00.000Z", bytes: 20, sound: true, changesBytes: 11 });
  });

  it("copies a home that has no changes and clears the changes of the home it replaces", async () => {
    const bucket = memoryBucket();
    await put(bucket, DAY, "day whole", { sha256: A, savedAt: "2026-12-18T09:00:00.000Z" });
    await put(bucket, LATEST, "latest whole", { sha256: B, savedAt: "2026-12-19T09:00:00.000Z" });
    await put(bucket, changesBeside(LATEST, B), "latest changes", { sha256: C, over: B, savedAt: "2026-12-19T11:00:00.000Z" });
    await copyHome(bucket, DAY, LATEST);
    expect(await homeFacts(bucket, LATEST)).toEqual({ savedAt: "2026-12-18T09:00:00.000Z", bytes: 9, sound: true });
    expect([...bucket.objects.keys()].filter((key) => key.includes("/changes/"))).toEqual([]);
    await expect(copyHome(bucket, "box/person-1/profiles/none.tgz", LATEST)).rejects.toThrow("no copy at box/person-1/profiles/none.tgz");
  });

  it("removes a home with its changes and leaves other dogs' alone", async () => {
    const bucket = memoryBucket();
    const other = "box/person-1/profiles/dog-ab.tgz";
    await put(bucket, LATEST, "whole", { sha256: A });
    await put(bucket, changesBeside(LATEST, A), "one", { sha256: C, over: A });
    await put(bucket, changesBeside(LATEST, B), "stale", { sha256: C, over: B });
    await put(bucket, other, "whole", { sha256: A });
    await put(bucket, changesBeside(other, A), "theirs", { sha256: C, over: A });
    await dropChanges(bucket, LATEST, A);
    expect([...bucket.objects.keys()].sort()).toEqual([changesBeside(other, A), changesBeside(LATEST, A), other, LATEST].sort());
    await removeHome(bucket, LATEST);
    expect([...bucket.objects.keys()].sort()).toEqual([changesBeside(other, A), other].sort());
  });

  it("lists the changes under a place by the key of their whole copy", async () => {
    const bucket = memoryBucket();
    await put(bucket, changesBeside(LATEST, A), "one", { sha256: C, over: A, savedAt: "2026-12-19T10:00:00.000Z" });
    await put(bucket, changesBeside("box/person-1/profiles/dog-b.tgz", B), "two", { sha256: C, over: A });
    await put(bucket, changesBeside(DAY, A), "day", { sha256: C, over: A });
    const found = await changesUnder(bucket, "box/person-1/profiles/");
    expect([...found.keys()]).toEqual([changesBeside(LATEST, A)]);
    expect(found.get(changesBeside(LATEST, A))).toMatchObject({ bytes: 3, savedAt: "2026-12-19T10:00:00.000Z" });
    expect([...(await changesUnder(bucket, "box/person-1/profiles-daily/dog-a/")).keys()]).toEqual([changesBeside(DAY, A)]);
  });
});

describe("a day's copy of a home that has changes", () => {
  it("keeps the day the home was last saved, whole copy and changes together, and lists it by that last save", async () => {
    const bucket = memoryBucket();
    await put(bucket, LATEST, "whole copy", { sha256: A, savedAt: "2026-12-17T15:00:00.000Z" });
    await put(bucket, changesBeside(LATEST, A), "changes", { sha256: C, over: A, savedAt: "2026-12-18T23:50:00.000Z" });
    expect(await keepDailyCopy(bucket, "person-1", "dog-a", new Date("2026-12-18T23:59:00.000Z"))).toBeUndefined();
    expect(await keepDailyCopy(bucket, "person-1", "dog-a", new Date("2026-12-19T00:05:00.000Z"))).toBe(DAY);
    expect(await homeFacts(bucket, DAY)).toEqual({ savedAt: "2026-12-18T23:50:00.000Z", bytes: 17, sound: true, changesBytes: 7 });
    expect(await savedCopies(bucket, "person-1", "dog-a")).toEqual([{ kind: "day", name: "2026-12-18", savedAt: "2026-12-18T23:50:00.000Z", bytes: 17 }]);
    expect(await keepDailyCopy(bucket, "person-1", "dog-a", new Date("2026-12-19T00:15:00.000Z"))).toBeUndefined();
  });

  it("drops a day's changes with the day when it grows too old to keep", async () => {
    const bucket = memoryBucket();
    for (let day = 1; day <= 9; day += 1) {
      const name = `2026-12-0${day}`;
      await put(bucket, dailyKey("person-1", "dog-a", name), "whole", { sha256: A, savedAt: `${name}T10:00:00.000Z` });
      await put(bucket, changesBeside(dailyKey("person-1", "dog-a", name), A), "more", { sha256: C, over: A, savedAt: `${name}T20:00:00.000Z` });
    }
    await put(bucket, LATEST, "whole copy", { sha256: B, savedAt: "2026-12-10T15:00:00.000Z" });
    expect(await keepDailyCopy(bucket, "person-1", "dog-a", new Date("2026-12-11T00:05:00.000Z"))).toBe(dailyKey("person-1", "dog-a", "2026-12-10"));
    const days = [...bucket.objects.keys()].filter((key) => key.includes("/profiles-daily/"));
    const wholes = days.filter((key) => !key.includes("/changes/"));
    expect(days.filter((key) => key.includes("/changes/")).map((key) => key.split("/").pop()!.slice(0, 10)).sort()).toEqual(wholes.filter((key) => !key.endsWith("2026-12-10.tgz")).map((key) => key.split("/").pop()!.slice(0, 10)).sort());
    expect(wholes.length).toBeLessThan(10);
  });
});

describe("when a save sends only what changed", () => {
  const whole = { sha256: A, savedAtMs: 1_000_000, bytes: 4_000 };
  it("needs the switch, a sound whole copy younger than a day, and changes still small beside it", () => {
    expect(WHOLE_EVERY_MS).toBe(24 * 60 * 60_000);
    expect(WHOLE_WHEN_CHANGES_PASS).toBe(0.25);
    expect(savesChanges({ on: true, whole, nowMs: 1_000_001 })).toBe(true);
    expect(savesChanges({ on: false, whole, nowMs: 1_000_001 })).toBe(false);
    expect(savesChanges({ on: true, nowMs: 1_000_001 })).toBe(false);
    expect(savesChanges({ on: true, whole: { ...whole, sha256: "" }, nowMs: 1_000_001 })).toBe(false);
    expect(savesChanges({ on: true, whole, nowMs: whole.savedAtMs + WHOLE_EVERY_MS - 1 })).toBe(true);
    expect(savesChanges({ on: true, whole, nowMs: whole.savedAtMs + WHOLE_EVERY_MS })).toBe(false);
    expect(savesChanges({ on: true, whole, changesBytes: 999, nowMs: 1_000_001 })).toBe(true);
    expect(savesChanges({ on: true, whole, changesBytes: 1_000, nowMs: 1_000_001 })).toBe(false);
  });

  it("refuses a dog or a checksum that could not be real", () => {
    expect(beginPackScript("dog-a", undefined, "zz")).toBe("echo refused");
    expect(beginPackScript("dog a", undefined, A)).toBe("echo refused");
    expect(adoptListScript("dog a", A)).toBe("echo none");
    expect(dropListScript("../x")).toBe("echo refused");
    expect(dropListScript("dog-a")).toBe("rm -rf '/var/lib/laterdog-box-save/dog-a'; echo dropped");
    expect(adoptListScript("dog-a", `${A}'; rm -rf /`)).toBe("echo none");
    expect(() => applyChangesScript("dog-a", { uid: 1, gid: 1 }, "zz")).toThrow("bad checksum");
    expect(() => applyChangesScript("../x", { uid: 1, gid: 1 }, A)).toThrow("bad dog id");
    expect(beginPackScript("dog-a", undefined, A)).toContain(`[ "$(cat '/var/lib/laterdog-box-save/dog-a/over' 2>/dev/null)" = '${A} ${SAVE_RULES}' ] || { echo nolist; exit 0; }`);
    expect(beginPackScript("dog-a")).not.toContain("nolist");
  });
});

const tarSays = (): string => { try { return execFileSync("tar", ["--version"], { encoding: "utf8" }) as string; } catch { return ""; } };
const listing = /GNU tar/.test(tarSays());

it("runs on Linux with the tar that keeps a list of what a copy holds", () => {
  if (platform() === "linux") expect(listing).toBe(true);
});

interface Places extends PackPlaces { root: string; back: { profiles: string; runs: string } }

function place(): Places {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-changes-")));
  made.push(root);
  mkdirSync(join(root, "profiles", "dog-a", "home"), { recursive: true });
  chmodSync(join(root, "profiles", "dog-a"), 0o700);
  mkdirSync(join(root, "back", "profiles"), { recursive: true });
  return { root, profiles: join(root, "profiles"), runs: join(root, "runs"), lists: join(root, "lists"), back: { profiles: join(root, "back", "profiles"), runs: join(root, "back", "runs") } };
}

const bash = (script: string): string => execFileSync("bash", ["-c", script], { encoding: "utf8" }) as string;
const idOf = (flag: string): number => Number((execFileSync("id", [flag], { encoding: "utf8" }) as string).trim());

function packRun(argv: string[]): Promise<PackRun> {
  const child = spawn(argv[0]!.replace(/^\/bin\//, ""), argv.slice(1), { stdio: ["ignore", "pipe", "ignore"] });
  started.push(child);
  const exitCode = new Promise<number>((resolve) => child.on("close", (code: number | null) => resolve(code ?? -1)));
  return Promise.resolve({ stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>, exitCode });
}

const packBox: PackBox = { sh: async (script) => bash(script), run: packRun };

const unpackBox: UnpackBox = async (argv, copy) => {
  const child = spawn(argv[0]!.replace(/^\/bin\//, ""), argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
  started.push(child);
  child.stdin.on("error", () => undefined);
  void copy.pipeTo(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>).catch(() => undefined);
  return { stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array> };
};

async function pack(places: Places, over?: string): Promise<{ packed: Packed | string; bytes: Uint8Array }> {
  const parts: Uint8Array[] = [];
  const packed = await packInParts(packBox, "dog-a", async (index, part) => { parts[index] = new Uint8Array(part); }, { partBytes: 65_536 }, places, over);
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return { packed, bytes };
}

async function wholeCopy(places: Places): Promise<{ sha256: string; bytes: Uint8Array }> {
  const { packed, bytes } = await pack(places);
  if (typeof packed === "string") throw new Error(packed);
  expect(bash(adoptListScript("dog-a", packed.sha256, places)).trim()).toBe("adopted");
  return { sha256: packed.sha256, bytes };
}

async function changesCopy(places: Places, over: string): Promise<{ sha256: string; bytes: Uint8Array }> {
  const { packed, bytes } = await pack(places, over);
  if (typeof packed === "string") throw new Error(packed);
  return { sha256: packed.sha256, bytes };
}

function tree(root: string, skip = new Set(["./chromium/Default/Cache"])): string[] {
  const lines: string[] = [];
  const walk = (at: string, name: string): void => {
    const seen = lstatSync(at);
    if (seen.isSymbolicLink()) { lines.push(`${name} -> ${readlinkSync(at)}`); return; }
    if (seen.isDirectory()) {
      lines.push(`${name}/ ${(seen.mode & 0o777).toString(8)}`);
      for (const child of (readdirSync(at) as string[]).sort()) if (!skip.has(`${name}/${child}`)) walk(join(at, child), `${name}/${child}`);
      return;
    }
    lines.push(`${name} ${(seen.mode & 0o777).toString(8)} ${Math.floor(seen.mtimeMs / 1000)} ${sha(readFileSync(at))}`);
  };
  walk(root, ".");
  return lines;
}

async function broughtBack(places: Places, whole: { sha256: string; bytes: Uint8Array }, changes?: { sha256: string; bytes: Uint8Array }): Promise<true | string> {
  rmSync(join(places.back.profiles, "dog-a"), { recursive: true, force: true });
  const me = { uid: idOf("-u"), gid: idOf("-g") };
  return unpackFromStream(unpackBox, "dog-a", me, stream(whole.bytes), whole.sha256, 60_000, places.back, changes ? { open: async () => stream(changes.bytes), sha256: changes.sha256 } : undefined);
}

const names = (packed: Uint8Array, root: string): string[] => {
  const file = join(root, `listed-${randomBytes(4).toString("hex")}.tgz`);
  writeFileSync(file, packed);
  return (execFileSync("tar", ["-tzf", file], { encoding: "utf8" }) as string).split("\n").filter((line) => line && !line.endsWith("/")).sort();
};

describe.runIf(listing)("a whole copy and the changes since it, packed and unpacked for real", () => {
  it("brings back exactly the home that is there: edits, old dates, moves, links, deletions and a file that became a folder", async () => {
    const places = place();
    const home = join(places.profiles, "dog-a", "home");
    for (const dir of ["keep/sub", "olddir/in", "gone/x", "pkg", "Cache"]) mkdirSync(join(home, dir), { recursive: true });
    for (const n of [1, 2, 3, 4, 5, 6]) writeFileSync(join(home, "keep", `f${n}.txt`), `f${n}`);
    writeFileSync(join(home, "keep", "sub", "s.txt"), "sub");
    writeFileSync(join(home, "olddir", "in", "o.txt"), "o");
    writeFileSync(join(home, "gone", "x", "g.txt"), "g");
    writeFileSync(join(home, "kind"), "a plain file");
    writeFileSync(join(home, "Cache", "page"), "a person's own file");
    const browserCache = join(places.profiles, "dog-a", "chromium", "Default", "Cache");
    mkdirSync(browserCache, { recursive: true });
    writeFileSync(join(browserCache, "page"), "left out");
    writeFileSync(join(home, "big.bin"), randomBytes(600_000));
    mkdirSync(join(places.root, "outside", "moved", "in"), { recursive: true });
    writeFileSync(join(places.root, "outside", "moved", "in", "m.txt"), "m");
    const long = new Date("1985-10-26T08:15:00Z");
    await pause(LIST_EARLIER_S * 1000 + 1_200);
    const whole = await wholeCopy(places);
    expect(await broughtBack(places, whole)).toBe(true);
    expect(tree(join(places.back.profiles, "dog-a"))).toEqual(tree(join(places.profiles, "dog-a")));

    writeFileSync(join(home, "keep", "oldstamp.txt"), "new with an old date");
    utimesSync(join(home, "keep", "oldstamp.txt"), long, long);
    writeFileSync(join(home, "keep", "f1.txt"), "F1");
    utimesSync(join(home, "keep", "f1.txt"), long, long);
    renameSync(join(home, "keep", "f3.txt"), join(home, "keep", "sub", "f3-moved.txt"));
    linkSync(join(home, "keep", "f4.txt"), join(home, "keep", "sub", "f4-link.txt"));
    renameSync(join(home, "olddir"), join(home, "renamed-dir"));
    renameSync(join(places.root, "outside", "moved"), join(home, "pkg", "moved-in"));
    rmSync(join(home, "gone"), { recursive: true });
    rmSync(join(home, "kind"));
    mkdirSync(join(home, "kind"));
    writeFileSync(join(home, "kind", "k.txt"), "k");
    rmSync(join(home, "keep", "sub", "s.txt"));
    symlinkSync("../f5.txt", join(home, "keep", "sub", "s.txt"));
    mkdirSync(join(home, "pkg", "node_modules", "a"), { recursive: true });
    writeFileSync(join(home, "pkg", "node_modules", "a", "index.js"), "module");
    utimesSync(join(home, "pkg", "node_modules", "a", "index.js"), long, long);
    chmodSync(join(home, "keep", "f6.txt"), 0o600);
    writeFileSync(join(home, "Cache", "page"), "edited");
    writeFileSync(join(browserCache, "page"), "still left out");

    const changes = await changesCopy(places, whole.sha256);
    expect(changes.bytes.length).toBeLessThan(whole.bytes.length / 20);
    expect(names(changes.bytes, places.root)).not.toContain("dog-a/home/big.bin");
    expect(names(changes.bytes, places.root)).not.toContain("dog-a/home/keep/f2.txt");
    expect(await broughtBack(places, whole, changes)).toBe(true);
    expect(tree(join(places.back.profiles, "dog-a"))).toEqual(tree(join(places.profiles, "dog-a")));
    expect(existsSync(join(places.back.profiles, "dog-a", "home", "gone"))).toBe(false);
    expect(readFileSync(join(places.back.profiles, "dog-a", "home", "Cache", "page"), "utf8")).toBe("edited");
    expect(existsSync(join(places.back.profiles, "dog-a", "chromium", "Default", "Cache"))).toBe(false);
    expect(readdirSync(places.back.profiles)).toEqual(["dog-a"]);
    expect(existsSync(places.back.runs) ? readdirSync(places.back.runs) : []).toEqual([]);

    writeFileSync(join(home, "later.txt"), "a second round");
    rmSync(join(home, "keep", "oldstamp.txt"));
    const second = await changesCopy(places, whole.sha256);
    expect(await broughtBack(places, whole, second)).toBe(true);
    expect(tree(join(places.back.profiles, "dog-a"))).toEqual(tree(join(places.profiles, "dog-a")));
  }, 60_000);

  it("sends again a file written in the two seconds before the whole copy began, and not an older one", async () => {
    const places = place();
    const home = join(places.profiles, "dog-a", "home");
    writeFileSync(join(home, "settled.txt"), "written well before");
    await pause(LIST_EARLIER_S * 1000 + 1_200);
    writeFileSync(join(home, "just-before.txt"), "written right before the copy");
    const whole = await wholeCopy(places);
    const changes = await changesCopy(places, whole.sha256);
    expect(names(changes.bytes, places.root)).toEqual(["dog-a/home/just-before.txt"]);
  }, 30_000);

  it("packs changes only over the whole copy the box's list was made with", async () => {
    const places = place();
    writeFileSync(join(places.profiles, "dog-a", "home", "notes.txt"), "kept");
    expect((await pack(places, A)).packed).toBe(NO_LIST);
    const whole = await wholeCopy(places);
    expect((await pack(places, B)).packed).toBe(NO_LIST);
    expect(typeof (await pack(places, whole.sha256)).packed).toBe("object");
    expect(readdirSync(join(places.lists, "dog-a")).sort()).toEqual(["base.snar", "over"]);
    expect(readFileSync(join(places.lists, "dog-a", "over"), "utf8")).toBe(`${whole.sha256} ${SAVE_RULES}`);
    writeFileSync(join(places.lists, "dog-a", "over"), whole.sha256);
    expect((await pack(places, whole.sha256)).packed).toBe(NO_LIST);
    writeFileSync(join(places.lists, "dog-a", "over"), `${whole.sha256} ${SAVE_RULES}`);
    expect(readdirSync(places.runs)).toEqual([]);
    writeFileSync(join(places.profiles, "dog-a", "home", "notes.txt"), "kept, then edited");
    const again = await pack(places);
    expect(typeof again.packed).toBe("object");
    expect((again.packed as Packed).sha256).not.toBe(whole.sha256);
    expect((await pack(places, whole.sha256)).packed).not.toBe(NO_LIST);
    expect(bash(adoptListScript("dog-a", (again.packed as Packed).sha256, places)).trim()).toBe("adopted");
    expect((await pack(places, whole.sha256)).packed).toBe(NO_LIST);
  }, 30_000);

  it("keeps no list it cannot read, so the next save is a whole copy", async () => {
    const places = place();
    mkdirSync(join(places.lists, "dog-a"), { recursive: true });
    expect(bash(adoptListScript("dog-a", A, places)).trim()).toBe("none");
    mkdirSync(join(places.lists, "dog-a"), { recursive: true });
    writeFileSync(join(places.lists, "dog-a", "next.snar"), "not a list\n123\u0000456\u0000");
    expect(bash(adoptListScript("dog-a", A, places)).trim()).toBe("none");
    expect(existsSync(join(places.lists, "dog-a"))).toBe(false);
    mkdirSync(join(places.lists, "dog-a"), { recursive: true });
    writeFileSync(join(places.lists, "dog-a", "next.snar"), "GNU tar-1.35-2\nsoon\u0000456\u0000");
    expect(bash(adoptListScript("dog-a", A, places)).trim()).toBe("none");
  });

  it("refuses changes that arrive damaged, or with no whole copy waiting, and puts no home in place", async () => {
    const places = place();
    const home = join(places.profiles, "dog-a", "home");
    writeFileSync(join(home, "notes.txt"), "kept");
    const whole = await wholeCopy(places);
    writeFileSync(join(home, "more.txt"), "more");
    const changes = await changesCopy(places, whole.sha256);
    expect(await broughtBack(places, whole, { sha256: B, bytes: changes.bytes })).toBe("changes checksum: what arrived differs from the saved copy");
    expect(existsSync(join(places.back.profiles, "dog-a"))).toBe(false);
    expect(readdirSync(places.back.profiles)).toEqual([]);
    const cut = changes.bytes.subarray(0, Math.floor(changes.bytes.length / 2));
    expect(await broughtBack(places, whole, { sha256: sha(cut), bytes: cut })).toMatch(/^changes unreadable: tar exit/);
    expect(readdirSync(places.back.profiles)).toEqual([]);
    const me = { uid: idOf("-u"), gid: idOf("-g") };
    const alone = execFileSync("bash", ["-c", applyChangesScript("dog-a", me, changes.sha256, places.back)], { input: changes.bytes, encoding: "utf8" }) as string;
    expect(alone.trim()).toBe("refused the whole copy was not waiting for its changes");
    expect(readdirSync(places.back.profiles)).toEqual([]);
  }, 30_000);

  it("stays exact through forty rounds of random work on a home", async () => {
    const places = place();
    const home = join(places.profiles, "dog-a", "home");
    let seed = 20261219;
    const next = (below: number): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % below; };
    const dirs = (): string[] => {
      const found: string[] = [home];
      for (let at = 0; at < found.length; at += 1) for (const name of readdirSync(found[at]!) as string[]) { const path = join(found[at]!, name); if (lstatSync(path).isDirectory()) found.push(path); }
      return found;
    };
    const files = (): string[] => dirs().flatMap((dir) => (readdirSync(dir) as string[]).map((name) => join(dir, name)).filter((path) => lstatSync(path).isFile()));
    const pick = <T,>(from: T[]): T => from[next(from.length)]!;
    let made = 0;
    const work = (): void => {
      const kind = next(8);
      const all = files();
      if (kind === 0 || all.length < 3) { made += 1; writeFileSync(join(pick(dirs()), `file-${made}.txt`), `made ${made}`); return; }
      if (kind === 1) { made += 1; mkdirSync(join(pick(dirs()), `dir-${made}`)); return; }
      if (kind === 2) { writeFileSync(pick(all), `edited ${made} ${next(1_000)}`); return; }
      if (kind === 3) { rmSync(pick(all)); return; }
      if (kind === 4) { made += 1; renameSync(pick(all), join(pick(dirs()), `moved-${made}.txt`)); return; }
      if (kind === 5) { const old = new Date(Date.UTC(1990 + next(20), next(12), 1 + next(27))); const file = pick(all); writeFileSync(file, `old dated ${next(1_000)}`); utimesSync(file, old, old); return; }
      if (kind === 6) { const moving = dirs().filter((dir) => dir !== home); if (moving.length) { const dir = pick(moving); const to = dirs().filter((other) => !other.startsWith(dir)); made += 1; renameSync(dir, join(pick(to), `dir-moved-${made}`)); } return; }
      const going = dirs().filter((dir) => dir !== home);
      if (going.length) rmSync(pick(going), { recursive: true });
    };
    for (let n = 0; n < 12; n += 1) work();
    let whole = await wholeCopy(places);
    for (let round = 1; round <= 40; round += 1) {
      for (let n = 0; n < 1 + next(6); n += 1) work();
      if (round % 13 === 0) whole = await wholeCopy(places);
      const changes = await changesCopy(places, whole.sha256);
      expect(await broughtBack(places, whole, changes), `round ${round}`).toBe(true);
      expect(tree(join(places.back.profiles, "dog-a")), `round ${round}`).toEqual(tree(join(places.profiles, "dog-a")));
    }
  }, 180_000);
});
