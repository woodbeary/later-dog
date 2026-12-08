import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { RunBox, SyncRunFolder } from "./computer-runs.ts";
import { coalesceFolderSyncs } from "./folder-sync-coalesce.ts";
import type { FolderScope } from "./work-folder-locations.ts";

const box = { computerId: "cmp_1" } as RunBox;
const scope = { path: "/data/workspaces/dog/chat", owner: "dog", id: "chat" } as unknown as FolderScope;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function computerLock(holdMs: number) {
  const ops: Array<{ action: string; start: number; end: number }> = [];
  let held = Promise.resolve();
  let inside = 0;
  let most = 0;
  const sync: SyncRunFolder = (_box, _botId, _scope, action) => {
    const mine = held.then(async () => {
      inside += 1;
      most = Math.max(most, inside);
      const start = Date.now();
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      inside -= 1;
      ops.push({ action, start, end: Date.now() });
    });
    held = mine.catch(() => {});
    return mine;
  };
  return { sync, ops, most: () => most };
}

describe("folder loads and saves for checks running at once", () => {
  it("shares one load among the checks that asked for it before it started, and runs nothing at once", async () => {
    const lock = computerLock(20);
    const sync = coalesceFolderSyncs(lock.sync);
    const first = sync(box, "dog", scope, "hydrate");
    await tick();
    const second = sync(box, "dog", scope, "hydrate");
    const third = sync(box, "dog", scope, "hydrate");
    expect(third).toBe(second);
    await Promise.all([first, second, third]);
    expect(lock.ops.map((op) => op.action)).toEqual(["hydrate", "hydrate"]);
    expect(lock.most()).toBe(1);
  });

  it("starts every shared save after each of its callers asked for it", async () => {
    const lock = computerLock(20);
    const sync = coalesceFolderSyncs(lock.sync);
    const asked: number[] = [];
    const running = sync(box, "dog", scope, "checkpoint");
    await tick();
    asked.push(Date.now());
    const later = sync(box, "dog", scope, "checkpoint");
    await new Promise((resolve) => setTimeout(resolve, 5));
    asked.push(Date.now());
    const joined = sync(box, "dog", scope, "checkpoint");
    expect(joined).toBe(later);
    await Promise.all([running, later, joined]);
    expect(lock.ops).toHaveLength(2);
    expect(lock.ops[1]!.start).toBeGreaterThanOrEqual(Math.max(...asked));
  });

  it("keeps a load and a save apart, and keeps folders on different computers or paths apart, while a load not yet started is shared", async () => {
    const lock = computerLock(10);
    const sync = coalesceFolderSyncs(lock.sync);
    await Promise.all([
      sync(box, "dog", scope, "hydrate"),
      sync(box, "dog", scope, "checkpoint"),
      sync(box, "dog", scope, "hydrate"),
      sync({ computerId: "cmp_2" } as RunBox, "dog", scope, "hydrate"),
      sync(box, "dog", { ...scope, path: "/data/workspaces/dog/other" } as FolderScope, "hydrate"),
    ]);
    expect(lock.ops.map((op) => op.action).sort()).toEqual(["checkpoint", "hydrate", "hydrate", "hydrate"]);
  });

  it("gives every caller a shared operation's failure, and the next one runs fresh", async () => {
    let fail = true;
    const runs: string[] = [];
    const sync = coalesceFolderSyncs(async (_box, _botId, _scope, action) => {
      runs.push(action);
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (fail) throw new Error("The guest folder connection closed before its durable receipt");
    });
    const first = sync(box, "dog", scope, "hydrate").catch((error: Error) => error.message);
    await tick();
    const both = [sync(box, "dog", scope, "hydrate"), sync(box, "dog", scope, "hydrate")].map((op) => op.catch((error: Error) => error.message));
    expect(await first).toMatch(/closed/);
    expect(await Promise.all(both)).toEqual([expect.stringMatching(/closed/), expect.stringMatching(/closed/)]);
    fail = false;
    await sync(box, "dog", scope, "hydrate");
    expect(runs).toEqual(["hydrate", "hydrate", "hydrate"]);
  });

  it("stops waiting behind an operation that never ends and leaves the wait to the computer's own lock", async () => {
    const runs: string[] = [];
    const sync = coalesceFolderSyncs(async (_box, _botId, _scope, action) => {
      runs.push(action);
      if (runs.length === 1) await new Promise(() => {});
    }, 30);
    void sync(box, "dog", scope, "hydrate");
    await tick();
    await sync(box, "dog", scope, "checkpoint");
    expect(runs).toEqual(["hydrate", "checkpoint"]);
  });
});

describe("three checks at once on a fixture computer", () => {
  let server: Server;
  let root = "";
  let tools: typeof import("../cloud-computer-tools.ts");
  const cfg = { box: { token: "synthetic-box-key" } } as AppConfig;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "laterdog-checks-"));
    writeFileSync(join(root, "build.log"), "step 1\nstep 2\nbuilt\n");
    server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      if (!(req.url ?? "").endsWith("/commands")) { res.writeHead(404); res.end(); return; }
      const { command } = JSON.parse(body) as { command: string };
      const child = spawn("bash", ["-c", command], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.on("close", (code) => res.end(JSON.stringify({ exitCode: code, stdout, stderr: "" })));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind");
    vi.stubEnv("LATERDOG_BOX_API", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("LATERDOG_CLOUD_BOAT_TOKEN", undefined);
    tools = await import("../cloud-computer-tools.ts");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempDir(root);
  });

  const threeChecks = async (sync: SyncRunFolder) => {
    const started = Date.now();
    const call = () => tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "sleep 2; tail -n 1 build.log" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => ({ held: false }), assertActive: () => {},
      workingFolder: async () => {
        await sync(box, "dog", scope, "hydrate");
        return { cwd: root, save: () => sync(box, "dog", scope, "checkpoint") };
      },
    }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    const answers = await Promise.all([call(), call(), call()]);
    for (const answer of answers) expect(JSON.parse(answer.content[0]!.text).stdout).toBe("built\n");
    return Date.now() - started;
  };

  it("takes less time and fewer folder operations than one load and one save per check, with each operation still alone on the lock", async () => {
    const holdMs = Number(process.env.LATERDOG_MEASURE_HOLD_MS) || 600;
    const before = computerLock(holdMs);
    const beforeMs = await threeChecks(before.sync);
    const after = computerLock(holdMs);
    const afterMs = await threeChecks(coalesceFolderSyncs(after.sync));
    if (process.env.LATERDOG_MEASURE) console.log(JSON.stringify({ holdMs, before: { ms: beforeMs, ops: before.ops.length }, after: { ms: afterMs, ops: after.ops.length } }));
    expect(before.ops).toHaveLength(6);
    expect(after.ops.length).toBeLessThanOrEqual(4);
    expect(after.most()).toBe(1);
    expect(afterMs).toBeLessThan(beforeMs - holdMs);
  }, 30_000);
});
