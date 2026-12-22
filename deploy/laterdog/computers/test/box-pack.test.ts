import { afterEach, describe, expect, it } from "vitest";
import { packExcludes, packHome, packVerdict } from "../container/box-pack.mjs";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { execFileSync } = await import(childProcessModule);
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { cwd } = await import(processModule);

const made: string[] = [];

function place() {
  const root = mkdtempSync(join(tmpdir(), "laterdog-box-pack-"));
  made.push(root);
  const profiles = join(root, "profiles");
  const packs = join(root, "packs");
  mkdirSync(join(profiles, "dog-a", "home"), { recursive: true });
  mkdirSync(packs);
  writeFileSync(join(profiles, "dog-a", "home", "notes.txt"), "kept");
  return { root, profiles, packs };
}

function tarThatSays(root: string, exit: number, warnings: string[]): string {
  const command = join(root, "tar-says");
  writeFileSync(command, ["#!/bin/sh", 'printf packed > "$2"', ...warnings.map((line) => `echo "${line}" >&2`), `exit ${exit}`, ""].join("\n"));
  chmodSync(command, 0o755);
  return command;
}

afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("packing a dog's home on the box", () => {
  it("packs the home with the real pack tool and gives its size and checksum", async () => {
    const { profiles, packs } = place();
    const packed = await packHome(profiles, "dog-a", packs);
    expect(packed).toMatchObject({ changed: false, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(packed.bytes).toBeGreaterThan(0);
    expect(execFileSync("tar", ["-tzf", packed.file], { encoding: "utf8" })).toContain("dog-a/home/notes.txt");
  });

  it("keeps the copy when files changed while the home was read", async () => {
    const { root, profiles, packs } = place();
    const packed = await packHome(profiles, "dog-a", packs, { command: tarThatSays(root, 1, ["tar: dog-a/home/app.log: file changed as we read it"]) });
    expect(packed).toMatchObject({ changed: true, bytes: 6 });
    expect(existsSync(packed.file)).toBe(true);
  });

  it("fails with what the pack tool said, and leaves no file behind, when a file could not be read", async () => {
    const { root, profiles, packs } = place();
    const said = ["tar: dog-a/home/locked: Cannot open: Permission denied", "tar: Exiting with failure status due to previous errors"];
    expect(await packHome(profiles, "dog-a", packs, { command: tarThatSays(root, 2, said) })).toEqual({ failed: "tar exit 2: tar: dog-a/home/locked: Cannot open: Permission denied" });
    expect(readdirSync(packs)).toEqual([]);
  });

  it("says a dog has no home only when the folder is missing", async () => {
    const { profiles, packs } = place();
    expect(await packHome(profiles, "dog-b", packs)).toEqual({ missing: true });
  });

  it("stops a pack that runs past its limit and says so", async () => {
    const { root, profiles, packs } = place();
    const command = join(root, "tar-hangs");
    writeFileSync(command, `#!/bin/sh\nprintf part > "$2"\nexec sleep 30\n`);
    chmodSync(command, 0o755);
    expect(await packHome(profiles, "dog-a", packs, { command, limitMs: 200 })).toEqual({ failed: "tar was stopped after 0 s" });
    expect(readdirSync(packs)).toEqual([]);
  });

  it("says the pack tool could not run when it is missing", async () => {
    const { root, profiles, packs } = place();
    const packed = await packHome(profiles, "dog-a", packs, { command: join(root, "no-such-tool") });
    expect(packed.failed).toMatch(/^tar could not run: /);
  });

  it("reads the pack tool's exit: clean, changed while read, or failed with its last warning cut to fit a log line", () => {
    expect(packVerdict({ code: 0, stopped: false, warnings: "" })).toEqual({ packed: true, changed: false });
    expect(packVerdict({ code: 1, stopped: false, warnings: "tar: x: file changed as we read it\n" })).toEqual({ packed: true, changed: true });
    expect(packVerdict({ code: 1, stopped: true, warnings: "" }, 300_000)).toEqual({ packed: false, reason: "tar was stopped after 300 s" });
    const long = `tar: ${"d/".repeat(200)}file: Cannot open: Permission denied`;
    const verdict = packVerdict({ code: 2, stopped: false, warnings: `${long}\ntar: Exiting with failure status due to previous errors\n` });
    expect(verdict.packed).toBe(false);
    expect(verdict.reason).toMatch(/^tar exit 2: .{100}$/);
    expect(verdict.reason).toMatch(/Cannot open: Permission denied$/);
    expect(packExcludes("dog-a")).toContain("--exclude=dog-a/chromium/*/Cache");
    expect(packExcludes("dog-a")).not.toContain("--exclude=Cache");
  });
});

describe("the box image", () => {
  it("holds every module the box program imports, directly or transitively, by either way the image is built", () => {
    const read = (path: string): string => readFileSync(join(cwd(), path), "utf8");
    const seen = new Set<string>();
    const queue = ["box-agent.mjs"];
    while (queue.length) {
      const current = queue.shift()!;
      for (const found of read(`container/${current}`).matchAll(/from "\.\/([\w-]+\.mjs)"/g)) {
        const dep = found[1]!;
        if (!seen.has(dep)) { seen.add(dep); queue.push(dep); }
      }
    }
    const imported = [...seen];
    expect(imported).toEqual(expect.arrayContaining(["box-shared.mjs", "box-pack.mjs", "box-disposable.mjs", "box-answer.mjs"]));
    const appended = read("../../../scripts/box-image.mjs");
    const copied = read("container/Dockerfile.box").split("\n").filter((line) => line.startsWith("COPY ")).join(" ");
    for (const file of imported) {
      expect(appended).toContain(`{ from: "${file}", to: "usr/local/lib/laterdog/${file}"`);
      expect(copied.split(" ")).toContain(file);
    }
    for (const tool of readdirSync(join(cwd(), "container/dog-bin"))) {
      expect(appended).toContain(`{ from: "dog-bin/${tool}", to: "usr/local/lib/laterdog/bin/${tool}", mode: 0o755 }`);
    }
  });

  it("bakes checksum-pinned read-only /opt/laterdog-tools into both box-image.mjs and Dockerfile.box and prepends it to PATH", async () => {
    const read = (path: string): string => readFileSync(join(cwd(), path), "utf8");
    const envSh = read("container/dog-env.sh");
    expect(envSh).toContain("/opt/laterdog-tools/bin");
    const dockerfile = read("container/Dockerfile.box");
    for (const pkg of ["ripgrep", "jq", "fd-find", "sqlite3", "btrfs-progs"]) expect(dockerfile).toContain(pkg);
    expect(dockerfile).toContain("ln -sf /usr/bin/fdfind /opt/laterdog-tools/bin/fd");
    expect(dockerfile).toContain("chmod -R go-w /opt/laterdog-tools");

    const urlModule = "node:url";
    const { pathToFileURL } = await import(urlModule);
    const mod = (await import(pathToFileURL(join(cwd(), "../../../scripts/box-image.mjs")).href)) as {
      NETWORK_PACKAGES: Array<{ file: string; sha256: string }>;
      TOOL_PACKAGES: Array<{ file: string; sha256: string }>;
      PNPM_PACKAGE: { version: string; url: string; sha256: string };
      TOOL_SYMLINKS: Array<{ name: string; target: string }>;
      checked: (bytes: Uint8Array, sha256: string, label?: string) => Uint8Array;
      installToolLinks: (stage: string) => void;
    };
    for (const item of [...mod.NETWORK_PACKAGES, ...mod.TOOL_PACKAGES]) {
      expect(item.file).toMatch(/^pool\/main\/.+\.deb$/);
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(mod.TOOL_PACKAGES.map((item) => item.file).join(" ")).toMatch(/ripgrep_/);
    expect(mod.TOOL_PACKAGES.map((item) => item.file).join(" ")).toMatch(/jq_/);
    expect(mod.TOOL_PACKAGES.map((item) => item.file).join(" ")).toMatch(/fd-find_/);
    expect(mod.TOOL_PACKAGES.map((item) => item.file).join(" ")).toMatch(/sqlite3_/);
    expect(mod.TOOL_PACKAGES.map((item) => item.file).join(" ")).toMatch(/btrfs-progs_/);
    expect(mod.PNPM_PACKAGE.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(mod.TOOL_SYMLINKS).toContainEqual({ name: "fd", target: "/usr/bin/fdfind" });

    expect(() => mod.checked(new TextEncoder().encode("abc"), "0".repeat(64), "tool")).toThrow(/checksum/);
    const stage = mkdtempSync(join(tmpdir(), "laterdog-box-tools-"));
    made.push(stage);
    mkdirSync(join(stage, "opt/laterdog-tools/pnpm/bin"), { recursive: true });
    writeFileSync(join(stage, "opt/laterdog-tools/pnpm/bin/pnpm.cjs"), "process.exit(0);\n");
    chmodSync(join(stage, "opt/laterdog-tools/pnpm/bin/pnpm.cjs"), 0o666);
    mod.installToolLinks(stage);
    expect(existsSync(join(stage, "opt/laterdog-tools/bin/pnpm"))).toBe(true);
    const { lstatSync, readlinkSync } = await import(fsModule);
    expect(readlinkSync(join(stage, "opt/laterdog-tools/bin/fd"))).toBe("/usr/bin/fdfind");
    expect(readlinkSync(join(stage, "opt/laterdog-tools/bin/rg"))).toBe("/usr/bin/rg");
    expect(lstatSync(join(stage, "opt/laterdog-tools/pnpm/bin/pnpm.cjs")).mode & 0o022).toBe(0);
  });
});
