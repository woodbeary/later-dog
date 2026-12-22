import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { handleWorkFolder, type WorkFolderBucket } from "../../deploy/laterdog/home/src/work-folder-store.ts";
import { workFolderAuthority, type WorkFolderGrant } from "../../shared/work-folder-store.ts";
import { FOLDER_STORE_ORIGIN, FOLDER_TOOL_TEST_BIN, relayFolderStore, runFolderTool, type ToolRun } from "../testing/folder-tool-native.ts";
import { leaveFifo, leaveSocket } from "../testing/special-files.ts";
import { folderHash, FolderStore } from "./engine-folder-store.ts";
import { publishInitialWorkFolder } from "./engine-folder-files.ts";
import { syncFolder } from "./engine-folder-sync.ts";

const crate = fileURLToPath(new URL("../../deploy/laterdog/work-folder-tool", import.meta.url));

function nativeBinary(): string | undefined {
  if (process.env[FOLDER_TOOL_TEST_BIN]) return process.env[FOLDER_TOOL_TEST_BIN];
  if (process.platform !== "linux") return undefined;
  try {
    execFileSync("cargo", ["build", "--release", "--quiet"], { cwd: crate, stdio: "ignore", timeout: 15 * 60_000 });
  } catch {
    return undefined;
  }
  const built = join(crate, "target", "release", "laterdog-folder");
  return existsSync(built) ? built : undefined;
}

const binary = nativeBinary();
const scratch: string[] = [];
afterAll(() => {
  vi.unstubAllGlobals();
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

type Objects = Map<string, { bytes: Uint8Array; etag: string }>;
const secret = "parity-bootstrap";

function bucketOf(objects: Objects): WorkFolderBucket {
  return {
    async list({ prefix }) {
      return { objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
    async head(k) {
      const hit = objects.get(k);
      return hit ? { size: hit.bytes.byteLength } : null;
    },
    async get(k) {
      const hit = objects.get(k);
      return hit ? { etag: hit.etag, size: hit.bytes.byteLength, body: new Response(Buffer.from(hit.bytes)).body! } : null;
    },
    async put(k, data, opts) {
      const old = objects.get(k),
        cond = opts.onlyIf;
      if ("etagMatches" in cond ? old?.etag !== cond.etagMatches : old) return null;
      const bytes = typeof data === "string" ? Buffer.from(data) : data instanceof ReadableStream ? new Uint8Array(await new Response(data).arrayBuffer()) : new Uint8Array(data);
      objects.set(k, { bytes, etag: createHash("sha256").update(k).update(bytes).digest("hex").slice(0, 16) });
      return {};
    },
  };
}

let live: Objects = new Map();
function useObjects(objects: Objects) {
  live = objects;
}
const copy = (objects: Objects): Objects => new Map([...objects].map(([k, v]) => [k, { bytes: Uint8Array.from(v.bytes), etag: v.etag }]));
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function at(path: string, seconds: number) {
  utimesSync(path, seconds, seconds);
}

function settleTimes(root: string, seconds: number) {
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const s = lstatSync(path);
      if (s.isDirectory()) visit(path);
    }
    at(dir, seconds);
  };
  visit(root);
}

function folderPicture(root: string): string[] {
  if (!existsSync(root)) return ["absent"];
  const inodes = new Map<number, string>();
  const rows: string[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name),
        key = rel ? rel + "/" + name : name;
      const s = lstatSync(path, { bigint: true });
      const label = key.replace(/\.computer-[0-9TZ-]+\.preserved$/, ".computer-TIME.preserved");
      const mode = (s.mode & 0o7777n).toString(8);
      if (s.isDirectory()) {
        rows.push(`dir ${label} ${mode} ${s.mtimeNs}`);
        visit(path, key);
      } else if (s.isSymbolicLink()) rows.push(`link ${label} -> ${readlinkSync(path)} ${s.mtimeNs}`);
      else if (s.isFIFO() || s.isSocket()) rows.push(`${s.isFIFO() ? "fifo" : "socket"} ${label}`);
      else {
        const first = inodes.get(Number(s.ino)) ?? label;
        inodes.set(Number(s.ino), first);
        rows.push(`file ${label} ${mode} ${s.size} ${sha(readFileSync(path))} ${label.includes(".computer-TIME") ? "" : s.mtimeNs} links:${first}`);
      }
    }
  };
  visit(root, "");
  const top = lstatSync(root, { bigint: true });
  rows.push(`root ${(top.mode & 0o7777n).toString(8)} ${top.mtimeNs}`);
  return rows;
}

function statePicture(root: string, skip: string[] = []): string[] {
  if (!existsSync(root)) return ["absent"];
  const rows: string[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name),
        key = rel ? rel + "/" + name : name;
      if (!rel && skip.includes(name)) continue;
      const s = lstatSync(path);
      if (s.isSymbolicLink()) rows.push(`link ${key} -> ${readlinkSync(path)}`);
      else if (s.isDirectory()) {
        if (name === ".git") {
          rows.push(`git ${key}`);
          continue;
        }
        rows.push(`dir ${key}`);
        visit(path, key);
      } else if (name.endsWith(".lock")) rows.push(`lock ${key}`);
      else {
        const text = readFileSync(path, "utf8")
          .replace(/"stamp":"\d+:\d+:(\d+):(\d+):(\d+):\d+"/g, '"stamp":"$1:$2:$3"')
          .replace(/"rootId":"\d+:\d+"/g, '"rootId":"ROOT"')
          .replace(/\.computer-[0-9TZ-]+\.preserved/g, ".computer-TIME.preserved");
        rows.push(`file ${key} ${(s.mode & 0o7777).toString(8)}`, ...text.split(/(?=\{"entry")/));
      }
    }
  };
  visit(root, "");
  return rows;
}

function bucketPicture(objects: Objects): string[] {
  return [...objects].filter(([k]) => !k.includes("/grants/")).map(([k, v]) => `${k} ${sha(v.bytes)}`).sort();
}

const clean = (run: ToolRun) => ({
  code: run.code,
  stdout: run.stdout.replace(/,"phasesMs":\{[^}]*\}/g, "").replace(/[a-f0-9]{40}(?![a-f0-9])/g, "COMMIT"),
  stderr: run.stderr.replaceAll("folder-progress\n", "").replace(/\.computer-[0-9TZ-]+\.preserved/g, ".computer-TIME.preserved").replace(/\.laterdog-work-update-[A-Za-z0-9]{6}/g, ".laterdog-work-update-XXXXXX"),
});

describe.skipIf(!binary || process.platform !== "linux")("the Rust folder tool matches the node folder tool byte for byte", () => {
  it("gives the same receipts, files, records and stored objects on every step", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "folder-parity-")));
    scratch.push(base);
    const require = createRequire(import.meta.url);
    const esbuild: typeof import("esbuild") = require("esbuild");
    const bundle = join(base, "helper.mjs");
    writeFileSync(bundle, esbuild.buildSync({ entryPoints: [fileURLToPath(new URL("./engine-folder-cli.ts", import.meta.url))], write: false, bundle: true, platform: "node", target: "node24", format: "esm" }).outputFiles[0]!.contents);
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => handleWorkFolder(new Request(url, options), bucketOf(live), "0".repeat(64), FOLDER_STORE_ORIGIN, secret));
    await relayFolderStore();
    const seed = new Map() as Objects;
    useObjects(seed);
    const grant = async (folderId: string, guest = "cmp_parity") => {
      const authority = await workFolderAuthority(secret, "dog", folderId);
      const r = await fetch(FOLDER_STORE_ORIGIN + "/api/work-folders/v1/dog/" + folderId + "/grant", { method: "POST", headers: { authorization: "Bearer " + authority }, body: JSON.stringify({ guestId: guest }) });
      if (!r.ok) throw new Error("grant " + r.status);
      return (await r.json()) as WorkFolderGrant;
    };
    const w = join(base, "w");
    const folder = join(w, "folder"),
      state = join(w, "state"),
      other = join(w, "other"),
      otherState = join(w, "other-state"),
      data = join(w, "data"),
      memory = join(data, ".laterdog", "workspaces", "dog"),
      empty = join(w, "empty"),
      history = join(w, "history");
    const source = join(base, "source");
    mkdirSync(join(source, "src", "deep"), { recursive: true });
    mkdirSync(join(source, "1"), { mode: 0o751 });
    for (let n = 0; n < 4200; n++) writeFileSync(join(source, "src", "deep", `f${String(n).padStart(4, "0")}.txt`), `file ${n}\n`);
    writeFileSync(join(source, "big.bin"), Buffer.alloc(9 * 1024 * 1024 + 17, 7));
    writeFileSync(join(source, "empty.txt"), "");
    writeFileSync(join(source, "1", "2"), "numbered", { mode: 0o640 });
    writeFileSync(join(source, "naïve ünïcode.md"), "accents");
    linkSync(join(source, "1", "2"), join(source, "twin"));
    symlinkSync("src/deep/f0001.txt", join(source, "relative-link"));
    symlinkSync(join(source, "empty.txt"), join(source, "absolute-inside"));
    symlinkSync("/etc/hostname", join(source, "absolute-outside"));
    at(join(source, "big.bin"), 1700000000.123456);
    at(join(source, "1", "2"), 1600000000.5);
    settleTimes(source, 1650000000.25);
    const project = await grant("project");
    await publishInitialWorkFolder(source, new FolderStore(project, () => {}));
    const memorySeed = join(base, "memory-seed");
    mkdirSync(join(memorySeed, "memory"), { recursive: true });
    writeFileSync(join(memorySeed, "MEMORY.md"), "current", { mode: 0o600 });
    writeFileSync(join(memorySeed, "memory", "topic.md"), "topic", { mode: 0o640 });
    settleTimes(memorySeed, 1660000000);
    const dog = await grant("dog");
    await publishInitialWorkFolder(memorySeed, new FolderStore(dog, () => {}));
    const emptySeed = join(base, "empty-seed");
    mkdirSync(emptySeed);
    at(emptySeed, 1670000000);
    const blank = await grant("blank");
    await publishInitialWorkFolder(emptySeed, new FolderStore(blank, () => {}));
    const otherGrant = await grant("project", "cmp_other");
    const shared = join(base, "w", "data", "reflow");
    const sharedSeed = join(base, "shared-seed");
    mkdirSync(join(sharedSeed, "fixtures"), { recursive: true });
    writeFileSync(join(sharedSeed, "fixtures", "answer"), "project proof");
    settleTimes(sharedSeed, 1680000000);
    const sharedGrant = await grant("project-" + folderHash(shared));
    await publishInitialWorkFolder(sharedSeed, new FolderStore(sharedGrant, () => {}));
    const taskSeed = join(base, "task-seed");
    mkdirSync(taskSeed);
    symlinkSync(join(shared, "fixtures", "answer"), join(taskSeed, "shared"));
    writeFileSync(join(taskSeed, "notes"), "task");
    settleTimes(taskSeed, 1681000000);
    const taskGrant = await grant("task-parity");
    await publishInitialWorkFolder(taskSeed, new FolderStore(taskGrant, () => {}));
    const sudo = (await runFolderTool("sudo", ["-n", "true"], "").catch(() => ({ code: 1 }))).code === 0;
    const frozen = copy(seed);

    async function world(command: string[]) {
      rmSync(w, { recursive: true, force: true });
      mkdirSync(w);
      const objects = copy(frozen);
      useObjects(objects);
      const steps: { name: string; run: ReturnType<typeof clean>; folder: string[]; state: string[]; bucket?: string[] }[] = [];
      const tool = async (name: string, args: string[], input = "", env: NodeJS.ProcessEnv = {}, root = folder, keepBucket = true) => {
        const run = await runFolderTool(command[0]!, [...command.slice(1), ...args], input, env);
        const fresh = root.endsWith("/deleted") || root.endsWith("/never");
        const timed = (rows: string[]) => (keepBucket ? rows : rows.map((row) => row.replace(/\b(?:17[5-9]|1[89]\d)\d{16}\b/g, "NOW").replace(/\b(?:17[5-9]|1[89]\d)\d{10}(\.\d+)?\b/g, "NOW").replace(/\b[a-f0-9]{64}\b/g, "HASH")));
        const cleaned = clean(run);
        steps.push({ name, run: keepBucket ? cleaned : { ...cleaned, stdout: cleaned.stdout.replace(/[a-f0-9]{24}COMMIT/g, "HASH") }, folder: timed(folderPicture(root).map((row) => (fresh && row.startsWith("root ") ? row.replace(/ \d+$/, " made-now") : row))), state: timed(statePicture(w, ["folder", "other", "other-state"])), ...(keepBucket ? { bucket: bucketPicture(objects) } : {}) });
        return run;
      };
      const input = (g: WorkFolderGrant) => JSON.stringify({ grant: g });
      await tool("first checkout", ["hydrate", folder, state], input(project));
      writeFileSync(join(folder, "src", "deep", "f0002.txt"), "changed on the computer\n");
      rmSync(join(folder, "src", "deep", "f0003.txt"));
      writeFileSync(join(folder, "added.txt"), "added");
      chmodSync(join(folder, "1", "2"), 0o600);
      mkdirSync(join(folder, "made"), { mode: 0o700 });
      symlinkSync("../added.txt", join(folder, "made", "up"));
      linkSync(join(folder, "added.txt"), join(folder, "made", "again"));
      leaveFifo(join(folder, "made", "queue"));
      leaveSocket(join(folder, "made", "job.sock"));
      lutimesSync(join(folder, "made", "up"), 1690000000.5, 1690000000.5);
      at(join(folder, "added.txt"), 1690000000.999);
      at(join(folder, "src", "deep", "f0002.txt"), 1690000001.001);
      settleTimes(folder, 1690000002);
      await tool("checkpoint", ["checkpoint", folder, state], input(project));
      await tool("quiet checkpoint", ["checkpoint", folder, state], input(project));
      mkdirSync(other);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      writeFileSync(join(other, "from-another.txt"), "another computer");
      at(join(other, "from-another.txt"), 1691000000);
      settleTimes(other, 1691000001);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      writeFileSync(join(folder, "unsaved.txt"), "saved at sleep");
      at(join(folder, "unsaved.txt"), 1692000000);
      at(folder, 1692000001);
      await tool("save at sleep", ["save-locked", folder, state], "");
      await tool("checkout after a remote change", ["locked", folder, state], "");
      await tool("turn files take", ["turn-files", Buffer.from(JSON.stringify({ op: "take", botId: "dog", root: folder, cwd: folder, value: "pin-1", label: "turn" })).toString("base64url")], "", { LATERDOG_HOME: history });
      writeFileSync(join(folder, "during-turn.txt"), "turn");
      at(join(folder, "during-turn.txt"), 1692500000);
      at(folder, 1692500001);
      const shadowGit = join(history, "checkpoints", "dog", folderHash(folder).slice(0, 16), ".git");
      const hash = (await runFolderTool("git", ["--git-dir", shadowGit, "rev-parse", "HEAD"], "")).stdout.trim();
      await tool("turn files diff", ["turn-files", Buffer.from(JSON.stringify({ op: "diff", botId: "dog", root: folder, cwd: folder, value: hash })).toString("base64url")], "", { LATERDOG_HOME: history });
      await tool("turn files release", ["turn-files", Buffer.from(JSON.stringify({ op: "release", botId: "dog", root: folder, cwd: folder, value: "pin-1" })).toString("base64url")], "", { LATERDOG_HOME: history });
      rmSync(join(folder, "during-turn.txt"));
      at(folder, 1692000001);
      await tool("memory first checkout", ["locked", memory, state], input(dog), { LATERDOG_FOLDER_DATA_ROOT: data }, memory);
      await tool("empty checkout", ["locked", empty, state], input(blank), {}, empty);
      await tool("retire an empty folder", ["retire-empty", empty, state], "", {}, empty);
      await tool("retire again", ["retire-empty", empty, state], "", {}, empty);
      await tool("checkout of a deleted folder", ["locked", join(w, "deleted"), state], input(blank), {}, join(w, "deleted"));
      await tool("unknown operation", ["nonsense", folder], "");
      await tool("refused folder", ["locked", "/", state], input(project));
      await tool("capability too large", ["locked", folder, state], "x".repeat(40000));
      await tool("no capability and no record", ["locked", join(w, "never"), state], "", {}, join(w, "never"));
      if (sudo) {
        const task = join(data, ".laterdog", "task-workspaces", "dog", "parity");
        const dataEnv = { LATERDOG_FOLDER_DATA_ROOT: data };
        await tool("shared project checkout", ["locked", shared, state], input(sharedGrant), dataEnv, shared);
        await tool("task linked to the project", ["locked", task, state], JSON.stringify({ grant: taskGrant, linkProjects: [shared] }), dataEnv, task);
        writeFileSync(join(shared, "fixtures", "late"), "member's last edit");
        at(join(shared, "fixtures", "late"), 1682000000);
        settleTimes(shared, 1682000001);
        const identity = Buffer.from(JSON.stringify({ uri: sharedGrant.baseUrl, guest: sharedGrant.guestId })).toString("base64url");
        await tool("release a member", ["release-member", shared, state, identity], "", dataEnv, shared);
        await tool("task after the release", ["locked", task, state], "", dataEnv, task);
      }
      writeFileSync(join(other, "src", "deep", "f0010.txt"), "remote side");
      at(join(other, "src", "deep", "f0010.txt"), 1693000000);
      settleTimes(other, 1693000001);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      writeFileSync(join(folder, "src", "deep", "f0010.txt"), "local side");
      at(join(folder, "src", "deep", "f0010.txt"), 1693000002);
      settleTimes(folder, 1693000003);
      await tool("conflict kept aside", ["checkpoint", folder, state], input(project), {}, folder, false);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      mkdirSync(join(other, "dropped", "inner"), { recursive: true });
      for (const [name, seconds] of [["inner/status.md", 1694000000], ["kept.ts", 1694000001]] as const) {
        writeFileSync(join(other, "dropped", name), name);
        at(join(other, "dropped", name), seconds);
      }
      settleTimes(other, 1694000002);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      await tool("a new folder arrives", ["checkpoint", folder, state], input(project), {}, folder, false);
      writeFileSync(join(other, "dropped", "inner", "status.md"), "rewritten on the other computer");
      at(join(other, "dropped", "inner", "status.md"), 1695000000);
      settleTimes(other, 1695000001);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      rmSync(join(folder, "dropped"), { recursive: true });
      settleTimes(folder, 1695000002);
      await tool("a deleted folder the other side changed comes back", ["checkpoint", folder, state], input(project), {}, folder, false);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      rmSync(join(other, "made"), { recursive: true });
      writeFileSync(join(other, "over-fifo"), "saved");
      at(join(other, "over-fifo"), 1696000000);
      mkdirSync(join(other, "over-socket"));
      writeFileSync(join(other, "over-socket", "kept"), "saved");
      at(join(other, "over-socket", "kept"), 1696000001);
      settleTimes(other, 1696000002);
      await syncFolder({ path: other, grant: otherGrant }, otherState);
      leaveFifo(join(folder, "over-fifo"));
      leaveSocket(join(folder, "over-socket"));
      settleTimes(folder, 1696000003);
      await tool("the saved copy takes the place of sockets and FIFOs", ["checkpoint", folder, state], input(project), {}, folder, false);
      return steps;
    }

    const node = await world([process.execPath, bundle]);
    const rust = await world([binary!]);
    expect(rust.map((s) => s.name)).toEqual(node.map((s) => s.name));
    for (let i = 0; i < node.length; i++) {
      const left = node[i]!,
        right = rust[i]!;
      expect({ step: right.name, folder: right.folder }).toEqual({ step: left.name, folder: left.folder });
      expect({ step: right.name, state: right.state }).toEqual({ step: left.name, state: left.state });
      expect({ step: right.name, ...right.run }).toEqual({ step: left.name, ...left.run });
      expect({ step: right.name, bucket: right.bucket }).toEqual({ step: left.name, bucket: left.bucket });
    }
    expect(node.find((s) => s.name === "checkpoint")!.run.code).toBe(0);
    expect(node.find((s) => s.name === "conflict kept aside")!.folder.some((row) => row.includes(".computer-TIME.preserved"))).toBe(true);
    expect(node.find((s) => s.name === "retire an empty folder")!.run.stdout).toBe('{"ok":true}\n');
    expect(node.find((s) => s.name === "turn files take")!.run.stdout).toMatch(/^\{"result":"COMMIT"\}\n$/);
    expect(node.find((s) => s.name === "turn files diff")!.run.stdout).toBe('{"result":{"changed":[],"added":["during-turn.txt"],"deleted":[]}}\n');
    const back = node.find((s) => s.name === "a deleted folder the other side changed comes back")!;
    expect(back.run.code).toBe(0);
    expect(back.folder.filter((row) => row.startsWith("file dropped/")).map((row) => row.split(" ")[1])).toEqual(["dropped/inner/status.md", "dropped/kept.ts"]);
    const specials = (rows: string[]) => rows.filter((row) => /^(fifo|socket) /.test(row));
    expect(specials(node.find((s) => s.name === "checkpoint")!.folder)).toEqual(["socket made/job.sock", "fifo made/queue"]);
    const cleared = node.find((s) => s.name === "the saved copy takes the place of sockets and FIFOs")!;
    expect(cleared.run.code).toBe(0);
    expect(specials(cleared.folder)).toEqual([]);
    expect(cleared.folder.filter((row) => /^(file|dir) (made|over-)/.test(row)).map((row) => row.split(" ")[1])).toEqual(["over-fifo", "over-socket", "over-socket/kept"]);
    if (sudo) expect(node.find((s) => s.name === "release a member")!.run.stdout).toContain('{"released":true}');
  }, 600_000);
});
