import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { EngineWorkFolder } from "./engine-folder-sync.ts";
import { turnFileCheckpoints } from "./guest-turn-checkpoints.ts";
import { managedJobFolders } from "./managed-job-folders.ts";
import { prepareTurnFolders } from "./turn-folders.ts";

const storage = vi.hoisted(() => ({ published: new Set<string>(), hydrated: [] as string[], publishedFirst: [] as string[] }));

vi.mock("../computers.ts", async (original) => ({
  ...await original<typeof import("../computers.ts")>(),
  engineComputer: async () => ({
    box: { computerId: "cmp_fixture", exec: async () => ({ exitCode: 0, stdout: JSON.stringify({ result: "a".repeat(40) }) + "\n", stderr: "" }) },
    stream: async () => { throw new Error("unnecessary"); },
  }),
  jobComputer: async () => ({ state: "running", box: { computerId: "cmp_fixture" } }),
}));

vi.mock("./work-folder-locations.ts", async (original) => ({
  ...await original<typeof import("./work-folder-locations.ts")>(),
  folderGrant: async (_origin: string, _secret: string, scope: { owner: string; id: string }) => ({
    baseUrl: `https://home.test/api/work-folders/v1/${scope.owner}/${scope.id}`, guestId: "cmp_fixture", accessToken: "fixture", refreshToken: "fixture", expiresAt: Date.now() + 60_000,
  }),
}));

vi.mock("./engine-opener.ts", async (original) => ({
  ...await original<typeof import("./engine-opener.ts")>(),
  syncComputerWorkFolder: async (_machine: unknown, folder: EngineWorkFolder) => {
    if (!storage.published.has(folder.path)) throw new Error("The assigned working folder has not been published yet");
    storage.hydrated.push(folder.path);
  },
}));

vi.mock("./task-machine-folders.ts", async (original) => {
  const actual = await original<typeof import("./task-machine-folders.ts")>();
  return {
    ...actual,
    publishNewTaskFolders: (folders: readonly EngineWorkFolder[], threadId: string, isNew: boolean) => actual.publishNewTaskFolders(folders, threadId, isNew, (folder) => ({
      head: async () => storage.published.has(folder.path) ? { revision: "r" } : null,
      publishEmpty: async () => { storage.published.add(folder.path); storage.publishedFirst.push(folder.path); },
    })),
  };
});

function dogFolders() {
  const data = mkdtempSync(join(tmpdir(), "chat-snapshot-"));
  onTestFinished(() => rmSync(data, { recursive: true, force: true }));
  return { data, workspace: join(data, "workspaces", "dog"), task: join(data, "task-workspaces", "dog", "chat") };
}

it("the turn-folder step says the dog's own folder is ready before a slow chat folder is made", async () => {
  const { workspace, task } = dogFolders();
  mkdirSync(join(workspace, "memory"), { recursive: true });
  const order: string[] = [];
  const makeDir = async (path: string) => {
    if (path === task) await new Promise((resolve) => setTimeout(resolve, 1_000));
    await mkdir(path, { recursive: true });
    order.push(path === task ? "chat folder made" : "made " + path);
  };
  await prepareTurnFolders({ workspace, task, seed: { name: "MEMORY.md", text: "# Memory\n" }, budgetMs: 20_000, gate: { wait: async () => {} }, active: true, makeDir,
    dogFolderReady: () => order.push("dog folder ready") });
  expect(order.filter((step) => !step.startsWith("made "))).toEqual(["dog folder ready", "chat folder made"]);
});

it("the file snapshot on the dog's computer covers the first turn of a chat whose folder is not in storage yet", async () => {
  const { data, task } = dogFolders();
  storage.published.clear();
  storage.hydrated.length = 0;
  storage.publishedFirst.length = 0;
  const layout = { dogs: ["dog"], tasks: { dog: ["chat"] }, projects: [] };
  const folders = managedJobFolders(layout, { publicOrigin: "https://home.test", bootstrapSecret: "fixture" }, data, () => false, (botId, threadId) => botId === "dog" && threadId === "chat");
  const before = await turnFileCheckpoints(folders).snapshot("dog", task, "turn chat", undefined, { pin: "turn-1" });
  expect(before).toBe(`cmp_fixture.${"a".repeat(40)}`);
  expect(storage.publishedFirst).toEqual([task]);
  expect(storage.hydrated).toEqual([task]);
  const older = managedJobFolders(layout, { publicOrigin: "https://home.test", bootstrapSecret: "fixture" }, data, () => false, () => false);
  storage.published.clear();
  expect(await turnFileCheckpoints(older).snapshot("dog", task, "turn chat", undefined, { pin: "turn-2" })).toBeNull();
});
