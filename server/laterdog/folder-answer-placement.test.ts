import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { SendTurnInput } from "../contracts.ts";
import { CODEX_FOLDER_UNANSWERED, codexComputerWorkspace, codexNotPlaced, planCodexRemote } from "./codex-placement.ts";
import { guestProviderPlan } from "./guest-provider-plan.ts";
import { MountBusy } from "./mount-guard.ts";

const folder = vi.hoisted(() => ({ realpath: null as null | ((path: string) => Promise<string>) }));

vi.mock("./dog-mounts.ts", async (original) => {
  const actual = await original<typeof import("./dog-mounts.ts")>();
  const realpath = (path: string) => (folder.realpath ?? actual.dogFiles.realpath)(path);
  return {
    ...actual,
    dogFiles: { ...actual.dogFiles, realpath },
    realFolderPath: async (path: string) => { try { return await realpath(path); } catch { return undefined; } },
  };
});

const silent = () => new Promise<string>(() => {});

function chatFolder() {
  const data = mkdtempSync(join(tmpdir(), "folder-answer-"));
  onTestFinished(() => { folder.realpath = null; rmSync(data, { recursive: true, force: true }); });
  const task = join(data, "task-workspaces", "dog", "chat");
  mkdirSync(task, { recursive: true });
  return { data, task };
}

it("tells a chat folder that did not answer apart from one outside the dog's workspace, and never counts it as inside", async () => {
  const { data, task } = chatFolder();
  expect(await codexComputerWorkspace(data, "dog", "chat", task, 100)).toBe("inside");
  folder.realpath = silent;
  const began = Date.now();
  expect(await codexComputerWorkspace(data, "dog", "chat", task, 100)).toBe("unanswered");
  expect(Date.now() - began).toBeLessThan(1_000);
  folder.realpath = (path) => Promise.reject(new MountBusy(path));
  expect(await codexComputerWorkspace(data, "dog", "chat", task, 100)).toBe("unanswered");
  folder.realpath = () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
  expect(await codexComputerWorkspace(data, "dog", "chat", join(data, "workspaces", "dog"), 100)).toBe("outside");
  expect(await codexComputerWorkspace(data, "dog", "chat", join(task, "inner"), 100)).toBe("outside");
  expect(await codexComputerWorkspace(data, "dog", "chat", task, 100)).toBe("inside");
  folder.realpath = async () => join(data, "task-workspaces", "dog", "other");
  expect(await codexComputerWorkspace(data, "dog", "chat", task, 100)).toBe("outside");
});

it("a Codex dog that must run on its computer hears within the folder wait that its folder did not answer", async () => {
  const { data, task } = chatFolder();
  const account = join(data, "account");
  const pkg = join(data, "node_modules", "@openai", "codex");
  for (const path of [account, join(pkg, "bin")]) mkdirSync(path, { recursive: true });
  const cli = join(pkg, "bin", "codex.js");
  writeFileSync(cli, "");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.163.0" }));
  writeFileSync(join(account, "auth.json"), JSON.stringify({ tokens: { account_id: "selected", access_token: "scoped", refresh_token: "only-home" } }));
  folder.realpath = silent;
  const began = Date.now();
  const placed = await planCodexRemote({ dataDir: data, botId: "dog", threadId: "chat", instanceId: "provider", cli, cwd: task, env: { CODEX_HOME: account },
    required: true, opener: { proxyPath: "/proxy", open: async () => { throw new Error("unnecessary"); } }, guardShell: false, refresh: async () => {} });
  expect(Date.now() - began).toBeLessThan(8_000);
  expect(placed.stay).toBe(CODEX_FOLDER_UNANSWERED);
}, 15_000);

it("tells the person why a Codex dog could not start in whole sentences", () => {
  expect(codexNotPlaced(CODEX_FOLDER_UNANSWERED, undefined)).toBe("Codex could not start on this dog's computer. This dog's folder did not answer in time. No prompt was sent.");
  expect(codexNotPlaced(undefined, "The computers service is unavailable.")).toBe("Codex could not start on this dog's computer. The computers service is unavailable. No prompt was sent.");
  expect(codexNotPlaced(undefined, undefined)).toBe("Codex could not start on this dog's computer. The selected session could not be placed. No prompt was sent.");
});

it("an engine placed on the dog's computer gives up on a silent working folder within the folder wait", async () => {
  const { data, task } = chatFolder();
  folder.realpath = silent;
  const began = Date.now();
  const turn = { threadId: "chat", botId: "dog", cwd: task, text: "hi" } as SendTurnInput;
  await expect(guestProviderPlan(data, "grok", {} as Parameters<typeof guestProviderPlan>[2], turn,
    { proxyPath: "/proxy", open: async () => { throw new Error("unnecessary"); } }, 100)).rejects.toThrow("The selected working folder did not answer.");
  expect(Date.now() - began).toBeLessThan(1_000);
}, 10_000);

it("a new chat's own folder that is not made yet still passes the checks before its engine opens on the computer", async () => {
  const { data, task } = chatFolder();
  rmSync(task, { recursive: true });
  folder.realpath = () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
  const turn = { threadId: "chat", botId: "dog", cwd: task, text: "hi" } as SendTurnInput;
  await expect(guestProviderPlan(data, "grok", {} as Parameters<typeof guestProviderPlan>[2], turn,
    { proxyPath: "/proxy", open: async () => { throw new Error("unnecessary"); } }, 100)).rejects.toThrow("missing its provider runtime");
  const other = { ...turn, cwd: join(data, "task-workspaces", "dog", "other") } as SendTurnInput;
  await expect(guestProviderPlan(data, "grok", {} as Parameters<typeof guestProviderPlan>[2], other,
    { proxyPath: "/proxy", open: async () => { throw new Error("unnecessary"); } }, 100)).rejects.toThrow("The selected working folder did not answer.");
});
