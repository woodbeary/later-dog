import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { turnFoldersBeforeEngine, type TurnPlacement } from "./chat-folder-on-computer.ts";
import { prepareTurnFolders } from "./turn-folders.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const onComputer: TurnPlacement = { mounted: true, required: true, opener: true };

function dogFolders() {
  const data = mkdtempSync(join(tmpdir(), "chat-on-computer-"));
  onTestFinished(() => rmSync(data, { recursive: true, force: true }));
  return { data, workspace: join(data, "workspaces", "dog"), task: join(data, "task-workspaces", "dog", "chat") };
}

function slowChatFolder(task: string, ms: number) {
  const made: string[] = [];
  return {
    made,
    makeDir: async (path: string) => {
      if (path === task) await pause(ms);
      await mkdir(path, { recursive: true });
      made.push(path);
    },
  };
}

function start(input: { workspace: string; task: string; placement: TurnPlacement; makeDir: (path: string) => Promise<void>; known: Set<string>; failed?: (error: unknown) => void; report?: (steps: string) => void }) {
  return turnFoldersBeforeEngine({
    botId: "dog", placement: input.placement, known: input.known, failed: input.failed ?? (() => {}),
    prepare: ({ dogFolderReady }) => prepareTurnFolders({ workspace: input.workspace, task: input.task, seed: { name: "MEMORY.md", text: "# Memory\n" }, budgetMs: 20_000,
      gate: { wait: async () => {} }, active: true, makeDir: input.makeDir, dogFolderReady, ...(input.report ? { report: input.report } : {}) }),
  });
}

it("a turn whose engine opens on the dog's computer starts without waiting for a new chat's folder, which is still made afterwards", async () => {
  const { workspace, task } = dogFolders();
  mkdirSync(join(workspace, "memory"), { recursive: true });
  const chat = slowChatFolder(task, 3_000);
  const reported: string[] = [];
  const began = Date.now();
  expect(await start({ workspace, task, placement: onComputer, makeDir: chat.makeDir, known: new Set(["dog"]), report: (steps) => reported.push(steps) })).toBe("background");
  expect(Date.now() - began).toBeLessThan(1_000);
  expect(existsSync(task)).toBe(false);
  await vi.waitFor(() => expect(existsSync(task)).toBe(true), { timeout: 10_000, interval: 100 });
  await vi.waitFor(() => expect(reported.join()).toContain("chat folder"), { timeout: 2_000 });
}, 15_000);

it("a new dog's first turn on its computer waits only until the dog's own folder is made, not the chat's", async () => {
  const { workspace, task } = dogFolders();
  const chat = slowChatFolder(task, 3_000);
  const known = new Set<string>();
  const began = Date.now();
  await start({ workspace, task, placement: onComputer, makeDir: chat.makeDir, known });
  expect(Date.now() - began).toBeLessThan(1_500);
  expect(existsSync(join(workspace, "memory"))).toBe(true);
  expect(existsSync(join(workspace, "MEMORY.md"))).toBe(true);
  expect(existsSync(task)).toBe(false);
  expect(known.has("dog")).toBe(true);
  await vi.waitFor(() => expect(existsSync(task)).toBe(true), { timeout: 10_000, interval: 100 });
}, 15_000);

it("a chat folder that cannot be made on the computer path is logged, never thrown into the turn", async () => {
  const { workspace, task } = dogFolders();
  mkdirSync(join(workspace, "memory"), { recursive: true });
  const failed: unknown[] = [];
  const makeDir = async (path: string) => { if (path === task) throw Object.assign(new Error("refused"), { code: "EACCES" }); await mkdir(path, { recursive: true }); };
  await expect(start({ workspace, task, placement: onComputer, makeDir, known: new Set(["dog"]), failed: (error) => failed.push(error) })).resolves.toBe("background");
  await vi.waitFor(() => expect(failed).toHaveLength(1), { timeout: 2_000 });
});

it("an engine spawned on the home still waits for the chat's folder before it starts", async () => {
  for (const placement of [{ ...onComputer, required: false }, { ...onComputer, opener: false }, { ...onComputer, mounted: false }]) {
    const { workspace, task } = dogFolders();
    mkdirSync(join(workspace, "memory"), { recursive: true });
    const chat = slowChatFolder(task, 1_500);
    const began = Date.now();
    expect(await start({ workspace, task, placement, makeDir: chat.makeDir, known: new Set(["dog"]) })).toBe("waited");
    expect(Date.now() - began).toBeGreaterThanOrEqual(1_400);
    expect(existsSync(task)).toBe(true);
  }
}, 15_000);
