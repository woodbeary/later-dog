import { rmSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { onFreeAccount } from "./laterdog/free-account.ts";
import { Store } from "./store.ts";

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });
const legacy = "company.aaaaaaaaaaaaaaaaaaaaaaaa.anthropic", stable = "company.bbbbbbbbbbbbbbbbbbbbbbbb.anthropic";

it("moves model choices, native resume cursors and handed-message records to the stable id", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const bot = store.createBot({ modelSelection: { instanceId: legacy, model: "claude-company" } }, { seedMessages: false });
  const other = store.createBot({}, { seedMessages: false });
  const second = store.createTask(bot.id, "Second", false)!;
  store.patchTask(bot.id, second.threadId, { modelSelection: { instanceId: legacy, model: "claude-company" } });
  store.setResumeCursor(bot.id, legacy, "native-session-1", bot.threadId);
  store.markTaskDispatched(bot.id, bot.threadId, legacy);
  store.setHandedMessages(bot.id, bot.threadId, legacy, { session: "native-session-1", through: "m1" } as never);
  expect(store.renameInstances(new Map([[legacy, stable]]))).toBe(1);
  const reloaded = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const moved = reloaded.bot(bot.id)!, task = reloaded.taskByThread(bot.id, bot.threadId)!;
  expect(moved.modelSelection).toEqual({ instanceId: stable, model: "claude-company" });
  expect(reloaded.taskByThread(bot.id, second.threadId)?.modelSelection).toEqual({ instanceId: stable, model: "claude-company" });
  expect(task.resumeCursors).toEqual({ [stable]: "native-session-1" });
  expect(task.lastInstanceId).toBe(stable);
  expect(task.handedMessages).toEqual({ [stable]: { session: "native-session-1", through: "m1" } });
  expect(reloaded.bot(other.id)?.modelSelection.instanceId).toBe("personal");
  expect(reloaded.renameInstances(new Map([[legacy, stable]]))).toBe(0);
});

it("keeps an entry that already exists under the stable id", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const bot = store.createBot({}, { seedMessages: false });
  store.setResumeCursor(bot.id, stable, "newer", bot.threadId);
  store.setResumeCursor(bot.id, legacy, "older", bot.threadId);
  store.renameInstances(new Map([[legacy, stable]]));
  expect(store.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({ [stable]: "newer" });
});

it("moves a dog's fallback models and a task's owner choice too", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const bot = store.createBot({ modelSelection: { instanceId: "laterdogGrok", model: "grok-4.3" } }, { seedMessages: false });
  store.patchBot(bot.id, { fallback: [{ instanceId: "laterdogGrok", model: "grok-4.3" }, { instanceId: "claude", model: "claude-opus-5-5" }] });
  const task = store.createTask(bot.id, "Second", false)!;
  store.patchTask(bot.id, task.threadId, { ownerModelSelection: { instanceId: "laterdogGrok", model: "grok-4.3" } });
  expect(store.renameInstances(new Map([["laterdogGrok", "laterdogAi"]]))).toBe(1);
  const reloaded = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const moved = reloaded.bot(bot.id)!;
  expect(moved.modelSelection).toEqual({ instanceId: "laterdogAi", model: "grok-4.3" });
  expect(moved.fallback).toEqual([{ instanceId: "laterdogAi", model: "grok-4.3" }, { instanceId: "claude", model: "claude-opus-5-5" }]);
  expect(reloaded.taskByThread(bot.id, task.threadId)?.ownerModelSelection).toEqual({ instanceId: "laterdogAi", model: "grok-4.3" });
});

it("moves saved dog, fallback and task choices off the removed GLM 5.3", () => {
  const store = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  const glm = { instanceId: "laterdogAi", model: "glm-5.3" }, standing = { instanceId: "laterdogAi", model: "kimi-k2.6" };
  const bot = store.createBot({ modelSelection: glm }, { seedMessages: false });
  store.patchBot(bot.id, { fallback: [glm] });
  const task = store.createTask(bot.id, "Second", false)!;
  store.patchTask(bot.id, task.threadId, { modelSelection: glm, ownerModelSelection: glm });
  expect(store.reselect(onFreeAccount)).toBe(1);
  const reloaded = new Store(() => ({ instanceId: "personal", model: "claude-sonnet-5" }));
  expect(reloaded.bot(bot.id)?.modelSelection).toEqual(standing);
  expect(reloaded.bot(bot.id)?.fallback).toEqual([standing]);
  expect(reloaded.taskByThread(bot.id, task.threadId)).toMatchObject({ modelSelection: standing, ownerModelSelection: standing });
  expect(reloaded.reselect(onFreeAccount)).toBe(0);
});
