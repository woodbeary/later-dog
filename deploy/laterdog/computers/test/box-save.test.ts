import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { packExcludes as boxProgramExcludes } from "../container/box-pack.mjs";
import { dogPackExcludes } from "../src/box-disposable";
import { PACK_COMPRESSION, PACK_LIMIT_MS, PARTS_AT_ONCE, PART_BYTES, SAVE_RUNS, beginPackScript, clearPackScript, packInParts, packProgram, packStateScript, readPack, type BoxShell, type PackBox, type PackPlaces, type PackRun } from "../src/box-save";
import { workerStreams } from "./memory-bucket";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const streamModule = "node:stream";
const { execFileSync, spawn } = await import(childProcessModule);
const { createHash, randomBytes } = await import(cryptoModule);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { Readable } = await import(streamModule);

beforeAll(workerStreams);

const made: string[] = [];
const started: Array<{ pid: number; kill: (signal: string) => void }> = [];

function place(): PackPlaces & { root: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-save-")));
  made.push(root);
  const profiles = join(root, "profiles");
  const runs = join(root, "runs");
  mkdirSync(join(profiles, "dog-a", "home", "Cache"), { recursive: true });
  mkdirSync(join(profiles, "dog-a", "chromium", "Default", "Cache"), { recursive: true });
  writeFileSync(join(profiles, "dog-a", "chromium", "Default", "Cache", "page"), "left out");
  writeFileSync(join(profiles, "dog-a", "home", "notes.txt"), "kept");
  writeFileSync(join(profiles, "dog-a", "home", "Cache", "page"), "a person's own file");
  return { root, profiles, runs, lists: join(root, "lists") };
}

const bash = (script: string): string => execFileSync("bash", ["-c", script], { encoding: "utf8" });
const realShell: BoxShell = async (script) => bash(script);
const alive = (pid: number): boolean => { try { execFileSync("kill", ["-0", String(pid)], { stdio: "ignore" }); return true; } catch { return false; } };

function realRun(argv: string[]): Promise<PackRun> {
  const child = spawn(argv[0]!.replace(/^\/bin\//, ""), argv.slice(1), { stdio: ["ignore", "pipe", "ignore"] });
  started.push(child);
  const exitCode = new Promise<number>((resolve) => child.on("close", (code: number | null) => resolve(code ?? -1)));
  return Promise.resolve({ stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>, exitCode });
}

const realBox: PackBox = { sh: realShell, run: realRun };
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const text = (words: string): ReadableStream<Uint8Array> => new Blob([words]).stream() as ReadableStream<Uint8Array>;

function gathered(): { parts: Uint8Array[]; sink: (index: number, part: Uint8Array) => Promise<void>; whole: () => Uint8Array } {
  const parts: Uint8Array[] = [];
  return {
    parts,
    sink: async (index, part) => { parts[index] = new Uint8Array(part); },
    whole: () => { const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; },
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(check()).toBe(true);
}

function scripted(replies: { begin?: string; state?: string; stdout?: ReadableStream<Uint8Array> | null; exitCode?: Promise<number> }): { box: PackBox; asked: string[]; ran: string[][] } {
  const asked: string[] = [];
  const ran: string[][] = [];
  return {
    asked,
    ran,
    box: {
      sh: async (script) => {
        asked.push(script);
        if (script === beginPackScript("dog-a")) return replies.begin ?? "started\n";
        if (script === packStateScript("dog-a")) return replies.state;
        return script === clearPackScript() ? "cleared\n" : undefined;
      },
      run: async (argv) => { ran.push(argv); return { stdout: replies.stdout === undefined ? text("packed") : replies.stdout, exitCode: replies.exitCode ?? Promise.resolve(0) }; },
    },
  };
}

afterEach(() => {
  for (const child of started.splice(0)) if (child.pid && alive(child.pid)) child.kill("SIGKILL");
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the computers service packing a dog's home on the box", () => {
  it("streams the packed home off the box in parts, with the size and the checksum the box worked out, and leaves nothing on the box", async () => {
    const places = place();
    writeFileSync(join(places.profiles, "dog-a", "home", "big.bin"), randomBytes(300_000));
    const got = gathered();
    const packed = await packInParts(realBox, "dog-a", got.sink, { partBytes: 65_536 }, places);
    if (typeof packed === "string") throw new Error(packed);
    const whole = got.whole();
    expect(packed).toEqual({ bytes: whole.length, sha256: sha(whole), changed: false });
    expect(got.parts.length).toBeGreaterThan(3);
    expect(got.parts.slice(0, -1).every((part) => part.length === 65_536)).toBe(true);
    expect(got.parts.at(-1)!.length).toBeLessThanOrEqual(65_536);
    const copy = join(places.root, "copy.tgz");
    writeFileSync(copy, whole);
    const listed = execFileSync("tar", ["-tzf", copy], { encoding: "utf8" });
    expect(listed).toContain("dog-a/home/notes.txt");
    expect(listed).toContain("dog-a/home/big.bin");
    expect(listed).toContain("dog-a/home/Cache/page");
    expect(listed).not.toContain("chromium/Default/Cache/page");
    expect(readdirSync(places.runs)).toEqual([]);
  });

  it("never writes the packed copy to the box's disk: the only things it keeps there while it packs are a few short notes", async () => {
    const places = place();
    writeFileSync(join(places.profiles, "dog-a", "home", "big.bin"), randomBytes(400_000));
    expect(bash(beginPackScript("dog-a", places)).trim()).toBe("started");
    const run = join(places.runs, "dog-a");
    expect(statSync(run).mode & 0o077).toBe(0);
    const child = await realRun(["/bin/bash", packProgram("dog-a", places)]);
    const whole = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    expect(await child.exitCode).toBe(0);
    expect(whole.length).toBeGreaterThan(400_000);
    const kept = readdirSync(run).filter((name: string) => statSync(join(run, name)).isFile()).map((name: string) => [name, statSync(join(run, name)).size] as const);
    expect(kept.map(([name]: readonly [string, number]) => name).sort()).toEqual(["err", "pack.sh", "pid", "rc", "sum"]);
    expect(kept.filter(([name]: readonly [string, number]) => name !== "pack.sh").every(([, size]: readonly [string, number]) => size < 200)).toBe(true);
    expect(readPack(bash(packStateScript("dog-a", places)))).toEqual({ state: "packed", sha256: sha(whole), changed: false });
  });

  it("compresses lightly and has no time cap of its own on the box, so the only limit is the one the service keeps", () => {
    const script = beginPackScript("dog-a");
    expect(script).toContain(`--use-compress-program='${PACK_COMPRESSION}'`);
    expect(PACK_COMPRESSION).toBe("gzip -1");
    expect(script).not.toMatch(/timeout|-czf|home\.tgz/);
    expect(script).toContain("tar -cf - ");
    expect(script).toContain(`-C '/home/dog/box' 'dog-a'`);
    expect(packProgram("dog-a")).toBe(`${SAVE_RUNS}/dog-a/pack.sh`);
    expect(PACK_LIMIT_MS).toBe(30 * 60_000);
    expect(PART_BYTES).toBe(8 * 1024 * 1024);
    expect(PARTS_AT_ONCE).toBe(3);
  });

  it("leaves out what the box program's own pack leaves out, including package and build caches while keeping source and installed packages", async () => {
    expect(dogPackExcludes("dog-a").map((pattern) => `--exclude=${pattern}`)).toEqual(boxProgramExcludes("dog-a"));
    const places = place();
    mkdirSync(join(places.profiles, "dog-a", "home", ".local", "share", "pnpm", "store", "v10"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", ".npm", "_cacache"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "app", ".next", "cache"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "app", "node_modules", ".cache"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "app", "node_modules", ".vite"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "app", "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "crate", "target", "debug", "incremental"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "crate", "target", "release"), { recursive: true });
    mkdirSync(join(places.profiles, "dog-a", "home", "py", "__pycache__"), { recursive: true });
    writeFileSync(join(places.profiles, "dog-a", "home", ".local", "share", "pnpm", "store", "v10", "blob"), "skip-store");
    writeFileSync(join(places.profiles, "dog-a", "home", ".npm", "_cacache", "blob"), "skip-npm");
    writeFileSync(join(places.profiles, "dog-a", "home", "app", ".next", "cache", "blob"), "skip-next-cache");
    writeFileSync(join(places.profiles, "dog-a", "home", "app", ".next", "BUILD_ID"), "keep-build-id");
    writeFileSync(join(places.profiles, "dog-a", "home", "app", "node_modules", ".cache", "blob"), "skip-nm-cache");
    writeFileSync(join(places.profiles, "dog-a", "home", "app", "node_modules", ".vite", "deps.js"), "skip-vite");
    writeFileSync(join(places.profiles, "dog-a", "home", "app", "node_modules", "pkg", "index.js"), "keep-pkg");
    writeFileSync(join(places.profiles, "dog-a", "home", "crate", "target", "debug", "incremental", "dep.o"), "skip-rust-inc");
    writeFileSync(join(places.profiles, "dog-a", "home", "crate", "target", "release", "app"), "keep-rust-bin");
    writeFileSync(join(places.profiles, "dog-a", "home", "py", "__pycache__", "mod.pyc"), "skip-pyc");
    const got = gathered();
    const packed = await packInParts(realBox, "dog-a", got.sink, { partBytes: 65_536 }, places);
    if (typeof packed === "string") throw new Error(packed);
    const copy = join(places.root, "caches.tgz");
    writeFileSync(copy, got.whole());
    const listed = execFileSync("tar", ["-tzf", copy], { encoding: "utf8" });
    expect(listed).toContain("dog-a/home/notes.txt");
    expect(listed).toContain("dog-a/home/app/.next/BUILD_ID");
    expect(listed).toContain("dog-a/home/app/node_modules/pkg/index.js");
    expect(listed).toContain("dog-a/home/crate/target/release/app");
    expect(listed).not.toContain("pnpm/store");
    expect(listed).not.toContain("_cacache");
    expect(listed).not.toContain(".next/cache");
    expect(listed).not.toContain("node_modules/.cache");
    expect(listed).not.toContain("node_modules/.vite");
    expect(listed).not.toContain("target/debug/incremental");
    expect(listed).not.toContain("__pycache__");
  });

  it("says a dog has no home only when the folder is missing, and starts nothing", async () => {
    const places = place();
    const ran: string[][] = [];
    expect(await packInParts({ sh: realShell, run: (argv) => { ran.push(argv); return realRun(argv); } }, "dog-b", gathered().sink, {}, places)).toBe("this dog has no home on the box");
    expect(existsSync(join(places.runs, "dog-b"))).toBe(false);
    expect(ran).toEqual([]);
  });

  it("stops a pack an earlier save left running and removes what it left before the next one begins", async () => {
    const places = place();
    const left = join(places.runs, "dog-old");
    mkdirSync(left, { recursive: true });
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

  it("reads how the box said the pack ended: packed, changed while read, or failed with the pack tool's last warning", () => {
    const sum = "a".repeat(64);
    expect(readPack(`rc 0\nsum ${sum}\nsaid \n`)).toEqual({ state: "packed", sha256: sum, changed: false });
    expect(readPack(`rc 1\nsum ${sum}\nsaid tar: dog-a/home/app.log: file changed as we read it\n`)).toEqual({ state: "packed", sha256: sum, changed: true });
    expect(readPack("rc 2\nsum \nsaid tar: dog-a/home/locked: Cannot open: Permission denied\n")).toEqual({ state: "failed", reason: "tar exit 2: tar: dog-a/home/locked: Cannot open: Permission denied" });
    expect(readPack("rc 137\nsum \nsaid \n")).toEqual({ state: "failed", reason: "tar exit 137" });
    expect(readPack("rc 0\nsum short\nsaid \n")).toEqual({ state: "failed", reason: "the box's checksum of the copy could not be read" });
    expect(readPack("gone\n")).toEqual({ state: "failed", reason: "the pack stopped without a result" });
    expect(readPack("")).toEqual({ state: "failed", reason: "the pack stopped without a result" });
    expect(readPack("rc \nsum \nsaid \n")).toEqual({ state: "failed", reason: "the pack ended and the box could not write down how" });
    expect(readPack("rc \nsum \nsaid tar: dog-a/home/big: Cannot read: Input/output error\n")).toEqual({ state: "failed", reason: "the pack ended and the box could not write down how: tar: dog-a/home/big: Cannot read: Input/output error" });
    const long = readPack(`rc 2\nsum \nsaid tar: ${"d/".repeat(200)}file: Cannot open: Permission denied\n`);
    expect(long).toMatchObject({ state: "failed", reason: expect.stringMatching(/^tar exit 2: .{100}$/) });
  });

  const gnuTar = /GNU tar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" })) && execFileSync("id", ["-u"], { encoding: "utf8" }).trim() !== "0";

  it.runIf(gnuTar)("gives the box's own pack tool's failure as the reason, and clears the box", async () => {
    const places = place();
    execFileSync("chmod", ["000", join(places.profiles, "dog-a", "home", "notes.txt")]);
    const asked: string[] = [];
    const reason = await packInParts({ sh: async (script) => { asked.push(script); return bash(script); }, run: realRun }, "dog-a", gathered().sink, {}, places);
    execFileSync("chmod", ["600", join(places.profiles, "dog-a", "home", "notes.txt")]);
    expect(reason).toMatch(/^this dog's home could not be packed: tar exit 2: .*notes\.txt/);
    expect(asked.at(-1)).toBe(clearPackScript(places));
    expect(readdirSync(places.runs)).toEqual([]);
  });

  it.runIf(gnuTar)("keeps the copy when a file is deleted after the pack has listed it", async () => {
    const places = place();
    const home = join(places.profiles, "dog-a", "home");
    for (const name of ["a-first.bin", "z-last.bin"]) writeFileSync(join(home, name), randomBytes(4_000_000));
    expect(bash(beginPackScript("dog-a", places)).trim()).toBe("started");
    const child = await realRun(["/bin/bash", packProgram("dog-a", places)]);
    const reader = child.stdout!.getReader();
    const chunks = [(await reader.read()).value!];
    unlinkSync(join(home, "a-first.bin"));
    unlinkSync(join(home, "z-last.bin"));
    for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
    await child.exitCode;
    const whole = new Uint8Array(await new Response(new Blob(chunks)).arrayBuffer());
    expect(readPack(bash(packStateScript("dog-a", places)))).toEqual({ state: "packed", sha256: sha(whole), changed: true });
  });

  const packWhileChanging = async (change: (home: string) => void) => {
    const places = place();
    const home = join(places.profiles, "dog-a", "home");
    mkdirSync(join(home, "z-build"));
    writeFileSync(join(home, "a-first.bin"), randomBytes(4_000_000));
    writeFileSync(join(home, "z-build", "chunk.js"), randomBytes(1_000));
    writeFileSync(join(home, "z-last.bin"), randomBytes(1_000));
    expect(bash(beginPackScript("dog-a", places)).trim()).toBe("started");
    const child = await realRun(["/bin/bash", packProgram("dog-a", places)]);
    const reader = child.stdout!.getReader();
    const chunks = [(await reader.read()).value!];
    change(home);
    for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
    await child.exitCode;
    const whole = new Uint8Array(await new Response(new Blob(chunks)).arrayBuffer());
    return { end: readPack(bash(packStateScript("dog-a", places))), sha256: sha(whole) };
  };

  it.runIf(gnuTar)("keeps the copy when files are deleted after the pack has listed them", async () => {
    const { end, sha256 } = await packWhileChanging((home) => {
      rmSync(join(home, "z-build"), { recursive: true });
      unlinkSync(join(home, "z-last.bin"));
    });
    expect(end).toEqual({ state: "packed", sha256, changed: true });
  });

  it.runIf(gnuTar)("still fails a copy in which a folder became a file, since such a copy may not restore", async () => {
    const { end } = await packWhileChanging((home) => {
      rmSync(join(home, "z-build"), { recursive: true });
      writeFileSync(join(home, "z-build"), "now a file");
    });
    expect(end).toMatchObject({ state: "failed", reason: expect.stringMatching(/^tar exit 2/) });
  });

  it("gives the pack tool's last warning as the reason when the pack fails, and clears the box", async () => {
    const failing = scripted({ stdout: text("part of a copy"), state: "rc 2\nsum \nsaid tar: dog-a/home/locked: Cannot open: Permission denied\n" });
    expect(await packInParts(failing.box, "dog-a", gathered().sink)).toBe("this dog's home could not be packed: tar exit 2: tar: dog-a/home/locked: Cannot open: Permission denied");
    expect(failing.asked.at(-1)).toBe(clearPackScript());
  });

  it("does not count a copy that was cut short: what arrived must match the checksum the box worked out", async () => {
    const whole = scripted({ state: `rc 0\nsum ${sha(new TextEncoder().encode("packed"))}\nsaid \n` });
    expect(await packInParts(whole.box, "dog-a", gathered().sink)).toEqual({ bytes: 6, sha256: sha(new TextEncoder().encode("packed")), changed: false });
    expect(whole.ran).toEqual([["/bin/bash", packProgram("dog-a")]]);
    expect(whole.asked).toEqual([beginPackScript("dog-a"), packStateScript("dog-a"), clearPackScript()]);
    const cut = scripted({ stdout: text("pack"), state: `rc 0\nsum ${sha(new TextEncoder().encode("packed"))}\nsaid \n` });
    expect(await packInParts(cut.box, "dog-a", gathered().sink)).toBe("this dog's home could not be packed: the copy that arrived differs from the one the box packed");
    expect(cut.asked.at(-1)).toBe(clearPackScript());
    const silent = scripted({ state: undefined });
    expect(await packInParts(silent.box, "dog-a", gathered().sink)).toBe("this dog's home could not be packed: the pack stopped without a result");
    const empty = scripted({ stdout: text(""), state: `rc 0\nsum ${sha(new Uint8Array(0))}\nsaid \n` });
    expect(await packInParts(empty.box, "dog-a", gathered().sink)).toBe("this dog's home could not be packed: the copy that arrived is empty");
    const none = scripted({ stdout: null });
    expect(await packInParts(none.box, "dog-a", gathered().sink)).toBe("this dog's home could not be packed: the box gave no copy");
  });

  it("keeps reading the box's copy while parts are being stored, with no more than a few on their way at once", async () => {
    const copy = Uint8Array.from({ length: 1_000 }, (_, index) => index % 251);
    const one = scripted({ stdout: new Blob([copy]).stream() as ReadableStream<Uint8Array>, state: `rc 0\nsum ${sha(copy)}\nsaid \n` });
    const landed: number[] = [];
    let onTheWay = 0;
    let most = 0;
    const got = gathered();
    const slowFirst = async (index: number, part: Uint8Array) => {
      onTheWay += 1;
      most = Math.max(most, onTheWay);
      await new Promise((resolve) => setTimeout(resolve, index === 0 ? 40 : 2));
      await got.sink(index, part);
      landed.push(index);
      onTheWay -= 1;
    };
    expect(await packInParts(one.box, "dog-a", slowFirst, { partBytes: 100, atOnce: 3 })).toEqual({ bytes: 1_000, sha256: sha(copy), changed: false });
    expect(most).toBe(3);
    expect(landed.indexOf(0)).toBeGreaterThan(0);
    expect([...landed].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(got.whole()).toEqual(copy);
    expect(one.asked).toEqual([beginPackScript("dog-a"), packStateScript("dog-a"), clearPackScript()]);
  });

  it("stops reading once storage refuses a part, and waits for the parts on their way before it clears the box", async () => {
    const copy = new Uint8Array(1_000);
    const one = scripted({ stdout: new Blob([copy]).stream() as ReadableStream<Uint8Array>, state: `rc 0\nsum ${sha(copy)}\nsaid \n` });
    const asked: number[] = [];
    let settled = 0;
    const refusing = async (index: number) => {
      asked.push(index);
      await new Promise((resolve) => setTimeout(resolve, 5));
      settled += 1;
      if (index === 1) throw new Error("storage refused the part");
    };
    expect(await packInParts(one.box, "dog-a", refusing, { partBytes: 100, atOnce: 2 })).toBe("this dog's home could not be packed: storage refused the part");
    expect(asked.length).toBeLessThan(10);
    expect(settled).toBe(asked.length);
    expect(one.asked.at(-1)).toBe(clearPackScript());
    expect(one.asked).not.toContain(packStateScript("dog-a"));
  });

  it("waits for the box's pack to end before it asks how it ended", async () => {
    const order: string[] = [];
    let end!: (code: number) => void;
    const exitCode = new Promise<number>((resolve) => { end = resolve; }).then((code) => { order.push("ended"); return code; });
    const one = scripted({ exitCode, state: `rc 0\nsum ${sha(new TextEncoder().encode("packed"))}\nsaid \n` });
    const sh = one.box.sh;
    one.box.sh = async (script) => { if (script === packStateScript("dog-a")) order.push("asked"); return sh(script); };
    setTimeout(() => end(0), 30);
    expect(await packInParts(one.box, "dog-a", gathered().sink)).toMatchObject({ bytes: 6 });
    expect(order).toEqual(["ended", "asked"]);
  });

  it("stops a pack that outlasts the service's limit, clears it off the box and says so", async () => {
    const stuck = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("half")); } });
    const slow = scripted({ stdout: stuck });
    expect(await packInParts(slow.box, "dog-a", gathered().sink, { limitMs: 40 })).toBe("this dog's home could not be packed: the pack was stopped after 0 min");
    expect(slow.asked.at(-1)).toBe(clearPackScript());
    expect(slow.asked).not.toContain(packStateScript("dog-a"));
  });

  it("gives a storage failure as the reason, clears the box, and names a box that did not start the pack", async () => {
    const one = scripted({});
    expect(await packInParts(one.box, "dog-a", async () => { throw new Error("storage refused the part"); })).toBe("this dog's home could not be packed: storage refused the part");
    expect(one.asked.at(-1)).toBe(clearPackScript());
    expect(await packInParts({ sh: async () => undefined, run: async () => ({ stdout: null }) }, "dog-a", gathered().sink)).toBe("the box did not start the pack");
    expect(await packInParts(scripted({ begin: "refused\n" }).box, "dog-a", gathered().sink)).toBe("the box did not start the pack (refused)");
  });
});
