import { linkSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { chatFolders, chatOfFolder, createChatSpace, folderBytes, recountAfterCommand } from "./chat-space.ts";
import { chatTempDir } from "./chat-temp.ts";

const dirs: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDir(dir); });

const onDisk = (path: string) => lstatSync(path).blocks * 512;

describe("measuring a chat's folders", () => {
  it("counts the blocks of its own files and leaves out hard links shared with other places and symlinks", async () => {
    const root = scratch("chat-space-");
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "src", "a.txt"), "a".repeat(10_000));
    writeFileSync(join(root, "src", "deep", "b.bin"), Buffer.alloc(70_000, 1));
    const store = scratch("chat-space-store-");
    writeFileSync(join(store, "shared.tgz"), Buffer.alloc(50_000, 2));
    linkSync(join(store, "shared.tgz"), join(root, "src", "shared.tgz"));
    symlinkSync(store, join(root, "outside"));
    const expected = onDisk(join(root, "src", "a.txt")) + onDisk(join(root, "src", "deep", "b.bin"));
    expect(expected).toBeGreaterThan(0);
    expect(await folderBytes([root, join(root, "missing")])).toBe(expected);
  });

  it("stays on the data disk and stops walking when its time is up", async () => {
    const root = scratch("chat-space-");
    writeFileSync(join(root, "a.txt"), "a");
    expect(await folderBytes([root], { dev: lstatSync(root).dev + 1 })).toBe(0);
    for (let at = 0; at < 1_100; at += 1) writeFileSync(join(root, `f${at}`), "x");
    const whole = await folderBytes([root]);
    let clock = 0;
    const cut = await folderBytes([root], { limitMs: 0, now: () => (clock += 1) });
    expect(cut).toBeGreaterThan(0);
    expect(cut).toBeLessThan(whole);
  });

  it("finds a chat's work folders under every dog and its temp folder", () => {
    const workspaces = scratch("chat-space-work-");
    mkdirSync(join(workspaces, "dog-1", "chat-x"), { recursive: true });
    mkdirSync(join(workspaces, "dog-2", "chat-x"), { recursive: true });
    mkdirSync(join(workspaces, "dog-3"), { recursive: true });
    writeFileSync(join(workspaces, "dog-3", "chat-x"), "not a folder");
    mkdirSync(join(workspaces, "dog-4", "chat-y"), { recursive: true });
    const temp = join(workspaces, "temp");
    expect(chatFolders(workspaces, temp, "chat-x").sort()).toEqual([
      join(workspaces, "dog-1", "chat-x"), join(workspaces, "dog-2", "chat-x"), chatTempDir(temp, "chat-x"),
    ].sort());
    expect(chatOfFolder(workspaces, join(workspaces, "dog-1", "chat-x", "src"))).toBe("chat-x");
    expect(chatOfFolder(workspaces, join(workspaces, "dog-1"))).toBeNull();
    expect(chatOfFolder(workspaces, "/elsewhere/dog-1/chat-x")).toBeNull();
  });
});

describe("a chat's bytes on the home", () => {
  function space(measured: Record<string, number>) {
    let clock = 0;
    const walked: string[][] = [];
    const releases: Array<() => void> = [];
    let hold = false;
    const chats = createChatSpace({
      workspacesDir: "/data/task-workspaces",
      tempRoot: "/tmp/laterdog-chats",
      folders: (threadId) => [`/data/task-workspaces/dog/${threadId}`],
      walk: async (paths) => {
        walked.push([...paths]);
        if (hold) await new Promise<void>((done) => releases.push(done));
        const threadId = paths[0]!.split("/").at(-1)!;
        return measured[threadId] ?? 0;
      },
      now: () => clock,
      freshMs: 1_000,
    });
    return {
      chats,
      walked,
      tick: (ms: number) => { clock += ms; },
      holdWalks: () => { hold = true; },
      release: () => { for (const done of releases.splice(0)) done(); },
    };
  }

  const settle = () => new Promise((done) => setTimeout(done, 0));

  it("answers nothing before its first walk, starts one in the background, then answers from it", async () => {
    const { chats, walked } = space({ "chat-a": 3_000 });
    expect(chats.bytes("chat-a")).toBeNull();
    await settle();
    expect(walked).toEqual([["/data/task-workspaces/dog/chat-a"]]);
    expect(chats.bytes("chat-a")).toBe(3_000);
    expect(walked).toHaveLength(1);
  });

  it("adds what allowed writes grew by until the next walk, never below nothing", async () => {
    const measured = { "chat-a": 3_000 };
    const { chats, tick } = space(measured);
    await chats.refresh("chat-a");
    chats.grew("chat-a", 500);
    chats.grew("chat-a", Number.NaN);
    expect(chats.bytes("chat-a")).toBe(3_500);
    chats.grew("chat-a", -10_000);
    expect(chats.bytes("chat-a")).toBe(0);
    chats.grew("chat-b", 500);
    expect(chats.bytes("chat-b")).toBeNull();
    measured["chat-a"] = 4_000;
    tick(1_000);
    expect(chats.bytes("chat-a")).toBe(0);
    await settle();
    expect(chats.bytes("chat-a")).toBe(4_000);
  });

  it("walks one chat at a time and once for callers who ask together", async () => {
    const { chats, walked, holdWalks, release } = space({ "chat-a": 1, "chat-b": 2 });
    holdWalks();
    const first = chats.refresh("chat-a");
    expect(chats.refresh("chat-a")).toBe(first);
    const second = chats.refresh("chat-b");
    await settle();
    expect(walked).toEqual([["/data/task-workspaces/dog/chat-a"]]);
    release();
    await first;
    await settle();
    expect(walked).toHaveLength(2);
    release();
    expect(await second).toBe(2);
  });

  it("walks a chat again after a shell command once the home is full or the chat is over its quota, and not otherwise", async () => {
    const measured = { "chat-a": 3_000 };
    const { chats, walked } = space(measured);
    await chats.refresh("chat-a");
    measured["chat-a"] = 1_000;
    expect(recountAfterCommand(chats, "chat-a", { level: "room", quotaBytes: 10_000 })).toBeNull();
    expect(recountAfterCommand(chats, "chat-a", { level: "tight", quotaBytes: 10_000 })).toBeNull();
    expect(recountAfterCommand(chats, "chat-a", null)).toBeNull();
    expect(walked).toHaveLength(1);
    expect(chats.bytes("chat-a")).toBe(3_000);
    expect(await recountAfterCommand(chats, "chat-a", { level: "tight", quotaBytes: 2_000 })).toBe(1_000);
    expect(chats.bytes("chat-a")).toBe(1_000);
    measured["chat-a"] = 500;
    expect(await recountAfterCommand(chats, "chat-a", { level: "full", quotaBytes: 10_000 })).toBe(500);
    expect(chats.bytes("chat-a")).toBe(500);
  });

  it("walks once more after a walk that began before the command finished", async () => {
    const measured = { "chat-a": 3_000 };
    const { chats, walked, holdWalks, release } = space(measured);
    await chats.refresh("chat-a");
    holdWalks();
    const begun = chats.refresh("chat-a");
    await settle();
    const after = chats.recount("chat-a");
    release();
    expect(await begun).toBe(3_000);
    await settle();
    measured["chat-a"] = 1_000;
    release();
    expect(await after).toBe(1_000);
    expect(walked).toHaveLength(3);
    expect(chats.bytes("chat-a")).toBe(1_000);
  });

  it("reads a work folder's bytes as its chat's and forgets a chat on request", async () => {
    const { chats } = space({ "chat-a": 7 });
    await chats.refresh("chat-a");
    expect(chats.folderBytes("/data/task-workspaces/dog/chat-a/results")).toBe(7);
    expect(chats.folderBytes("/data/elsewhere")).toBeNull();
    chats.forget("chat-a");
    expect(chats.bytes("chat-a")).toBeNull();
  });
});

it("asks nothing of a mounted task folder, where each dog's look would be a call to the folder service", () => {
  const root = scratch("chat-space-mounted-");
  const workspaces = join(root, "task-workspaces");
  mkdirSync(join(workspaces, "dog-1", "thread-1"), { recursive: true });
  const temp = join(root, "temp");
  const asked: string[] = [];
  const found = chatFolders(workspaces, temp, "thread-1", (path) => { asked.push(path); return true; });
  expect(asked).toEqual([workspaces]);
  expect(found).toHaveLength(1);
  expect(found[0]!.startsWith(temp)).toBe(true);
  expect(chatFolders(workspaces, temp, "thread-1")).toContain(join(workspaces, "dog-1", "thread-1"));
});
