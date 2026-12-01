import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import type { ClaudeRemotePlan } from "./engine-placement.ts";
import { createEarlyPool, openOnPool, poolChat, POOL_EARLY_KEPT_MS, type PoolOpened, type PoolService } from "./pool-opener.ts";

const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fakeSocket() {
  return Object.assign(new EventEmitter(), { send: () => {}, close: () => {}, terminate: () => {}, ping: () => {}, readyState: 1, OPEN: 1 }) as unknown as WebSocket;
}

function countingPool(answers: PoolOpened[] = []) {
  const calls = { open: [] as string[], close: [] as string[], env: [] as Record<string, string>[] };
  let slot = 0;
  const service: PoolService = {
    open: async (chat, env) => { calls.open.push(chat); calls.env.push(env); return answers.shift() ?? { status: 201, slot: ++slot, state: "cold" }; },
    close: async (chat) => { calls.close.push(chat); return true; },
    stream: async () => fakeSocket(),
  };
  return { service, calls };
}

function plan(threadId: string): ClaudeRemotePlan {
  const stagingDir = mkdtempSync(join(tmpdir(), "ldpool-early-"));
  dirs.push(stagingDir);
  return { threadId, stagingDir, cli: { name: "@anthropic-ai/claude-code", version: "9" }, mkdirs: [],
    launch: { cli: "/home/dog/.laterdog-engine/cli/claude-code-9/node_modules/.bin/claude", args: [], env: {}, cwd: "/work", roots: [{ id: "session", path: "/s", writable: true, transcript: true, files: ["s.jsonl"] }], outputIds: [], socketPath: "/s.sock", stateFile: "/state", lockFile: "/lock" } } as unknown as ClaudeRemotePlan;
}

it("opens a chat's pool engine while the turn is still being prepared, and the turn's launch uses that engine instead of opening another", async () => {
  const { service, calls } = countingPool();
  const early = createEarlyPool(() => service);
  expect(early.start("bot-1", "thread-1")).toBe(true);
  expect(early.start("bot-1", "thread-1")).toBe(false);
  const opened = await openOnPool(service, "bot-1", plan("thread-1"), "/proxy", undefined, undefined, undefined, early);
  expect(calls.open).toEqual([poolChat("bot-1", "thread-1")]);
  expect(calls.env[0]!.LATERDOG_ENGINE_KEEP).toBe("1");
  expect(opened.slot).toBe(1);
  expect(early.counts()).toMatchObject({ opened: 1, used: 1, unused: 0, failed: 0, waiting: 0 });
  opened.link.close();
});

it("opens normally when the early open failed or found an engine already there, closing that one first as before", async () => {
  const failed = countingPool([{ status: 503, refusal: "pool_full" }]);
  const early = createEarlyPool(() => failed.service);
  early.start("bot-1", "thread-2");
  const first = await openOnPool(failed.service, "bot-1", plan("thread-2"), "/proxy", undefined, undefined, undefined, early);
  expect(failed.calls.open).toHaveLength(2);
  expect(first.slot).toBe(1);
  first.link.close();
  const old = countingPool([{ status: 200, slot: 4, state: "warm" }]);
  const second = createEarlyPool(() => old.service);
  second.start("bot-1", "thread-3");
  const reopened = await openOnPool(old.service, "bot-1", plan("thread-3"), "/proxy", undefined, undefined, undefined, second);
  const chat = poolChat("bot-1", "thread-3");
  expect(old.calls.open).toEqual([chat, chat]);
  expect(old.calls.close).toEqual([chat]);
  reopened.link.close();
});

it("closes an early engine that no turn claimed in time, so a turn that never launched leaves nothing running", async () => {
  vi.useFakeTimers();
  const { service, calls } = countingPool();
  const early = createEarlyPool(() => service);
  early.start("bot-1", "thread-4");
  await vi.advanceTimersByTimeAsync(POOL_EARLY_KEPT_MS + 1);
  expect(calls.close).toEqual([poolChat("bot-1", "thread-4")]);
  expect(early.counts()).toMatchObject({ opened: 1, used: 0, unused: 1, waiting: 0 });
  expect(early.take(poolChat("bot-1", "thread-4"), true)).toBeNull();
});

it("does nothing without a pool service", () => {
  const early = createEarlyPool(() => null);
  expect(early.start("bot-1", "thread-5")).toBe(false);
  expect(early.counts().opened).toBe(0);
});
