import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { buildCodeMap, readTreeState } from "./code-map-indexer.ts";
import { decodeMap, loadMap, prune, repositoryFolder, saveMap, snapshotFiles, STORE_LIMITS } from "./code-map-store.ts";
import {
  importRepositoryMap,
  indexRepository,
  mapCallers,
  mapImpact,
  mapSymbol,
  MAX_ANSWER_CHARS,
  NO_INDEX,
  STALE_WARNING,
  UNCHECKED_WARNING,
} from "./code-map.ts";

const scratch: string[] = [];
const folder = (name: string) => {
  const made = realpathSync(mkdtempSync(join(tmpdir(), `code-map-${name}-`)));
  scratch.push(made);
  return made;
};
afterAll(async () => {
  for (const path of scratch) await removeTempDir(path);
});

const write = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" });
const repository = (files: Record<string, string>) => {
  const root = folder("repo");
  git(root, "init", "-q");
  write(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return root;
};

const FIXTURE = {
  "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }\n',
  "src/greet.ts": "export function greet(name: string): string {\n  return `hello ${name}`;\n}\nexport const shout = (name: string) => greet(name).toUpperCase();\n",
  "src/index.ts": 'export * from "./greet.js";\nexport { Kennel as Home } from "./kennel";\n',
  "src/kennel.ts": "export class Kennel {\n  private dogs: string[] = [];\n  add(name: string) {\n    this.dogs.push(name);\n    this.roll();\n  }\n  roll() {\n    return this.dogs.length;\n  }\n}\n",
  "src/welcome.ts": 'import { greet as say } from "./index";\nimport { Home } from "@/index";\nexport function welcome() {\n  const home = new Home();\n  home.add("rex");\n  return say("rex");\n}\n',
  "src/page.ts": 'import * as welcoming from "./welcome";\nexport function page() {\n  return welcoming.welcome();\n}\n',
  "src/lazy.ts": 'export async function later() {\n  const { shout } = await import("./greet");\n  return ["a"].map(shout);\n}\n',
  "src/other.ts": "export function greet() {\n  return 1;\n}\nexport const unrelated = () => greet();\n",
  "src/greet.test.ts": 'import { greet } from "./greet";\ngreet("x");\n',
  "test/page.spec.ts": 'import { page } from "../src/page";\npage();\n',
};

const callerNames = async (ref: { home: string; repository: string }, symbol: string, depth = 1) => {
  const answer = await mapCallers({ ...ref, symbol, depth });
  if (!answer.found) throw new Error(answer.note);
  return answer.callers.map((caller) => `${caller.depth} ${caller.file}#${caller.symbol} ${caller.confidence}`).sort();
};

describe("the code map of a repository", () => {
  let root: string;
  let ref: { home: string; repository: string };

  beforeAll(async () => {
    root = repository(FIXTURE);
    ref = { home: folder("home"), repository: "one" };
    await indexRepository({ ...ref, root });
  });

  it("gives the same map for the same commit", () => {
    const clone = folder("clone");
    git(dirname(clone), "clone", "-q", root, clone);
    const first = buildCodeMap(root).map;
    expect(buildCodeMap(root).map).toEqual(first);
    expect(buildCodeMap(clone).map).toEqual(first);
    expect(first.commit).toBe(git(root, "rev-parse", "HEAD").trim());
    expect(first.dirty).toBe(false);
    expect(loadMap(ref)).toEqual(first);
  });

  it("answers for a name and for a file, with the indexed commit", async () => {
    const answer = await mapSymbol({ ...ref, at: { root }, name: "shout" });
    expect(answer).toMatchObject({
      found: true, stale: false, dirty: false, sha: git(root, "rev-parse", "HEAD").trim(), total: 1,
      matches: [{ id: "src/greet.ts#shout", kind: "function", file: "src/greet.ts", line: 4, endLine: 4, exported: true, signature: "const shout = (name: string) =>" }],
    });
    expect(answer).not.toHaveProperty("warning");
    const kennel = await mapSymbol({ ...ref, file: join(root, "src/kennel.ts"), at: { root } });
    expect(kennel).toMatchObject({ found: true, total: 3, importedBy: ["src/index.ts"] });
    expect(kennel.found && kennel.matches.map((match) => match.name)).toEqual(["Kennel", "Kennel.add", "Kennel.roll"]);
    expect(await mapSymbol({ ...ref, name: "nothingLikeIt" })).toMatchObject({ found: true, matches: [], note: "no symbol by that name in the index, use normal search" });
    expect(await mapSymbol({ ...ref, file: "src/gone.ts" })).toMatchObject({ matches: [], note: "that file is not in the index, use normal search" });
  });

  it("follows callers through re-exports, aliases, namespaces and lazy imports, and not into a same-named function", async () => {
    expect(await callerNames(ref, "src/greet.ts#greet")).toEqual([
      "1 src/greet.test.ts#(module) likely",
      "1 src/greet.ts#shout likely",
      "1 src/welcome.ts#welcome likely",
    ]);
    expect(await callerNames(ref, "src/greet.ts#greet", 3)).toEqual([
      "1 src/greet.test.ts#(module) likely",
      "1 src/greet.ts#shout likely",
      "1 src/welcome.ts#welcome likely",
      "2 src/lazy.ts#later likely",
      "2 src/page.ts#page likely",
      "3 test/page.spec.ts#(module) likely",
    ]);
    expect(await callerNames(ref, "Kennel.roll")).toEqual(["1 src/kennel.ts#Kennel.add likely"]);
    expect(await callerNames(ref, "Kennel.add")).toEqual(["1 src/welcome.ts#welcome possible"]);
    expect(await callerNames(ref, "Kennel")).toEqual(["1 src/welcome.ts#welcome likely"]);
    expect(await callerNames(ref, "src/other.ts#greet")).toEqual(["1 src/other.ts#unrelated likely"]);
  });

  it("takes an id it handed out, a private method included", async () => {
    const hidden = { home: folder("home"), repository: "hidden" };
    await indexRepository({ ...hidden, root: repository({ "a.ts": "export class A {\n  #tidy() {}\n  run() {\n    this.#tidy();\n  }\n}\n" }) });
    const answer = await mapSymbol({ ...hidden, name: "#tidy" });
    expect(answer.found && answer.matches.map((match) => match.id)).toEqual(["a.ts#A.#tidy"]);
    expect(await callerNames(hidden, "a.ts#A.#tidy")).toEqual(["1 a.ts#A.run likely"]);
  });

  it("names the files, exports and likely tests a change reaches", async () => {
    const answer = await mapImpact({ ...ref, files: ["src/greet.ts", "src/new.ts"] });
    expect(answer).toMatchObject({
      found: true,
      changed: ["src/greet.ts"],
      unknown: ["src/new.ts"],
      exports: ["src/greet.ts: greet", "src/greet.ts: shout"],
      warning: UNCHECKED_WARNING,
      stale: null,
    });
    expect(answer.found && answer.files).toEqual([
      { file: "src/index.ts", distance: 1 },
      { file: "src/lazy.ts", distance: 1 },
      { file: "src/welcome.ts", distance: 2 },
      { file: "src/page.ts", distance: 3 },
    ]);
    expect(answer.found && answer.tests).toEqual(["src/greet.test.ts", "test/page.spec.ts"]);
    const bySymbol = await mapImpact({ ...ref, symbols: ["welcome"] });
    expect(bySymbol).toMatchObject({ changed: ["src/welcome.ts"], files: [{ file: "src/page.ts", distance: 1 }], tests: ["test/page.spec.ts"] });
  });

  it("says when there is no index", async () => {
    const empty = { home: folder("empty"), repository: "one" };
    for (const answer of [
      await mapSymbol({ ...empty, name: "greet" }),
      await mapCallers({ ...empty, symbol: "greet" }),
      await mapImpact({ ...empty, files: ["src/greet.ts"] }),
      await mapSymbol({ ...ref, repository: "another", name: "greet" }),
    ]) expect(answer).toEqual({ found: false, note: NO_INDEX });
  });
});

describe("a change in the tree", () => {
  it("is reported as stale, then read again only where files changed", async () => {
    const root = repository(FIXTURE);
    const ref = { home: folder("home"), repository: "one" };
    const first = await indexRepository({ ...ref, root });
    expect(first).toMatchObject({ dirty: false, parsed: 9, reused: 0 });

    write(root, { "src/greet.ts": `${FIXTURE["src/greet.ts"]}export function wave() {}\n` });
    const stale = await mapSymbol({ ...ref, at: { root }, name: "wave" });
    expect(stale).toMatchObject({ found: true, stale: true, warning: STALE_WARNING, matches: [], sha: first.commit });
    expect(await mapCallers({ ...ref, at: { state: readTreeState(root) }, symbol: "greet" })).toMatchObject({ stale: true, warning: STALE_WARNING });
    expect(await mapSymbol({ ...ref, at: { root: join(root, "missing") }, name: "greet" })).toMatchObject({ stale: null, warning: UNCHECKED_WARNING });

    const second = await indexRepository({ ...ref, root });
    expect(second).toMatchObject({ dirty: true, parsed: 1, reused: 8, commit: first.commit });
    expect(await mapSymbol({ ...ref, at: { root }, name: "wave" })).toMatchObject({ stale: false, dirty: true, total: 1 });
    expect(snapshotFiles(ref)).toHaveLength(2);

    write(root, { "src/greet.ts": FIXTURE["src/greet.ts"] });
    expect(await mapSymbol({ ...ref, at: { root }, name: "wave" })).toMatchObject({ stale: false, dirty: false, matches: [] });

    rmSync(join(root, "src/other.ts"));
    expect(readTreeState(root).dirty).toBe(true);
  });
});

describe("what the map reads", () => {
  it("skips ignored, generated and secret-like files and never follows a link out", () => {
    const outside = folder("outside");
    write(outside, { "stolen.ts": "export const stolen = 1;\n", "deep/also.ts": "export const also = 1;\n" });
    const root = repository({
      ".gitignore": "ignored.ts\n",
      "kept.ts": "export const kept = 1;\n",
      "secure-form.ts": "export const form = 1;\n",
      "secrets.ts": "export const hidden = 1;\n",
      "credentials.local.js": "export const hidden = 1;\n",
      ".env.js": "export const hidden = 1;\n",
      "secrets/inner.ts": "export const hidden = 1;\n",
      "key.ts": `export const pem = \`-----BEGIN PRIVATE KEY-----\n${"QUJD".repeat(16)}\`;\n`,
      "marker.ts": 'export const marker = "-----BEGIN PRIVATE KEY-----";\n',
      "schema.generated.ts": "export const made = 1;\n",
      "types.d.ts": "// Generated by a tool. Do not edit.\ndeclare const made: number;\n",
      "packed.js": `export const made="${"x".repeat(30_000)}";\n`,
      "dist/out.js": "export const made = 1;\n",
    });
    write(root, { "ignored.ts": "export const ignored = 1;\n", "untracked.ts": "export const fresh = 1;\n" });
    symlinkSync(join(outside, "stolen.ts"), join(root, "link.ts"));
    symlinkSync(join(outside, "deep"), join(root, "linked"));
    const { map, stats } = buildCodeMap(root);
    expect(Object.keys(map.files)).toEqual(["kept.ts", "marker.ts", "secure-form.ts", "untracked.ts"]);
    expect(stats.skipped.secret).toBe(5);
    expect(stats.skipped.generated).toBe(4);

    const plain = folder("plain");
    write(plain, { "a.ts": "export const a = 1;\n", "node_modules/x/index.js": "module.exports = 1;\n" });
    symlinkSync(outside, join(plain, "linked"));
    expect(buildCodeMap(plain).map).toMatchObject({ commit: null, dirty: true });
    expect(Object.keys(buildCodeMap(plain).map.files)).toEqual(["a.ts"]);
  });

  it("reads a folder inside a repository on its own, and keeps going past very long names", () => {
    const long = "A".repeat(300);
    const root = repository({
      "outer.ts": "export const outer = 1;\n",
      "app/inner.ts": `export class ${long} { run() {} }\nexport const inner = 1;\nexport { inner as ${long}Too };\n`,
    });
    const { map } = buildCodeMap(join(root, "app"));
    expect(map).toMatchObject({ dirty: false, commit: git(root, "rev-parse", "HEAD").trim() });
    expect(Object.keys(map.files)).toEqual(["inner.ts"]);
    expect(map.files["inner.ts"]!.symbols.map((symbol) => symbol.name)).toEqual(["inner"]);
    expect(decodeMap(gzipSync(JSON.stringify(map)))).toEqual(map);
  });

  it("keeps one call per caller and drops calls nothing in the repository can answer", () => {
    const root = repository({
      "a.ts": 'import { b } from "./b";\nexport function run(list: number[]) {\n  b();\n  b();\n  list.map(Number);\n  String(1);\n  setTimeout(run);\n}\n',
      "b.ts": "export function b() {}\n[1].map(String);\n",
    });
    const { map } = buildCodeMap(root);
    expect(map.files["a.ts"]!.calls).toEqual([["b", "", 3, 0], ["map", "list", 5, 0], ["run", "", 7, 0]]);
    expect(map.files["b.ts"]!.calls).toEqual([]);
  });

  it("does not run a program the repository's git settings name", () => {
    const root = repository({ "a.ts": "export const a = 1;\n" });
    const proof = join(folder("proof"), "ran");
    const hook = join(root, ".git", "monitor.sh");
    writeFileSync(hook, `#!/bin/sh\ntouch '${proof}'\n`);
    chmodSync(hook, 0o755);
    git(root, "config", "core.fsmonitor", hook);
    buildCodeMap(root);
    expect(existsSync(proof)).toBe(false);
  });

  it("hides long strings in signatures and reads commonjs", () => {
    const root = repository({
      "a.js": 'const { b } = require("./b");\nfunction run(token = "abcdefghijklmnopqrstuvwxyz0123456789") { return b(); }\nmodule.exports = { run };\n',
      "b.js": "exports.b = () => 1;\n",
    });
    const { map } = buildCodeMap(root);
    expect(map.files["a.js"]!.symbols[0]!.signature).toBe('function run(token = "…")');
    expect(map.files["a.js"]!.imports).toEqual([{ spec: "./b", to: "b.js", names: [["b", "b"]] }]);
    expect(map.files["a.js"]!.exports).toEqual([{ name: "run", local: "run" }]);
    expect(map.files["b.js"]!.symbols).toMatchObject([{ name: "b", exported: true }]);
  });
});

describe("the store", () => {
  it("never mixes two repositories or two homes", async () => {
    const left = repository({ "a.ts": "export function onlyLeft() {}\n" });
    const right = repository({ "a.ts": "export function onlyRight() {}\n" });
    const home = folder("home");
    await indexRepository({ home, repository: "left", root: left });
    await indexRepository({ home, repository: "right", root: right });
    const names = async (ref: { home: string; repository: string }) => {
      const answer = await mapSymbol({ ...ref, file: "a.ts" });
      return answer.found ? answer.matches.map((match) => match.name) : answer.note;
    };
    expect(await names({ home, repository: "left" })).toEqual(["onlyLeft"]);
    expect(await names({ home, repository: "right" })).toEqual(["onlyRight"]);
    expect(await names({ home: folder("other-home"), repository: "left" })).toBe(NO_INDEX);
    expect(repositoryFolder({ home, repository: "../../escape" }).startsWith(join(home, "code-map"))).toBe(true);
  });

  it("keeps a bounded number of commits and bytes", () => {
    const root = repository({ "a.ts": "export const a = 0;\n" });
    const ref = { home: folder("home"), repository: "one" };
    let newest = "";
    for (let round = 1; round <= STORE_LIMITS.snapshots + 3; round += 1) {
      write(root, { "a.ts": `export const a = ${round};\n` });
      git(root, "commit", "-qam", String(round));
      newest = saveMap(ref, gzipSync(JSON.stringify(buildCodeMap(root).map))).file;
    }
    expect(snapshotFiles(ref)).toHaveLength(STORE_LIMITS.snapshots);
    expect(snapshotFiles(ref)[0]).toBe(newest);
    prune(ref, newest, { ...STORE_LIMITS, repositoryBytes: 1 });
    expect(snapshotFiles(ref)).toEqual([newest]);
    const second = saveMap({ ...ref, repository: "two" }, gzipSync(JSON.stringify(buildCodeMap(root).map))).file;
    prune({ ...ref, repository: "two" }, second, { ...STORE_LIMITS, homeBytes: 1 });
    expect(snapshotFiles(ref)).toEqual([]);
    expect(snapshotFiles({ ...ref, repository: "two" })).toEqual([second]);
  });

  it("refuses a map that points outside the repository or is not a map", () => {
    const { map } = buildCodeMap(repository({ "a.ts": "export const a = 1;\n" }));
    const packed = (value: unknown) => gzipSync(JSON.stringify(value));
    expect(decodeMap(packed(map))).toEqual(map);
    for (const path of ["../a.ts", "/etc/a.ts", "a/../../b.ts"]) {
      expect(() => decodeMap(packed({ ...map, files: { [path]: map.files["a.ts"] } }))).toThrow();
    }
    expect(() => decodeMap(packed({ ...map, version: 2 }))).toThrow();
    expect(() => decodeMap(Buffer.from("not a map"))).toThrow();
    expect(() => importRepositoryMap({ home: folder("home"), repository: "one", bytes: packed({ files: {} }) })).toThrow();
  });
});

describe("answers", () => {
  it("stay bounded and page through everything", async () => {
    const long = `deeply/${"nested-folder-name/".repeat(9)}`;
    const files: Record<string, string> = { [`${long}core.ts`]: `export function core(${"argument: string, ".repeat(20)}) {}\n` };
    for (let index = 0; index < 120; index += 1) {
      files[`${long}caller-number-${index}.test.ts`] = `import { core } from "./core";\nexport function callerWithAVeryLongName${index}() { core(); }\n`;
      files[`${long}user-number-${index}.ts`] = `import { core } from "./core";\nexport function userWithAVeryLongName${index}() { core(); }\nexport const exported${index} = 1;\n`;
    }
    const ref = { home: folder("home"), repository: "big" };
    await indexRepository({ ...ref, root: repository(files) });

    const seen = new Set<string>();
    for (let page = 1; ; page += 1) {
      const answer = await mapCallers({ ...ref, symbol: "core", page });
      if (!answer.found) throw new Error(answer.note);
      expect(JSON.stringify(answer).length).toBeLessThan(MAX_ANSWER_CHARS);
      expect(answer.total).toBe(240);
      for (const caller of answer.callers) seen.add(caller.id);
      if (!answer.more) break;
    }
    expect(seen.size).toBe(240);

    const symbols = await mapSymbol({ ...ref, name: "WithAVeryLongName" });
    expect(symbols).toMatchObject({ total: 240, more: true });
    expect(JSON.stringify(symbols).length).toBeLessThan(MAX_ANSWER_CHARS);
    const many = Object.keys(files);
    const impact = await mapImpact({ ...ref, files: many });
    expect(JSON.stringify(impact).length).toBeLessThan(MAX_ANSWER_CHARS);
    const reached = await mapImpact({ ...ref, files: [`${long}core.ts`] });
    expect(reached).toMatchObject({ totalFiles: 120, totalTests: 120, more: true });
    expect(JSON.stringify(reached).length).toBeLessThan(MAX_ANSWER_CHARS);
  });
});

describe("the indexer as one script on a computer", () => {
  it("runs from a folder with no packages, prints short JSON and hands over its map", async () => {
    const computer = folder("computer");
    const script = join(computer, "code-map-indexer.mjs");
    await build({
      entryPoints: [join(import.meta.dirname, "code-map-indexer.ts")],
      outfile: script,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      minify: true,
      banner: { js: 'import { createRequire as __laterdogCreateRequire } from "node:module"; const require = __laterdogCreateRequire(import.meta.url);' },
      logLevel: "silent",
    });
    expect(readFileSync(script).length).toBeLessThan(16 * 1024 * 1024);
    const moved = join(folder("elsewhere"), "code-map-indexer.mjs");
    copyFileSync(script, moved);

    const root = repository(FIXTURE);
    const out = join(computer, "map.json.gz");
    const run = (...args: string[]) => execFileSync(process.execPath, [moved, ...args], { cwd: computer, encoding: "utf8", env: { PATH: process.env.PATH } });
    const first = run("index", root, "--out", out);
    expect(first.length).toBeLessThan(2_000);
    expect(JSON.parse(first)).toMatchObject({ ok: true, files: 9, parsed: 9, reused: 0 });
    expect(JSON.parse(run("index", root, "--out", out))).toMatchObject({ ok: true, parsed: 0, reused: 9 });
    const state = JSON.parse(run("state", root)) as { tree: string };

    const ref = { home: folder("home"), repository: "on-a-computer" };
    expect(importRepositoryMap({ ...ref, bytes: readFileSync(out) })).toMatchObject({ files: 9, tree: state.tree });
    expect(await mapSymbol({ ...ref, at: { state: { ...state, commit: null, dirty: false } }, name: "welcome" })).toMatchObject({ stale: false });
    expect(await callerNames(ref, "src/welcome.ts#welcome")).toEqual(["1 src/page.ts#page likely"]);

    expect(() => run("state", join(root, "missing"))).toThrow();
  });
});
