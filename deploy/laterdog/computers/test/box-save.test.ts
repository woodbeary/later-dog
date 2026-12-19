import { afterEach, describe, expect, it } from "vitest";
import { PACK_EXCLUDES as BOX_PROGRAM_EXCLUDES } from "../container/box-pack.mjs";
import { PACK_COMPRESSION, PACK_EXCLUDES, PACK_LIMIT_MS, SAVE_RUNS, beginPackScript, clearPackScript, packFile, packOnBox, packStateScript, readPack, type BoxShell, type PackPlaces } from "../src/box-save";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync, spawn } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

const made: string[] = [];
const started: Array<{ pid: number; kill: (signal: string) => void }> = [];

function place(): PackPlaces & { root: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-save-")));
  made.push(root);
  const profiles = join(root, "profiles");
  const runs = join(root, "runs");
  mkdirSync(join(profiles, "dog-a", "home", "Cache"), { recursive: true });
  writeFileSync(join(profiles, "dog-a", "home", "notes.txt"), "kept");
  writeFileSync(join(profiles, "dog-a", "home", "Cache", "page"), "left out");
  return { root, profiles, runs };
}

const bash = (script: string): string => execFileSync("bash", ["-c", script], { encoding: "utf8" });
const realShell: BoxShell = async (script) => bash(script);
const alive = (pid: number): boolean => { try { execFileSync("kill", ["-0", String(pid)], { stdio: "ignore" }); return true; } catch { return false; } };
const quick = { pollMs: 50, wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 50))) };

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(check()).toBe(true);
}

afterEach(() => {
  for (const child of started.splice(0)) if (alive(child.pid)) child.kill("SIGKILL");
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the computers service packing a dog's home on the box", () => {
  it("packs the home with the box's own tools and gives the copy's size and checksum", async () => {
    const places = place();
    const packed = await packOnBox(realShell, "dog-a", quick, places);
    if (typeof packed === "string") throw new Error(packed);
    const file = packFile("dog-a", places);
    expect(packed).toEqual({ state: "packed", changed: false, bytes: statSync(file).size, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") });
    const listed = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
    expect(listed).toContain("dog-a/home/notes.txt");
    expect(listed).not.toContain("Cache");
    expect(statSync(join(places.runs, "dog-a")).mode & 0o077).toBe(0);
  });

  it("compresses lightly and has no time cap of its own on the box, so the only limit is the one the service keeps", () => {
    const script = beginPackScript("dog-a");
    expect(script).toContain(`--use-compress-program='${PACK_COMPRESSION}'`);
    expect(PACK_COMPRESSION).toBe("gzip -1");
    expect(script).not.toMatch(/timeout|-czf/);
    expect(script).toContain(`-C '/home/dog/box' 'dog-a'`);
    expect(packFile("dog-a")).toBe(`${SAVE_RUNS}/dog-a/home.tgz`);
    expect(PACK_LIMIT_MS).toBe(12 * 60_000);
  });

  it("leaves out what the box program's own pack leaves out", () => {
    expect(PACK_EXCLUDES.map((pattern) => `--exclude=${pattern}`)).toEqual(BOX_PROGRAM_EXCLUDES);
  });

  it("says a dog has no home only when the folder is missing, and starts nothing", async () => {
    const places = place();
    expect(await packOnBox(realShell, "dog-b", quick, places)).toBe("this dog has no home on the box");
    expect(existsSync(join(places.runs, "dog-b"))).toBe(false);
  });

  it("stops a pack an earlier save left running and removes its copy before the next one begins", async () => {
    const places = place();
    const left = join(places.runs, "dog-old");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "home.tgz"), "half a copy");
    writeFileSync(join(left, "pack.sh"), `echo $$ > '${left}/pid'\nsleep 60\n`);
    const child = spawn("bash", [join(left, "pack.sh")], { stdio: "ignore" });
    started.push(child);
    await until(() => existsSync(join(left, "pid")));
    const pid = Number(readFileSync(join(left, "pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    expect(bash(beginPackScript("dog-a", places)).trim()).toBe("started");
    await until(() => !alive(pid));
    expect(readdirSync(places.runs)).toEqual(["dog-a"]);
  });

  it("never stops a program that only carries the number an old pack once had", async () => {
    const places = place();
    const left = join(places.runs, "dog-old");
    mkdirSync(left, { recursive: true });
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    started.push(bystander);
    writeFileSync(join(left, "pid"), String(bystander.pid));
    expect(bash(clearPackScript(places)).trim()).toBe("cleared");
    expect(readdirSync(places.runs)).toEqual([]);
    expect(alive(bystander.pid)).toBe(true);
  });

  it("refuses a dog name it cannot trust without touching the box", () => {
    expect(beginPackScript("../etc")).toBe("echo refused");
    expect(packStateScript("a b")).toBe("echo gone");
  });

  it("reads what the box said: packing, packed, changed while read, or failed with the pack tool's last warning", () => {
    const sum = "a".repeat(64);
    expect(readPack("packing\n")).toEqual({ state: "packing" });
    expect(readPack(`rc 0\nbytes 42\nsum ${sum}\nsaid \n`)).toEqual({ state: "packed", bytes: 42, sha256: sum, changed: false });
    expect(readPack(`rc 1\nbytes 42\nsum ${sum}\nsaid tar: dog-a/home/app.log: file changed as we read it\n`)).toEqual({ state: "packed", bytes: 42, sha256: sum, changed: true });
    expect(readPack("rc 2\nbytes 7\nsum \nsaid tar: dog-a/home/locked: Cannot open: Permission denied\n")).toEqual({ state: "failed", reason: "tar exit 2: tar: dog-a/home/locked: Cannot open: Permission denied" });
    expect(readPack("rc 137\nbytes \nsum \nsaid \n")).toEqual({ state: "failed", reason: "tar exit 137" });
    expect(readPack(`rc 0\nbytes 0\nsum ${sum}\nsaid \n`)).toEqual({ state: "failed", reason: "the packed copy could not be read" });
    expect(readPack("rc 0\nbytes 42\nsum short\nsaid \n")).toEqual({ state: "failed", reason: "the packed copy could not be read" });
    expect(readPack("gone\n")).toEqual({ state: "failed", reason: "the pack stopped without a result" });
    const long = readPack(`rc 2\nbytes 1\nsum \nsaid tar: ${"d/".repeat(200)}file: Cannot open: Permission denied\n`);
    expect(long).toMatchObject({ state: "failed", reason: expect.stringMatching(/^tar exit 2: .{100}$/) });
  });

  it("waits through a long pack, looking again each time, for as long as the service allows", async () => {
    const sum = "b".repeat(64);
    const asked: string[] = [];
    const waits: number[] = [];
    let looks = 0;
    const sh: BoxShell = async (script) => {
      asked.push(script);
      if (script === beginPackScript("dog-a")) return "started\n";
      looks += 1;
      if (looks === 2) return undefined;
      return looks < 40 ? "packing\n" : `rc 0\nbytes 9000000000\nsum ${sum}\nsaid \n`;
    };
    let clock = 0;
    const packed = await packOnBox(sh, "dog-a", { wait: async (ms) => { waits.push(ms); clock += ms; }, now: () => clock });
    expect(packed).toEqual({ state: "packed", bytes: 9_000_000_000, sha256: sum, changed: false });
    expect(waits.slice(0, 7)).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(clock).toBeGreaterThan(180_000);
    expect(asked.filter((script) => script === packStateScript("dog-a"))).toHaveLength(40);
    expect(asked).not.toContain(clearPackScript());
  });

  it("stops a pack that outlasts the service's limit, clears it off the box and says so", async () => {
    const asked: string[] = [];
    const sh: BoxShell = async (script) => { asked.push(script); return script === beginPackScript("dog-a") ? "started\n" : "packing\n"; };
    let clock = 0;
    expect(await packOnBox(sh, "dog-a", { wait: async (ms) => { clock += ms; }, now: () => clock })).toBe("this dog's home could not be packed: the pack was stopped after 12 min");
    expect(asked.at(-1)).toBe(clearPackScript());
    expect(clock).toBeGreaterThanOrEqual(PACK_LIMIT_MS);
  });

  it("gives the pack tool's failure as the reason, clears the box, and names a box that did not start the pack", async () => {
    const asked: string[] = [];
    const failing: BoxShell = async (script) => { asked.push(script); return script === beginPackScript("dog-a") ? "started\n" : "rc 2\nbytes 3\nsum \nsaid tar: dog-a/home/locked: Cannot open: Permission denied\n"; };
    expect(await packOnBox(failing, "dog-a", { wait: async () => undefined })).toBe("this dog's home could not be packed: tar exit 2: tar: dog-a/home/locked: Cannot open: Permission denied");
    expect(asked.at(-1)).toBe(clearPackScript());
    expect(await packOnBox(async () => undefined, "dog-a", { wait: async () => undefined })).toBe("the box did not start the pack");
    expect(await packOnBox(async () => "refused\n", "dog-a", { wait: async () => undefined })).toBe("the box did not start the pack (refused)");
  });
});
