import { describe, expect, it } from "vitest";
import { keepUnsentWorkScript } from "../src/box-place-clean";
import { keepUnsentCommand } from "../src/unsent-work";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const cryptoModule = "node:crypto";
const processModule = "node:process";
const { execFileSync, spawnSync } = await import(childProcessModule);
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { dirname, join } = await import(pathModule);
const { createHash } = await import(cryptoModule);
const { env, getuid } = await import(processModule);

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function place(work: (paths: { home: string; state: string; root: string }) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-unsent-")));
  try {
    const home = join(root, "home");
    const state = join(root, "state");
    mkdirSync(home);
    mkdirSync(state);
    work({ home, state, root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const record = (name: string): string => sha(name);

function grant(state: string, name: string, folder: string): void {
  put(join(state, record(name), "grant.json"), JSON.stringify({ path: folder }));
}

function stampOf(path: string): string {
  const s = statSync(path, { bigint: true });
  return [s.dev, s.ino, s.size, s.mode, s.mtimeNs, s.ctimeNs].join(":");
}

function linked(state: string, name: string, folder: string, sent: Record<string, { text?: string; target?: string; stamped?: boolean }>): void {
  grant(state, name, folder);
  const files = Object.entries(sent).map(([path, { text = "", target, stamped }]) => ({
    entry: target === undefined ? { path, kind: "file", size: text.length, sha256: sha(text) } : { path, kind: "link", target },
    stamp: stamped ? stampOf(join(folder, path)) : "0:0:0:0:0:0",
  }));
  put(join(state, record(name), "checked.json"), JSON.stringify({ version: 1, files }));
}

function helpers(state: string): void {
  put(join(state, "helper.mjs"), "export {};");
  put(join(state, "helper-native"), "binary");
  put(join(state, "helper-native.off"), "");
}

function keep(home: string, state: string, options: { limit?: number; spare?: number; generation?: number } = {}): { status: number; stdout: string; stderr: string } {
  const command = keepUnsentCommand(options.generation ?? 3, { limit: options.limit ?? 1024 * 1024, spare: options.spare ?? 0, state });
  return spawnSync("bash", ["-c", command], { env: { ...env, HOME: home }, encoding: "utf8" });
}

const packed = (home: string): string[] => (existsSync(join(home, "unsent-work")) ? readdirSync(join(home, "unsent-work")).sort() : []);
const listed = (home: string, archive: string): string[] =>
  String(execFileSync("tar", ["-tzf", join(home, "unsent-work", archive)], { encoding: "utf8" }))
    .split("\n")
    .filter(Boolean)
    .sort();

describe("packing files that could not be sent home", () => {
  it("packs what is new or changed since the last save into the dog's home, beside the folder tool's own files", () => place(({ home, state, root }) => {
    const folder = join(root, "data", "reflow");
    put(join(folder, "same.txt"), "same");
    put(join(folder, "stamped.txt"), "not what was recorded");
    put(join(folder, "changed.txt"), "new words");
    put(join(folder, "swapped.txt"), "BBBB");
    put(join(folder, "new dir", "deep.txt"), "deep");
    put(join(folder, "-dash.txt"), "dash");
    put(join(folder, "node_modules", "installed.js"), "reinstallable");
    symlinkSync("same.txt", join(folder, "kept-link"));
    symlinkSync("changed.txt", join(folder, "moved-link"));
    helpers(state);
    linked(state, "one", folder, {
      "same.txt": { text: "same" },
      "stamped.txt": { text: "what was recorded now", stamped: true },
      "changed.txt": { text: "old words" },
      "swapped.txt": { text: "AAAA" },
      "gone.txt": { text: "gone" },
      "kept-link": { target: "same.txt" },
      "moved-link": { target: "same.txt" },
    });

    const ran = keep(home, state);

    expect([ran.status, ran.stderr]).toEqual([0, ""]);
    expect(ran.stdout.trim()).toBe(`packed 5 files from ${folder}`);
    const [archive, note] = packed(home);
    expect(archive).toMatch(/^gen3-reflow-[a-f0-9]{8}\.tar\.gz$/);
    expect(listed(home, archive!)).toEqual(["-dash.txt", "changed.txt", "moved-link", "new dir/deep.txt", "swapped.txt"]);
    expect(readFileSync(join(home, "unsent-work", note!), "utf8")).toContain(`These 5 files from ${folder} had not been saved to the shared folder`);
    const out = join(root, "unpacked");
    mkdirSync(out);
    execFileSync("tar", ["-xzf", join(home, "unsent-work", archive!), "-C", out]);
    expect(readFileSync(join(out, "changed.txt"), "utf8")).toBe("new words");
  }));

  it("does not add a copy when a later try finds the same files, and never replaces an archive with a smaller one", () => place(({ home, state, root }) => {
    const folder = join(root, "work");
    put(join(folder, "a.txt"), "a");
    put(join(folder, "b.txt"), "b".repeat(4096));
    grant(state, "one", folder);
    const archives = () => packed(home).filter((name) => name.endsWith(".tar.gz"));

    expect(keep(home, state).status).toBe(0);
    expect(keep(home, state).status).toBe(0);
    expect(archives()).toHaveLength(1);
    const full = archives()[0]!;

    expect(keep(home, state, { limit: 100 }).status).toBe(3);
    expect(archives()).toHaveLength(2);
    expect(listed(home, full)).toEqual(["a.txt", "b.txt"]);

    expect(keep(home, state, { generation: 4 }).status).toBe(0);
    expect(archives().map((name) => name.split("-")[0]).sort()).toEqual(["gen3", "gen3", "gen4"]);
  }));

  it("packs everything from a folder that was never saved, one archive for each folder", () => place(({ home, state, root }) => {
    for (const name of ["alpha", "beta"]) {
      put(join(root, name, `${name}.txt`), name);
      grant(state, name, join(root, name));
    }
    expect(keep(home, state).status).toBe(0);
    const archives = packed(home).filter((name) => name.endsWith(".tar.gz"));
    expect(archives.flatMap((archive) => listed(home, archive)).sort()).toEqual(["alpha.txt", "beta.txt"]);
  }));

  it("leaves nothing behind when the folders are saved, gone, or already inside the home", () => place(({ home, state, root }) => {
    const saved = join(root, "saved");
    put(join(saved, "a.txt"), "a");
    linked(state, "saved", saved, { "a.txt": { text: "a" } });
    put(join(home, "workspaces", "b.txt"), "b");
    grant(state, "inside", join(home, "workspaces"));
    grant(state, "gone", join(root, "removed"));
    const ran = keep(home, state);
    expect([ran.status, ran.stdout, ran.stderr]).toEqual([0, "", ""]);
    expect(packed(home)).toEqual([]);
  }));

  it("packs the small files and says which were too large, and that not everything was kept", () => place(({ home, state, root }) => {
    const folder = join(root, "build");
    put(join(folder, "source.ts"), "export {};");
    put(join(folder, "big.bin"), "x".repeat(4096));
    grant(state, "one", folder);
    const ran = keep(home, state, { limit: 1000 });
    expect(ran.status).toBe(3);
    expect(ran.stderr).toContain(`1 files of ${folder} (too large to keep)`);
    const [archive, note] = packed(home);
    expect(listed(home, archive!)).toEqual(["source.ts"]);
    expect(readFileSync(join(home, "unsent-work", note!), "utf8")).toContain("did not fit and are not in any archive:\nbig.bin");
  }));

  it("keeps nothing when the disk has no room, and says so", () => place(({ home, state, root }) => {
    const folder = join(root, "work");
    put(join(folder, "a.txt"), "a");
    grant(state, "one", folder);
    expect(keep(home, state, { spare: Number.MAX_SAFE_INTEGER }).status).toBe(3);
    expect(packed(home).filter((name) => name.endsWith(".tar.gz"))).toEqual([]);
  }));

  it("keeps what it can read when a file, a folder or a record cannot be read", () => place(({ home, state, root }) => {
    const folder = join(root, "work");
    put(join(folder, "a.txt"), "a");
    put(join(folder, "closed.txt"), "closed");
    put(join(folder, "shut", "inner.txt"), "inner");
    chmodSync(join(folder, "closed.txt"), 0o000);
    chmodSync(join(folder, "shut"), 0o000);
    grant(state, "one", folder);
    put(join(state, record("broken"), "grant.json"), "{ half");
    try {
      const ran = keep(home, state);
      expect(ran.status).toBe(3);
      expect(ran.stderr).toContain("the record of a linked folder");
      const [archive] = packed(home);
      expect(listed(home, archive!)).toEqual(getuid() === 0 ? expect.arrayContaining(["a.txt"]) : ["a.txt"]);
    } finally {
      chmodSync(join(folder, "shut"), 0o700);
    }
  }));

  it("runs inside the dog's own place, and does nothing for a name that is not a dog", () => {
    const script = keepUnsentWorkScript("dog-a", 30001, 3);
    expect(script).toContain("'/var/lib/laterdog/dogs/dog-a/engine-upper/work-folders'");
    expect(script).toContain("'dog-a' '30001' bash -c");
    expect(spawnSync("bash", ["-n", "-c", script]).status).toBe(0);
    expect(keepUnsentWorkScript("dog a; rm -rf /", 30001, 3)).toBe("exit 0");
    expect(keepUnsentWorkScript("dog-a", 0, 3)).toBe("exit 0");
  });
});
