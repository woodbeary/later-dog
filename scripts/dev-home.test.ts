import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { list } from "tar";
import { DEV_CODE_HAND_OVER_MS } from "../deploy/laterdog/home/runtime/dev-code.mjs";
import { archiveProblems, packServer, bucketFor, bundleKey, confirmSwitch, DEV_BUCKET, HOME_BUCKET, HOME_SETTLE_MS, holdsLiveCode, OLDER_IMAGE_WAIT_MS, pointerCommit, pointerFor, POINTER_KEY, pushOnSave, runsThisCode, READY_AFTER_DRAIN_MS, READY_TIMEOUT_MS, waitForNewServer, watchedChange } from "./dev-home.mjs";

describe("pushing server code to test homes", () => {
  it("writes only to the test bucket, under the keys test homes read", () => {
    expect(DEV_BUCKET).toBe("laterdog-homes-test");
    expect(POINTER_KEY).toBe("dev-code/current.json");
    expect(bundleKey("a".repeat(64))).toBe(`dev-code/${"a".repeat(64)}.tgz`);
  });

  it("names each push by what it holds, when, and the commit it was built from", () => {
    expect(pointerFor("c".repeat(64), "6259f1c+local", new Date("2026-10-23T23:00:00Z"))).toEqual({
      hash: "c".repeat(64), label: "6259f1c+local", at: "2026-10-23T23:00:00.000Z",
    });
    expect(pointerFor("c".repeat(64), "6259f1c", new Date("2026-10-23T23:00:00Z"), "6259f1c".padEnd(40, "0"))).toEqual({
      hash: "c".repeat(64), label: "6259f1c", at: "2026-10-23T23:00:00.000Z", commit: "6259f1c".padEnd(40, "0"),
    });
  });

  it("pushes on server source changes, not on tests or installed packages", () => {
    expect(watchedChange("laterdog/shared-join.ts")).toBe(true);
    expect(watchedChange("model-catalog/models-dev.snapshot.json")).toBe(true);
    expect(watchedChange("laterdog/shared-join.test.ts")).toBe(false);
    expect(watchedChange("node_modules/x/index.ts")).toBe(false);
    expect(watchedChange("notes.md")).toBe(false);
    expect(watchedChange(null)).toBe(false);
  });
});

describe("pushing server code from later.dog Dev to the person's own home", () => {
  it("writes a test home's code to the test bucket and a real home's to the homes bucket", () => {
    expect(bucketFor("https://hdd7dd0f8e579ef57f10290f4-hometest.later.dog")).toBe(DEV_BUCKET);
    expect(bucketFor("https://he6e3bd4d404f3dfb6be1a40b-home.later.dog/")).toBe(HOME_BUCKET);
    expect(HOME_BUCKET).toBe("laterdog-homes");
  });

  it("publishes the pointer without waiting for dogs to stop, leaving the drain to the home runtime", () => {
    const source = readFileSync(new URL("./dev-home.mjs", import.meta.url), "utf8");
    const publishBody = source.slice(source.indexOf("export async function publish"), source.indexOf("export async function confirmSwitch"));
    expect(source).not.toMatch(/waitUntilIdle|busyNow|api\/bots/);
    expect(publishBody.indexOf("POINTER_KEY")).toBeGreaterThan(-1);
    expect(publishBody).not.toMatch(/\b(?:wait\w*|idle|busy)/i);
  });

  it("leaves a home alone when it already runs the server and shared code this checkout has", async () => {
    const release = { hash: "a".repeat(64), label: "main 72c6988da a change", at: "2026-12-13T00:27:50.000Z", commit: "7".repeat(40), id: "rel-777777777777" };
    const asked: string[] = [];
    const same = { changedSince: async (commit: string) => { asked.push(commit); return false; }, edited: async () => false };
    expect(await runsThisCode(release, same)).toBe(true);
    expect(asked).toEqual([release.commit]);
    expect(await runsThisCode(release, { ...same, edited: async () => true })).toBe(false);
    expect(await runsThisCode(release, { ...same, changedSince: async () => true })).toBe(false);
    expect(await runsThisCode({ ...release, label: "72c6988da+local" }, same)).toBe(false);
    expect(await runsThisCode({ hash: "b".repeat(64), label: "startup fix" }, same)).toBe(false);
    expect(await runsThisCode(null, same)).toBe(false);
  });

  it("checks that a save changes the home's code only when watching, so a push asked for by name always goes", () => {
    const source = readFileSync(new URL("./dev-home.mjs", import.meta.url), "utf8");
    const watchBody = source.slice(source.indexOf("function watchAndPush"), source.indexOf("async function main"));
    expect(watchBody).toContain("publish({ account, sessionFile, onlyNewCode: true })");
    expect(source.slice(source.indexOf("export async function push("), source.indexOf("export async function off"))).not.toContain("onlyNewCode");
  });

  it("pushes to a real home only from a checkout that holds the code the home runs", async () => {
    const live = { hash: "d".repeat(64), label: "ed4a1ae11+local", at: "2026-11-28T21:09:00.000Z", commit: "ed4a1ae11".padEnd(40, "1") };
    const asked: string[] = [];
    expect(await holdsLiveCode(live, async (commit: string) => { asked.push(commit); return true; })).toEqual({ ok: true });
    expect(asked).toEqual([live.commit]);
    expect(await holdsLiveCode(live, async () => false)).toEqual({ ok: false, why: `the home runs ed4a1ae11+local (${"d".repeat(12)}), built from ed4a1ae11111, which this checkout does not contain` });
    expect(await holdsLiveCode(null, async () => false)).toEqual({ ok: true });
  });

  it("finds the commit in older pointers by their label, and refuses one that names none", async () => {
    expect(pointerCommit({ label: "capacity-bfc017d6e170df9af9b9294262b7fec7bfcd074f" })).toBe("bfc017d6e170df9af9b9294262b7fec7bfcd074f");
    expect(pointerCommit({ label: "26912e4bf+local" })).toBe("26912e4bf");
    expect(pointerCommit({ label: "startup-1 fix" })).toBeNull();
    expect((await holdsLiveCode({ hash: "e".repeat(64), label: "startup-1 fix" }, async () => true)).ok).toBe(false);
  });

  it("waits for saves to a real home to settle for two minutes, so a burst of edits is one switch", () => {
    expect(HOME_SETTLE_MS).toBe(120_000);
  });

  it("allows the runtime's full drain plus the restart before calling a switch late, from the runtime's own constant", () => {
    const source = readFileSync(new URL("./dev-home.mjs", import.meta.url), "utf8");
    expect(source).not.toMatch(/\d\s*\*\s*60_000/);
    expect(DEV_CODE_HAND_OVER_MS).toBe(0);
    expect(READY_TIMEOUT_MS).toBe(DEV_CODE_HAND_OVER_MS + READY_AFTER_DRAIN_MS + OLDER_IMAGE_WAIT_MS);
  });

  it("measures the wait from the moment the pointer was published, so an earlier delay cannot expire it", async () => {
    let clock = 20 * 60_000;
    const pids = [10, 10, 10, 11];
    const pid = await waitForNewServer({ read: async () => pids.shift()!, before: 10, since: clock, now: () => clock, wait: async (ms: number) => { clock += ms; }, everyMs: 60_000 });
    expect(pid).toBe(11);
    expect(clock).toBe(20 * 60_000 + 3 * 60_000);
  });

  it("gives up only after the drain and restart window has passed since publishing", async () => {
    let clock = 0;
    const pid = await waitForNewServer({ read: async () => 10, before: 10, since: 0, now: () => clock, wait: async (ms: number) => { clock += ms; }, everyMs: 30_000 });
    expect(pid).toBeNull();
    expect(clock).toBe(READY_TIMEOUT_MS);
  });

  it("does not claim a switch when the home was not answering before the push or still reports the old server", async () => {
    const lines: string[] = [];
    const home = { url: "https://h-home.later.dog", token: "t" };
    const unknown = await confirmSwitch({ hash: "h", home, before: null, published: 0, who: "h" }, { read: async () => 7, log: (l: string) => lines.push(l) });
    expect(unknown).toEqual({ hash: "h" });
    let clock = 0;
    const stale = await confirmSwitch({ hash: "h", home, before: 7, published: 0, who: "h" }, { read: async () => 7, log: (l: string) => lines.push(l), now: () => clock, wait: async (ms: number) => { clock += ms; }, everyMs: 60_000 });
    expect(stale).toEqual({ hash: "h" });
    expect(lines.join("\n")).not.toContain("server pid changed");
    expect(lines[1]).toContain("switch not confirmed")
    expect(lines.join("\n")).not.toContain("old server")
    const silent: string[] = [];
    let tick = 0;
    await confirmSwitch({ hash: "h", home, before: 7, published: 0, who: "h" }, { read: async () => null, log: (l: string) => silent.push(l), now: () => tick, wait: async (ms: number) => { tick += ms; }, everyMs: 60_000 });
    expect(silent).toHaveLength(1);
    expect(silent[0]).toContain("switch not confirmed");
    expect(silent[0]).not.toContain("old server");;
  });

  it("reports the new server only after its pid differs from the one before the push", async () => {
    const lines: string[] = [];
    const home = { url: "https://h-home.later.dog", token: "t" };
    const result = await confirmSwitch({ hash: "h", home, before: 7, published: 0, who: "h" }, { read: async () => 8, log: (l: string) => lines.push(l), now: () => 5_000 });
    expect(result).toEqual({ hash: "h", pid: 8 });
    expect(lines).toEqual(["h server pid changed to 8 5 s after the push; that this exact code (h) is the one running needs separate qualification"]);
    expect(lines.join("\n")).not.toMatch(/running it|is running/);
  });

  it("stops without reporting success when cancelled", async () => {
    const lines: string[] = [];
    const home = { url: "https://h-home.later.dog", token: "t" };
    const controller = new AbortController();
    const waiting = confirmSwitch({ hash: "h", home, before: 7, published: Date.now(), who: "h" }, { read: async () => 7, log: (l: string) => lines.push(l), signal: controller.signal, everyMs: 60_000 });
    controller.abort();
    await expect(waiting).rejects.toThrow("stopped");
    expect(lines).toEqual([]);
  });

  it("does not report a changed pid when cancelled during the read", async () => {
    const lines: string[] = [];
    const home = { url: "https://h-home.later.dog", token: "t" };
    const controller = new AbortController();
    let release: (pid: number) => void = () => {};
    const waiting = confirmSwitch({ hash: "h", home, before: 7, published: Date.now(), who: "h" }, { read: () => new Promise<number>((resolve) => { release = resolve; }), log: (l: string) => lines.push(l), signal: controller.signal });
    controller.abort();
    release(8);
    await expect(waiting).rejects.toThrow("stopped");
    expect(lines).toEqual([]);
  });

  it("stops before reading when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const home = { url: "https://h-home.later.dog", token: "t" };
    await expect(confirmSwitch({ hash: "h", home, before: 7, published: Date.now(), who: "h" }, { read: async () => 8, log: () => {}, signal: controller.signal })).rejects.toThrow("stopped");
  });

  it("surfaces a failing read instead of reporting success", async () => {
    const home = { url: "https://h-home.later.dog", token: "t" };
    await expect(confirmSwitch({ hash: "h", home, before: 7, published: Date.now(), who: "h" }, { read: async () => { throw new Error("boom"); } })).rejects.toThrow("boom");
  });

  it("folds saves made during a push into one more push", async () => {
    let pushes = 0;
    let release = () => {};
    const pushNow = () => new Promise<void>((resolve) => { pushes += 1; release = resolve; });
    const save = pushOnSave(pushNow, { settleMs: 0, log: () => {} });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    save();
    await tick();
    expect(pushes).toBe(1);
    save(); await tick(); save(); await tick(); save(); await tick();
    expect(pushes).toBe(1);
    release();
    await tick();
    expect(pushes).toBe(2);
    release();
    await tick();
    expect(pushes).toBe(2);
  });
});

describe("packing the server bundle a home unpacks and starts as its service user", () => {
  function builtServer(files: string[], { file: fileMode = 0o700, folder: folderMode = 0o700, script: scriptMode = 0o700 } = {}) {
    const root = mkdtempSync(join(tmpdir(), "laterdog-pack-"));
    const dist = join(root, "dist-server");
    mkdirSync(join(dist, "laterdog"), { recursive: true });
    for (const file of files) {
      const script = file === "mcp-server.js";
      mkdirSync(dirname(join(dist, file)), { recursive: true });
      writeFileSync(join(dist, file), script ? "#!/usr/bin/env node\nexport {};\n" : "export {};\n");
      chmodSync(join(dist, file), script ? scriptMode : fileMode);
    }
    chmodSync(join(dist, "laterdog"), folderMode);
    chmodSync(dist, folderMode);
    return { root, dist };
  }

  function archiveOf(root: string, { bytes }: { bytes: Buffer }) {
    const archive = join(root, "packed.tgz");
    writeFileSync(archive, bytes);
    return archive;
  }

  async function modes(archive: string) {
    const seen: Record<string, number> = {};
    await list({ file: archive, onReadEntry: (entry) => { seen[entry.path] = entry.mode & 0o7777; } });
    return seen;
  }

  it("ships folders and files the service user can read, whatever modes the build folder reports", async () => {
    const { root } = builtServer(["cloud-home-start.js", "index.js", "laterdog/main.js", "._index.js"]);
    try {
      const packed = await packServer(root, { id: "rel-test", label: "test", commit: "a".repeat(40) });
      const archive = archiveOf(root, packed);
      const seen = await modes(archive);
      expect(seen["./"]).toBe(0o755);
      expect(seen["./laterdog/"]).toBe(0o755);
      expect(seen["./index.js"]).toBe(0o644);
      expect(seen["./release.json"]).toBe(0o644);
      expect(Object.keys(seen)).not.toContain("./._index.js");
      expect(await archiveProblems(archive)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gives each entry the same mode from the same tree, whatever modes the build folder reports", async () => {
    const files = ["cloud-home-start.js", "index.js", "laterdog/main.js", "mcp-server.js"];
    const owned = builtServer(files);
    const usual = builtServer(files, { file: 0o644, folder: 0o755, script: 0o755 });
    try {
      const fromOwned = await modes(archiveOf(owned.root, await packServer(owned.root, undefined)));
      const fromUsual = await modes(archiveOf(usual.root, await packServer(usual.root, undefined)));
      expect(fromOwned).toEqual(fromUsual);
      expect(fromOwned["./mcp-server.js"]).toBe(0o755);
      expect(fromOwned["./laterdog/main.js"]).toBe(0o644);
      expect(fromOwned["./laterdog/"]).toBe(0o755);
    } finally {
      rmSync(owned.root, { recursive: true, force: true });
      rmSync(usual.root, { recursive: true, force: true });
    }
  });

  it("names an archive whose folder the service user cannot enter", async () => {
    const { root, dist } = builtServer(["cloud-home-start.js", "index.js"]);
    try {
      const archive = join(root, "owner-only.tgz");
      execFileSync("tar", ["-czf", archive, "-C", dist, "."]);
      expect((await archiveProblems(archive)).join("; ")).toContain("cannot enter");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a bundle without the launcher's server entry before anything is uploaded", async () => {
    const { root } = builtServer(["cloud-home-start.js"]);
    try {
      await expect(packServer(root, undefined)).rejects.toThrow("index.js is missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves nothing in the temporary folder, whether it packs the bundle or refuses it", async () => {
    const whole = builtServer(["cloud-home-start.js", "index.js"]);
    const partial = builtServer(["cloud-home-start.js"]);
    const scratch = mkdtempSync(join(tmpdir(), "laterdog-pack-tmp-"));
    vi.stubEnv("TMPDIR", scratch);
    try {
      expect(tmpdir()).toBe(scratch);
      const packed = await packServer(whole.root, undefined);
      expect(createHash("sha256").update(packed.bytes).digest("hex")).toBe(packed.hash);
      await expect(packServer(partial.root, undefined)).rejects.toThrow("index.js is missing");
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      for (const folder of [whole.root, partial.root, scratch]) rmSync(folder, { recursive: true, force: true });
    }
  });

  it("ships a release's window beside its server, readable by the service user", async () => {
    const { root } = builtServer(["cloud-home-start.js", "index.js", "window/index.html", "window/assets/app.js"]);
    try {
      const packed = await packServer(root, { id: "rel-test", label: "test", commit: "a".repeat(40) }, { window: true });
      const seen = await modes(archiveOf(root, packed));
      expect(seen["./window/"]).toBe(0o755);
      expect(seen["./window/index.html"]).toBe(0o644);
      expect(seen["./window/assets/app.js"]).toBe(0o644);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a window folder out of a bundle that is not a release, so a save from a checkout never ships a stale window", async () => {
    const { root } = builtServer(["cloud-home-start.js", "index.js", "window/index.html", "window/assets/app.js", "windows-notes.js"]);
    try {
      const seen = await modes(archiveOf(root, await packServer(root, undefined)));
      expect(Object.keys(seen).filter((name) => name.startsWith("./window/"))).toEqual([]);
      expect(seen["./windows-notes.js"]).toBe(0o644);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a release whose window was not built before anything is uploaded", async () => {
    const { root } = builtServer(["cloud-home-start.js", "index.js"]);
    try {
      await expect(packServer(root, { id: "rel-test", label: "test", commit: "a".repeat(40) }, { window: true })).rejects.toThrow("window/index.html is missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
