import { afterEach, describe, expect, it } from "vitest";
import { dogPackExcludes } from "../src/box-disposable";
import { noisePrune } from "../src/box-keeping";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { dirname, join } = await import(pathModule);

const PERSONS_FILES = [
  "home/proof/src/Cache/Store.php",
  "home/proof/SingletonRegistry.java",
  "home/proof/note.tmp",
  "home/proof/SingletonFolder/keep.txt",
  "home/proof/chromium/Cache/from-a-project.txt",
  "home/proof/src/run/main.sh",
  "home/proof/locks/door.txt",
  "home/Cache/page",
  "home/proof/target/doc/plan.md",
  "home/proof/Crashpad/notes.md",
];
const BROWSER_AND_BUILD_CACHES = [
  "chromium/Default/Cache/data_0",
  "chromium/Default/Code Cache/js/index",
  "chromium/GrShaderCache/data",
  "chromium/SingletonLock",
  "home/.config/chromium/Default/GPUCache/data_1",
  "home/.config/chromium/SingletonCookie",
  "home/proof/__pycache__/main.pyc",
  "home/proof/node_modules/.cache/x",
];

const made: string[] = [];
function home(): { root: string; dog: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-keeps-")));
  made.push(root);
  const dog = join(root, "dog-a");
  for (const file of [...PERSONS_FILES, ...BROWSER_AND_BUILD_CACHES]) {
    mkdirSync(dirname(join(dog, file)), { recursive: true });
    writeFileSync(join(dog, file), file);
  }
  return { root, dog };
}

afterEach(() => { for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("what a box save keeps", () => {
  it("keeps every file a person made, whatever it is named, and leaves out only the browser's and the builds' own caches", () => {
    const { root } = home();
    const copy = join(root, "copy.tgz");
    execFileSync("tar", ["-czf", copy, ...dogPackExcludes("dog-a").map((pattern) => `--exclude=${pattern}`), "-C", root, "dog-a"]);
    const listed = (execFileSync("tar", ["-tzf", copy], { encoding: "utf8" }) as string).split("\n");
    for (const file of PERSONS_FILES) expect(listed, file).toContain(`dog-a/${file}`);
    for (const file of BROWSER_AND_BUILD_CACHES) expect(listed, file).not.toContain(`dog-a/${file}`);
  });

  it("sees a change to any of those files before it removes a home, and ignores the browser's cache churn", () => {
    const { dog } = home();
    const long = new Date("2020-01-01T00:00:00Z");
    const all = (execFileSync("find", [dog], { encoding: "utf8" }) as string).split("\n").filter(Boolean);
    for (const path of all.reverse()) utimesSync(path, long, long);
    const changedSince = (): string[] => (execFileSync("bash", ["-c", `find '${dog}' -xdev \\( ${noisePrune(dog)} \\) -prune -o -type f -newermt 2021-01-01 -print`], { encoding: "utf8" }) as string).split("\n").filter(Boolean);
    const now = new Date();
    for (const file of BROWSER_AND_BUILD_CACHES.filter((file) => file.startsWith("chromium/") && !file.includes("Singleton"))) utimesSync(join(dog, file), now, now);
    expect(changedSince()).toEqual([]);
    for (const file of PERSONS_FILES) {
      utimesSync(join(dog, file), now, now);
      expect(changedSince(), file).toContain(join(dog, file));
      utimesSync(join(dog, file), long, long);
    }
  });
});
