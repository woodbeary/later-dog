import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSnapshotCache, instanceTouchedBy } from "./snapshot-cache.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe("account status for the accounts list", () => {
  it("always checks again, and a quick check answers with what it found", async () => {
    const cache = createSnapshotCache<string>({ waitMs: 200 });
    const owner = {};
    let state = "signed out";
    await expect(cache.read("codex", owner, async () => state)).resolves.toBe("signed out");
    state = "signed in";
    await expect(cache.read("codex", owner, async () => state)).resolves.toBe("signed in");
  });

  it("answers with the last check when a new one is slow, and keeps the slow result for next time", async () => {
    const cache = createSnapshotCache<string>({ waitMs: 50 });
    const owner = {};
    await cache.read("grok", owner, async () => "ready");
    const started = Date.now();
    await expect(cache.read("grok", owner, () => later(300, "ready again"))).resolves.toBe("ready");
    expect(Date.now() - started).toBeLessThan(250);
    await later(350, null);
    await expect(cache.read("grok", owner, () => later(300, "third"))).resolves.toBe("ready again");
  });

  it("waits for the check when there is nothing recent to show: first open, a forgotten account, an old answer or a replaced account", async () => {
    let at = 0;
    const cache = createSnapshotCache<string>({ now: () => at, waitMs: 10, keptMs: 1_000 });
    const owner = {};
    await expect(cache.read("claude", owner, () => later(40, "first"))).resolves.toBe("first");
    cache.forget("claude");
    await expect(cache.read("claude", owner, () => later(40, "after sign-in"))).resolves.toBe("after sign-in");
    at = 2_000;
    await expect(cache.read("claude", owner, () => later(40, "after a while"))).resolves.toBe("after a while");
    await expect(cache.read("claude", {}, () => later(40, "new account"))).resolves.toBe("new account");
  });

  it("runs one check at a time for an account", async () => {
    const cache = createSnapshotCache<string>();
    const owner = {};
    let checks = 0;
    const take = () => { checks += 1; return later(20, "ready"); };
    await expect(Promise.all([cache.read("kimi", owner, take), cache.read("kimi", owner, take)])).resolves.toEqual(["ready", "ready"]);
    expect(checks).toBe(1);
  });

  it("answers at once for an account whose checks are slow, and still checks behind it", async () => {
    const cache = createSnapshotCache<string>({ waitMs: 50, slowMs: 100, recheckSlowMs: 0 });
    const owner = {};
    await cache.read("claude", owner, () => later(120, "signed in"));
    const started = Date.now();
    await expect(cache.read("claude", owner, () => later(120, "signed in, new usage"))).resolves.toBe("signed in");
    expect(Date.now() - started).toBeLessThan(40);
    await later(160, null);
    await expect(cache.read("claude", owner, () => later(120, "later"))).resolves.toBe("signed in, new usage");
  });

  it("runs a slow account's check at most every half minute, so opening the app does not keep spawning CLIs", async () => {
    let at = 0;
    let checks = 0;
    const cache = createSnapshotCache<string>({ now: () => at, waitMs: 50, slowMs: 100 });
    const owner = {};
    const slow = async () => { checks += 1; at += 2_000; return `check ${checks}`; };
    await expect(cache.read("codex", owner, slow)).resolves.toBe("check 1");
    at += 10_000;
    await expect(cache.read("codex", owner, slow)).resolves.toBe("check 1");
    expect(checks).toBe(1);
    at += 30_000;
    await expect(cache.read("codex", owner, slow)).resolves.toBe("check 1");
    await later(0, null);
    expect(checks).toBe(2);
    cache.forget("codex");
    await expect(cache.read("codex", owner, slow)).resolves.toBe("check 3");
  });

  it("keeps the last answers across a restart for the same account only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snapshot-cache-"));
    dirs.push(dir);
    const file = join(dir, "account-snapshots.json");
    const identity = (owner: object) => (owner as { name: string }).name;
    const before = createSnapshotCache<string>({ waitMs: 50, file, identity });
    await before.read("claude", { name: "claude:claudeAgent" }, async () => "signed in as ada");
    await later(1_200, null);
    const after = createSnapshotCache<string>({ waitMs: 50, file, identity });
    const started = Date.now();
    await expect(after.read("claude", { name: "claude:claudeAgent" }, () => later(300, "fresh"))).resolves.toBe("signed in as ada");
    expect(Date.now() - started).toBeLessThan(200);
    const another = createSnapshotCache<string>({ waitMs: 50, file, identity });
    await expect(another.read("claude", { name: "claude:codex" }, () => later(30, "a different engine"))).resolves.toBe("a different engine");
  });

  it("saves answers off the main thread, one write at a time, ending with the latest answers and no leftover files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snapshot-cache-"));
    dirs.push(dir);
    const file = join(dir, "account-snapshots.json");
    const identity = (owner: object) => (owner as { name: string }).name;
    const cache = createSnapshotCache<string>({ waitMs: 50, file, identity });
    await cache.read("claude", { name: "claude:claudeAgent" }, async () => "first");
    await later(1_100, null);
    cache.forget("claude");
    await cache.read("claude", { name: "claude:claudeAgent" }, async () => "second");
    await cache.read("codex", { name: "codex:codex" }, async () => "third");
    await later(1_200, null);
    expect(Object.fromEntries(Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, { snapshot: string }>).map(([id, saved]) => [id, saved.snapshot])))
      .toEqual({ claude: "second", codex: "third" });
    expect(readdirSync(dir)).toEqual(["account-snapshots.json"]);
  });

  it("after a restart answers at once from the saved check of a slow account, and checks it again straight away", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snapshot-cache-"));
    dirs.push(dir);
    const file = join(dir, "account-snapshots.json");
    const identity = (owner: object) => (owner as { name: string }).name;
    const before = createSnapshotCache<string>({ waitMs: 50, slowMs: 100, file, identity });
    await before.read("claude", { name: "claude:claudeAgent" }, () => later(150, "signed out"));
    await later(1_200, null);
    const after = createSnapshotCache<string>({ waitMs: 50, slowMs: 100, file, identity });
    const owner = { name: "claude:claudeAgent" };
    let checks = 0;
    await expect(after.read("claude", owner, async () => { checks += 1; return "signed in"; })).resolves.toBe("signed out");
    await later(0, null);
    expect(checks).toBe(1);
    await expect(after.read("claude", owner, async () => "signed in again")).resolves.toBe("signed in again");
  });

  it("keeps showing an account's last answer while its program is still starting after a restart, and takes the next real answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snapshot-cache-"));
    dirs.push(dir);
    const file = join(dir, "account-snapshots.json");
    const identity = (owner: object) => (owner as { name: string }).name;
    const settled = (snapshot: string) => snapshot !== "still starting";
    const before = createSnapshotCache<string>({ waitMs: 50, slowMs: 100, file, identity, settled });
    await before.read("claude", { name: "claude:claudeAgent" }, () => later(150, "signed in"));
    await later(1_200, null);
    const after = createSnapshotCache<string>({ waitMs: 50, slowMs: 100, file, identity, settled });
    const owner = { name: "claude:claudeAgent" };
    await expect(after.read("claude", owner, () => later(150, "still starting"))).resolves.toBe("signed in");
    await later(200, null);
    await expect(after.read("claude", owner, () => later(150, "still starting"))).resolves.toBe("signed in");
    await later(200, null);
    await expect(after.read("claude", owner, async () => "signed in, checked")).resolves.toBe("signed in");
    await later(0, null);
    await expect(after.read("claude", owner, async () => "signed in, checked")).resolves.toBe("signed in, checked");
  });

  it("shows a still-starting answer only when there is nothing earlier to show", async () => {
    const cache = createSnapshotCache<string>({ waitMs: 200, settled: (snapshot) => snapshot !== "still starting" });
    await expect(cache.read("codex", {}, async () => "still starting")).resolves.toBe("still starting");
  });

  it("knows which account a request to an account's own route changes", () => {
    expect(instanceTouchedBy("/api/instances/claude-2/auth/complete")).toBe("claude-2");
    expect(instanceTouchedBy("/api/instances/codex/install")).toBe("codex");
    expect(instanceTouchedBy("/api/instances")).toBeNull();
    expect(instanceTouchedBy("/api/bots/rex/messages")).toBeNull();
  });
});

