import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { KEEP_DAYS, HEAVY_DOG_PROMOTE_BYTES, HEAVY_DOG_SAVE_BYTES, HEAVY_DOG_SAVE_EVERY_MS, changedDogs, changedScript, dailyKey, diskNote, foundStoppedLine, heavyDogNoticeLine, holdScript, journalKey, keepDailyCopy, keptLine, notSavedLine, oldestSavedFirst, olderThanKept, restartPutOffLine, restoredLine, roundLine, saveDueForRound, writeJournal, madeRoomLine, noRoomLine, restScript, rested, DISK_REPORT_SCRIPT, diskReportLine, countSendTries, SEND_MEMORY_MS } from "../src/box-keeping";
import { profileKey } from "../src/box-routes";
import { memoryBucket, workerStreams } from "./memory-bucket";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workFolderHash(logicalPath: string): string {
  return createHash("sha256").update(logicalPath, "utf8").digest("hex");
}

function statStamp(fullPath: string): string {
  const st = lstatSync(fullPath, { bigint: true });
  return [st.dev, st.ino, st.size, st.mode, st.mtimeNs, st.ctimeNs].join(":");
}

function writeCheckedWorkFolder(
  placeDir: string,
  logicalPath: string,
  opts: { aliases?: Array<{ name: string; target: string }>; uri?: string; guest?: string } = {},
): { wfDir: string; hostPath: string } {
  const rel = logicalPath.replace(/^\/data\//, "");
  const hostPath = join(placeDir, "data", rel);
  const wfDir = join(placeDir, "engine-upper", "work-folders", workFolderHash(logicalPath));
  mkdirSync(wfDir, { recursive: true });
  const uri = opts.uri ?? `https://home.example/api/work-folders/v1/dog-a/${workFolderHash(logicalPath)}`;
  const guest = opts.guest ?? "cmp_test";
  writeFileSync(
    join(wfDir, "grant.json"),
    JSON.stringify({
      path: logicalPath,
      grant: { baseUrl: uri, guestId: guest, accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 60_000 },
      ...(opts.aliases ? { aliases: opts.aliases } : {}),
    }),
  );
  const aliasNames = new Set((opts.aliases ?? []).map((a) => a.name));
  const files: Array<{ entry: { path: string; kind: string }; stamp: string }> = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of (readdirSync(dir) as string[]).sort()) {
      if (!prefix && aliasNames.has(name)) continue;
      const full = join(dir, name);
      const childRel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(full, { bigint: true });
      const kind = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "file";
      files.push({ entry: { path: childRel, kind }, stamp: statStamp(full) });
      if (st.isDirectory()) walk(full, childRel);
    }
  };
  walk(hostPath, "");
  const rootSt = lstatSync(hostPath, { bigint: true });
  writeFileSync(
    join(wfDir, "checked.json"),
    JSON.stringify({ version: 1, uri, guest, revision: "1", manifest: "m1", mode: 0o700, rootId: `${rootSt.dev}:${rootSt.ino}`, files }),
  );
  return { wfDir, hostPath };
}

beforeAll(workerStreams);

const bytes = (text: string) => new TextEncoder().encode(text);

describe("keeping each dog's home on the box", () => {
  it("asks the box which dogs changed since each one's own last save, skipping caches", () => {
    const script = changedScript(["dog-a", "dog-b"], { "dog-a": 1_765_000_000_500 });
    expect(script).toContain("find '/home/dog/box/dog-a' -xdev");
    expect(script).toContain("-newermt @1765000000 -print -quit");
    expect(script).toContain("find '/home/dog/box/dog-b' -xdev");
    expect(script).toContain("-newermt @0 -print -quit");
    expect(script).toContain("-name '.cache'");
    expect(script).toContain("-name 'Code Cache'");
    expect(script).toContain("echo 'dog-b'");
  });

  it("reads back only dogs it asked about", () => {
    expect(changedDogs("dog-b\nnoise\ndog-b\n", ["dog-a", "dog-b"])).toEqual(["dog-b"]);
    expect(changedDogs("", ["dog-a"])).toEqual([]);
  });

  it("saves the dog that waited longest first, never-saved dogs before all others", () => {
    expect(oldestSavedFirst(["recent", "never", "older"], { recent: 300, older: 100 })).toEqual(["never", "older", "recent"]);
  });

  it(`keeps the newest ${KEEP_DAYS} daily copies`, () => {
    const keys = Array.from({ length: 9 }, (_, index) => `p/2026-12-0${index + 1}.tgz`);
    expect(olderThanKept(keys)).toEqual(["p/2026-12-02.tgz", "p/2026-12-01.tgz"]);
  });

  it("copies the last save of an earlier day aside before a new day's save replaces it", async () => {
    const bucket = memoryBucket();
    bucket.objects.set(profileKey("registry", "dog-a"), { bytes: bytes("tuesday home"), customMetadata: { sha256: "a".repeat(64), savedAt: "2026-12-08T23:50:00.000Z" }, uploaded: new Date("2026-12-08T23:50:00Z") });
    const kept = await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:05:00Z"));
    expect(kept).toBe(dailyKey("registry", "dog-a", "2026-12-08"));
    const copy = bucket.objects.get(kept!);
    expect(new TextDecoder().decode(copy!.bytes)).toBe("tuesday home");
    expect(copy!.customMetadata.savedAt).toBe("2026-12-08T23:50:00.000Z");
    expect(await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:15:00Z"))).toBe(undefined);
  });

  it("makes no daily copy of a save from the same day or of a dog never saved", async () => {
    const bucket = memoryBucket();
    expect(await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:05:00Z"))).toBe(undefined);
    bucket.objects.set(profileKey("registry", "dog-a"), { bytes: bytes("x"), customMetadata: { savedAt: "2026-12-09T00:01:00.000Z" }, uploaded: new Date() });
    expect(await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:05:00Z"))).toBe(undefined);
    expect([...bucket.objects.keys()]).toEqual([profileKey("registry", "dog-a")]);
  });

  it("drops daily copies beyond the kept days", async () => {
    const bucket = memoryBucket();
    for (let day = 1; day <= KEEP_DAYS; day += 1) bucket.objects.set(dailyKey("registry", "dog-a", `2026-12-0${day}`), { bytes: bytes(String(day)), customMetadata: {}, uploaded: new Date() });
    bucket.objects.set(profileKey("registry", "dog-a"), { bytes: bytes("8"), customMetadata: { savedAt: "2026-12-08T10:00:00.000Z" }, uploaded: new Date() });
    await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T10:00:00Z"));
    const days = [...bucket.objects.keys()].filter((key) => key.includes("profiles-daily")).sort();
    expect(days).toHaveLength(KEEP_DAYS);
    expect(days[0]).toBe(dailyKey("registry", "dog-a", "2026-12-02"));
    expect(days.at(-1)).toBe(dailyKey("registry", "dog-a", "2026-12-08"));
  });

  it("writes log lines that say what was saved, what failed and why, and what a stopped box lost", () => {
    expect(notSavedLine("dog-a", "files changed", "the box gave no answer within 320000 ms")).toBe("laterdog computers: [box] could not save dog-a (files changed): the box gave no answer within 320000 ms");
    expect(restoredLine("dog-a", { dog: "dog-a", savedAt: "2026-12-07T05:59:00.000Z", bytes: 12 }, "restored")).toBe("laterdog computers: [box] restored dog-a from the copy saved 2026-12-07T05:59:00.000Z (12 bytes)");
    expect(restoredLine("dog-a", undefined, "started")).toBe("laterdog computers: [box] started dog-a: no saved copy");
    expect(foundStoppedLine(3, Date.parse("2026-12-10T01:52:00Z"), [{ dog: "dog-a", savedAt: "2026-12-07T05:59:00.000Z", bytes: 1 }])).toBe("laterdog computers: [box] generation 3 had stopped without saving (last seen running 2026-12-10T01:52:00.000Z); each dog comes back from its last saved copy, and work after that copy is gone: dog-a 2026-12-07T05:59:00.000Z");
    expect(roundLine(["dog-a"], [], 900, ["dog-b"])).toBe("laterdog computers: [box] save round: 1 saved (dog-a), 0 failed, 1 left for the next round (dog-b), 900 ms");
  });
});

describe("a restart that keeps each dog's files", () => {
  it("stops and continues the programs of each dog's own user and of nobody else", () => {
    expect(holdScript([30001, 30002], true)).toBe("pkill -STOP -U 30001\npkill -STOP -U 30002\ntrue");
    expect(holdScript([30001], false)).toBe("pkill -CONT -U 30001\ntrue");
    expect(holdScript([0, -1, 1.5, Number.NaN], true)).toBe("true");
  });

  it("says how many dogs it held and saved, and why a restart was put off, with the disk's use", () => {
    expect(keptLine({ present: ["dog-a", "dog-b", "dog-c"], saved: ["dog-b"], failed: [] })).toBe("laterdog computers: [box] held 3 dogs and saved the 1 with changes since their last copy before the restart; 2 had none");
    expect(keptLine({ present: ["dog-a"], saved: ["dog-a"], failed: [] })).toBe("laterdog computers: [box] held 1 dogs and saved the 1 with changes since their last copy before the restart");
    const disk = { diskTotalBytes: 20_000_000_000, diskUsedBytes: 18_900_000_000 };
    expect(diskNote(disk)).toBe("; the box's disk holds 18.9 of 20.0 GB");
    expect(diskNote({})).toBe("");
    expect(restartPutOffLine(4, { present: ["dog-a", "dog-b"], saved: ["dog-b"], failed: ["dog-a"] }, disk)).toBe(
      "laterdog computers: [box] generation 4 keeps running and does not restart: 1 of its dogs with changes could not be saved (dog-a); the box's disk holds 18.9 of 20.0 GB; it tries again after 30 min",
    );
    expect(restartPutOffLine(4, { present: [], saved: [], failed: [], unlisted: true }, {})).toBe(
      "laterdog computers: [box] generation 4 keeps running and does not restart: the box did not say which dogs are on it, so none could be saved; it tries again after 30 min",
    );
  });
});

describe("counting failed sends of working folder files", () => {
  it("counts each dog on its own, forgets a dog that sent, and leaves a dog the time limit never started as it was", () => {
    const first = countSendTries({}, ["dog-a"], [], 1_000);
    expect(first).toEqual({ "dog-a": { tries: 1, at: 1_000 } });
    const second = countSendTries(first, ["dog-b"], ["dog-a"], 2_000);
    expect(second).toEqual({ "dog-a": { tries: 1, at: 2_000 }, "dog-b": { tries: 1, at: 2_000 } });
    expect(countSendTries(second, ["dog-b"], [], 3_000)).toEqual({ "dog-b": { tries: 2, at: 3_000 } });
  });

  it("starts a dog's count again when its last failed send is older than six hours", () => {
    const before = { "dog-a": { tries: 3, at: 1_000 } };
    expect(countSendTries(before, ["dog-a"], [], 1_000 + SEND_MEMORY_MS)).toEqual({ "dog-a": { tries: 1, at: 1_000 + SEND_MEMORY_MS } });
  });
});

describe("a resting dog's home leaving the box", () => {
  it("checks for the dog's programs, then for changes since its copy, and only then moves the home away and removes it", () => {
    const script = restScript("dog-a", 30001, Date.parse("2026-12-18T19:00:00.900Z"));
    const at = (part: string) => script.indexOf(part);
    expect(at("pgrep -U 30001")).toBeGreaterThan(0);
    expect(at("-newermt @1797620400")).toBeGreaterThan(at("pgrep -U 30001"));
    expect(at("mv '/home/dog/box/dog-a' '/home/dog/box/.leaving-dog-a'")).toBeGreaterThan(at("-newermt @1797620400"));
    expect(script).toContain("find '/var/lib/laterdog/dogs/dog-a/tmp' -mindepth 1 -delete");
    expect(script).toContain("-name '.cache'");
    expect(script.split("\n").filter((line) => line.includes("rm -rf")).every((line) => !line.includes("rm -rf '/home/dog/box/dog-a'"))).toBe(true);
  });

  it("removes nothing for a dog, user or copy time it cannot trust", () => {
    for (const script of [
      restScript("dog a'; rm -rf /", 30001, 1),
      restScript("dog-a", 0, 1),
      restScript("dog-a", 30001, 0),
      restScript("../x", 30001, 1),
      restScript("dog-a", 30001, 1, { profiles: "/tmp/../etc" }),
      restScript("dog-a", 30001, 1, { places: "/tmp'; rm -rf /" }),
    ]) expect(script).toBe("echo 'kept unknown'");
  });

  it("cleans verified-clean WorkFolders, ephemeral .laterdog mirrors, engine-upper, engine-work and tmp on rest while preserving dirty WorkFolders and unverified data", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-rest-")));
    tempRoots.push(root);
    const profiles = join(root, "profiles");
    const places = join(root, "places");
    const oldStamp = new Date(Date.now() - 3600 * 1000);
    const age = (p: string) => utimesSync(p, oldStamp, oldStamp);

    const dogCleanHome = join(profiles, "dog-clean", "home");
    const dogCleanPlace = join(places, "dog-clean");
    mkdirSync(dogCleanHome, { recursive: true });
    writeFileSync(join(dogCleanHome, "notes.txt"), "saved-in-r2");
    age(join(dogCleanHome, "notes.txt"));
    age(dogCleanHome);
    age(join(profiles, "dog-clean"));

    mkdirSync(join(dogCleanPlace, "data", "reflow", "src"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "data", "reflow", "src", "main.rs"), new Uint8Array(64 * 1024).fill(7));
    mkdirSync(join(dogCleanPlace, "data", ".laterdog", "workspaces", "dog-clean"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "data", ".laterdog", "workspaces", "dog-clean", "MEMORY.md"), new Uint8Array(16 * 1024).fill(3));
    mkdirSync(join(dogCleanPlace, "data", ".laterdog-owned-work", "visible"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "data", ".laterdog-owned-work", "visible", "todo.md"), "synced");
    symlinkSync("../../reflow", join(dogCleanPlace, "data", ".laterdog-owned-work", "visible", "reflow"));
    mkdirSync(join(dogCleanPlace, "data", ".laterdog", "providers", "claude"), { recursive: true });
    const providerTranscript = join(dogCleanPlace, "data", ".laterdog", "providers", "claude", "session.jsonl");
    writeFileSync(providerTranscript, new Uint8Array(32 * 1024).fill(5));
    age(providerTranscript);
    mkdirSync(join(dogCleanPlace, "engine-upper", "state"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "engine-upper", "state", "thread-1.json"), "[]");
    mkdirSync(join(dogCleanPlace, "data", ".laterdog", "attachments"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "data", ".laterdog", "attachments", "img.png"), new Uint8Array(8 * 1024).fill(9));
    mkdirSync(join(dogCleanPlace, "data", ".laterdog", "engine-launch", "run1"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "data", ".laterdog", "engine-launch", "run1", "mcp.json"), "{}");
    mkdirSync(join(dogCleanPlace, "data", "manual-untracked"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "data", "manual-untracked", "keep.txt"), "user-only-file");
    mkdirSync(join(dogCleanPlace, "engine-upper", "cli", "claude"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "engine-upper", "cli", "claude", "bin.js"), new Uint8Array(48 * 1024).fill(2));
    mkdirSync(join(dogCleanPlace, "engine-work", "work"), { recursive: true });
    mkdirSync(join(dogCleanPlace, "engine"), { recursive: true });
    mkdirSync(join(dogCleanPlace, "tmp"), { recursive: true });
    writeFileSync(join(dogCleanPlace, "tmp", "scratch.tmp"), "gone");

    writeCheckedWorkFolder(dogCleanPlace, "/data/reflow");
    writeCheckedWorkFolder(dogCleanPlace, "/data/.laterdog/workspaces/dog-clean");
    writeCheckedWorkFolder(dogCleanPlace, "/data/.laterdog-owned-work/visible", {
      aliases: [{ name: "reflow", target: "/data/reflow" }],
    });

    const locks = join(root, "locks");
    const cleanOut = execFileSync("bash", ["-c", restScript("dog-clean", 39998, Date.now() - 60_000, { profiles, places, locks })], { encoding: "utf8" });
    const cleanOutcome = rested(cleanOut);
    expect("goneBytes" in cleanOutcome && cleanOutcome.goneBytes).toBeGreaterThanOrEqual(160 * 1024);
    expect(existsSync(join(profiles, "dog-clean"))).toBe(false);
    expect(existsSync(join(dogCleanPlace, "data", "reflow"))).toBe(false);
    expect(existsSync(join(dogCleanPlace, "data", ".laterdog"))).toBe(false);
    expect(existsSync(join(dogCleanPlace, "data", ".laterdog-owned-work"))).toBe(false);
    expect(existsSync(join(dogCleanPlace, "engine-upper"))).toBe(false);
    expect(existsSync(join(dogCleanPlace, "engine-work"))).toBe(false);
    expect(readdirSync(join(dogCleanPlace, "tmp"))).toEqual([]);
    expect(existsSync(join(dogCleanPlace, "data", "manual-untracked", "keep.txt"))).toBe(true);

    const dogDirtyHome = join(profiles, "dog-dirty", "home");
    const dogDirtyPlace = join(places, "dog-dirty");
    mkdirSync(dogDirtyHome, { recursive: true });
    writeFileSync(join(dogDirtyHome, "notes.txt"), "saved");
    age(join(dogDirtyHome, "notes.txt"));
    age(dogDirtyHome);
    age(join(profiles, "dog-dirty"));
    mkdirSync(join(dogDirtyPlace, "data", "reflow"), { recursive: true });
    writeFileSync(join(dogDirtyPlace, "data", "reflow", "app.ts"), "v1");
    mkdirSync(join(dogDirtyPlace, "engine-upper", "cli"), { recursive: true });
    writeFileSync(join(dogDirtyPlace, "engine-upper", "cli", "claude.js"), new Uint8Array(16 * 1024).fill(1));
    mkdirSync(join(dogDirtyPlace, "engine-work"), { recursive: true });
    const { wfDir } = writeCheckedWorkFolder(dogDirtyPlace, "/data/reflow");
    writeFileSync(join(dogDirtyPlace, "data", "reflow", "app.ts"), "v2-uncommitted-edit");

    const dirtyOut = execFileSync("bash", ["-c", restScript("dog-dirty", 39997, Date.now() - 60_000, { profiles, places, locks })], { encoding: "utf8" });
    expect("goneBytes" in rested(dirtyOut)).toBe(true);
    expect(existsSync(join(dogDirtyPlace, "data", "reflow", "app.ts"))).toBe(true);
    expect(existsSync(join(wfDir, "grant.json"))).toBe(true);
    expect(existsSync(join(wfDir, "checked.json"))).toBe(true);
    expect(existsSync(join(dogDirtyPlace, "engine-upper", "cli"))).toBe(false);
    expect(existsSync(join(dogDirtyPlace, "engine-work"))).toBe(false);
  });

  it("throttles background save rounds for heavy dogs (>500 MiB) to 30 minutes and formats promotion notices above 1.5 GiB", () => {
    const now = 10_000_000;
    expect(saveDueForRound("small", now, { small: now - 10 * 60_000 }, { small: HEAVY_DOG_SAVE_BYTES - 1 })).toBe(true);
    expect(saveDueForRound("heavy-never", now, {}, { "heavy-never": HEAVY_DOG_SAVE_BYTES })).toBe(true);
    expect(saveDueForRound("heavy-recent", now, { "heavy-recent": now - 10 * 60_000 }, { "heavy-recent": HEAVY_DOG_SAVE_BYTES })).toBe(false);
    expect(saveDueForRound("heavy-due", now, { "heavy-due": now - HEAVY_DOG_SAVE_EVERY_MS }, { "heavy-due": HEAVY_DOG_SAVE_BYTES })).toBe(true);
    expect(heavyDogNoticeLine("dog-big", 2 * 1024 ** 3)).toBe(
      `laterdog computers: [box] heavy dog dog-big (2.0 GB compressed) exceeds the ${(HEAVY_DOG_PROMOTE_BYTES / 1024 ** 3).toFixed(1)} GB shared-box threshold; keep its dedicated computer or move it off the shared box`,
    );
  });

  it("reads what the box answered and takes anything unclear as kept", () => {
    expect(rested("gone 2048\n")).toEqual({ goneBytes: 2048 * 1024 });
    expect(rested("kept working\n")).toEqual({ kept: "working" });
    expect(rested("kept changed\n")).toEqual({ kept: "changed" });
    expect(rested("")).toEqual({ kept: "unknown" });
    expect(rested("mv: cannot move\n")).toEqual({ kept: "unknown" });
  });

  it("says what left and what the disk holds, or why nothing could leave", () => {
    const disk = { diskTotalBytes: 20 * 1024 ** 3, diskUsedBytes: 16 * 1024 ** 3 };
    expect(madeRoomLine([{ dog: "dog-a", bytes: 3 * 1024 ** 3, savedAt: "2026-12-18T19:00:00.000Z" }, { dog: "dog-b", bytes: 1024 ** 3, savedAt: "2026-12-18T18:00:00.000Z" }], disk)).toBe(
      "laterdog computers: [box] made room: took the homes of 2 resting dogs off the box (4.0 GB); the box's disk now holds 12.0 of 20.0 GB; each comes back from its saved copy at its next use: dog-a 2026-12-18T19:00:00.000Z, dog-b 2026-12-18T18:00:00.000Z",
    );
    expect(noRoomLine({ "in use": 2, changed: 1, working: 0 }, disk)).toBe("laterdog computers: [box] the box's disk holds 16.0 of 20.0 GB and no dog's home can leave it (2 in use, 1 changed)");
  });
});

describe("the box journal", () => {
  it("files each event under its day, time, kind and dog so one listing reads a dog's history", async () => {
    const bucket = memoryBucket();
    const event = { at: "2026-12-10T18:15:31.000Z", kind: "found-stopped" as const, line: "generation 3 had stopped" };
    expect(journalKey("registry", event)).toBe("box/registry/journal/2026-12-10/2026-12-10T18:15:31.000Z-found-stopped.json");
    await writeJournal(bucket, "registry", { ...event, kind: "saved", dog: "dog-a" });
    const [key] = bucket.objects.keys();
    expect(key).toBe("box/registry/journal/2026-12-10/2026-12-10T18:15:31.000Z-saved-dog-a.json");
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get(key)!.bytes))).toEqual({ ...event, kind: "saved", dog: "dog-a" });
  });
});

describe("the disk report", () => {
  it("names the system folders, each dog's place and home, the biggest folders and deleted files still held open, leaving out anything under 50 MB", () => {
    const out = "# system\n2400000 /usr\n300000 /var/cache\n10 /tmp\n# dogs\n9000000 /var/lib/laterdog/dogs/aaa\n1200000 /home/dog/box/aaa\n# folders\n5000000 /var/lib/laterdog/dogs/aaa/data/proj/node_modules\n# held\n3\n";
    expect(diskReportLine(out)).toBe("laterdog computers: [box] where the disk goes: system /usr 2.3 GB, /var/cache 293 MB; dogs dog-place aaa 8.6 GB, dog-home aaa 1.1 GB; biggest folders dog-place aaa/data/proj/node_modules 4.8 GB; 3 deleted files still held open");
    expect(diskReportLine("")).toBe("laterdog computers: [box] where the disk goes: system -; dogs -; biggest folders -; 0 deleted files still held open");
  });

  it("is a script bash can parse", () => {
    expect(DISK_REPORT_SCRIPT).toContain("du -sxk /var/lib/laterdog/dogs/*");
  });
});
