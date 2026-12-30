import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { soulFile, soulHash } from "./bot-folder.ts";
import { flushProfileHistory, readHistory, recordProfileChange } from "./profile-versions.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import * as mdb from "./message-db.ts";
import { peerAllowKey } from "./peer-approval-key.ts";
import { BOTS_FLUSH_MS, Store, toWireTask, type BotRecord } from "./store.ts";
import { SECTION_CONTEXTS_FILE, readSectionContext, writeSectionContext } from "./section-context.ts";
import { TeamComputers } from "./team-computers.ts";
import { allowsTool } from "../shared/tool-scope.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("Store", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("retains tool selection across restarts and distinguishes clearing from no tools", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Scoped drafter" });
    store.patchBot(bot.id, { toolScope: { allow: [], deny: ["native:bash", "native:bash"] } } as never);
    expect(new Store(selection).bot(bot.id)).toMatchObject({ toolScope: { allow: [], deny: ["native:bash"] } });
    expect(() => store.patchBot(bot.id, { toolScope: { allow: null } } as never)).toThrow(/tool selection/i);
    store.patchBot(bot.id, { toolScope: undefined } as never);
    expect(new Store(selection).bot(bot.id)).not.toHaveProperty("toolScope");
  });

  it.each([undefined, { allow: ["native:read"] }, { deny: ["native:bash"] }])("does not activate a wider tool selection when saving %j fails", (toolScope) => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { toolScope: { allow: [] }, browser: true });
    const save = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots")
      .mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.patchBot(bot.id, { toolScope, browser: false })).toThrow("disk full");
    expect(store.bot(bot.id)).toBe(bot);
    expect(bot.toolScope).toEqual({ allow: [] });
    expect(allowsTool(bot.toolScope, { kind: "native", name: "read" })).toBe(false);
    expect(bot.browser).toBe(false);
    expect(new Store(selection).bot(bot.id)?.toolScope).toEqual({ allow: [] });
    save.mockRestore();
    store.patchBot(bot.id, { toolScope });
    expect(allowsTool(bot.toolScope, { kind: "native", name: "read" })).toBe(true);
    expect(new Store(selection).bot(bot.id)?.toolScope).toEqual(toolScope);
  });

  it("keeps tool revocations effective in memory when persistence fails", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const save = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots")
      .mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.patchBot(bot.id, { toolScope: { allow: [] } })).toThrow("disk full");
    expect(allowsTool(bot.toolScope, { kind: "native", name: "read" })).toBe(false);
    save.mockRestore();
  });

  it("does not publish a new restricted bot when its first save fails", () => {
    const store = new Store(selection);
    const save = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots")
      .mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.createBot({ name: "Failed restricted creation", toolScope: { allow: [] } })).toThrow("disk full");
    expect(store.bots).toEqual([]);
    save.mockRestore();
    expect(new Store(selection).bots).toEqual([]);
  });

  it("rejects malformed tool selection before creating a bot", () => {
    const store = new Store(selection);
    expect(() => store.createBot({ toolScope: { allow: "all" } } as never)).toThrow(/tool selection/i);
    expect(store.bots).toEqual([]);
    expect(new Store(selection).bots).toEqual([]);
  });

  it("retains corrupt persisted tool selection as denied access instead of inheriting all tools", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Corrupt selection fixture" });
    const bots = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    bots[0].toolScope = { allow: "all" };
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(bots));
    const restored = new Store(selection).bot(bot.id)!;
    expect(restored).toHaveProperty("toolScope", { allow: "all" });
    expect(allowsTool((restored as unknown as { toolScope: unknown }).toolScope, { kind: "native", name: "read" })).toBe(false);
  });

  it("forgets a pinned resting face on load and lets the next ordinary save drop it, without rewriting dogs at startup", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Pinned face fixture" });
    store.flushBots();
    new Store(selection).flushBots();
    const file = join(DATA_DIR, "bots.json");
    const bots = JSON.parse(readFileSync(file, "utf8"));
    bots[0].mascotExpression = "sleepy";
    const saved = JSON.stringify(bots);
    writeFileSync(file, saved);
    const restored = new Store(selection);
    expect(restored.bot(bot.id)).not.toHaveProperty("mascotExpression");
    expect(readFileSync(file, "utf8")).toBe(saved);
    restored.patchBot(bot.id, { title: "Renamed" });
    restored.flushBots();
    const written = JSON.parse(readFileSync(file, "utf8"));
    expect(written[0]).toMatchObject({ id: bot.id, title: "Renamed" });
    expect(written[0]).not.toHaveProperty("mascotExpression");
  });

  it("takes a deleted bot out of every room it was in and passes its lead role on", () => {
    const store = new Store(selection);
    const [ada, ben, cleo] = [store.createBot({}), store.createBot({}), store.createBot({})];
    const room = store.createGroup("Launch team", [ada.id, ben.id, cleo.id], false);
    store.patchGroup(room.id, { defaultResponder: { kind: "member", botId: ben.id }, busyBotId: ben.id });
    const pair = store.createGroup("Ada & Ben", [ada.id, ben.id], true);
    const changes: unknown[] = [];
    store.onChange((change) => changes.push(change));

    expect(store.deleteBot(ben.id)).toBe(true);
    expect(store.group(room.id)).toMatchObject({ memberIds: [ada.id, cleo.id], defaultResponder: { kind: "member", botId: ada.id } });
    expect(store.group(room.id)?.turnStartedAt).toBeUndefined();
    expect(store.group(pair.id)?.memberIds).toEqual([ada.id, ben.id]);
    expect(changes).toContainEqual({ type: "group", groupId: room.id });
    expect(new Store(selection).group(room.id)?.memberIds).toEqual([ada.id, cleo.id]);
  });

  it("finishes bot erasure if the room registry cannot persist, then repairs it on restart", () => {
    const store = new Store(selection);
    const [ada, ben] = [store.createBot({}), store.createBot({})];
    const room = store.createGroup("Launch team", [ada.id, ben.id], false);
    const internals = store as unknown as { saveGroups: () => void };
    vi.spyOn(internals, "saveGroups").mockImplementationOnce(() => { throw new Error("fixture write failure"); });

    expect(store.deleteBot(ben.id)).toBe(true);
    expect(store.bot(ben.id)).toBeNull();
    expect(store.messagesFor(ben.threadId)).toEqual([]);
    expect(existsSync(soulFile(ben.id))).toBe(false);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "groups.json"), "utf8"))[0].memberIds).toContain(ben.id);
    expect(new Store(selection).group(room.id)?.memberIds).toEqual([ada.id]);
  });

  it("repairs rooms that still list a deleted bot when it starts", () => {
    const store = new Store(selection);
    const [ada, cleo] = [store.createBot({}), store.createBot({})];
    const room = store.createGroup("Launch team", [ada.id, cleo.id], false);
    const groupsFile = join(DATA_DIR, "groups.json");
    const saved = JSON.parse(readFileSync(groupsFile, "utf8"));
    const ghost = "8a2acb50-6276-4ce2-926a-9e112b848acc";
    Object.assign(saved.find((g: { id: string }) => g.id === room.id), {
      memberIds: [ghost, ada.id, cleo.id],
      defaultResponder: { kind: "member", botId: ghost },
    });
    writeFileSync(groupsFile, JSON.stringify(saved));

    const restarted = new Store(selection);
    expect(restarted.group(room.id)).toMatchObject({ memberIds: [ada.id, cleo.id], defaultResponder: { kind: "member", botId: ada.id } });
    const persisted = JSON.parse(readFileSync(groupsFile, "utf8")).find((g: { id: string }) => g.id === room.id);
    expect(persisted.memberIds).toEqual([ada.id, cleo.id]);
  });

  it("never empties rooms when the bot list cannot be read", () => {
    const store = new Store(selection);
    const [ada, cleo] = [store.createBot({}), store.createBot({})];
    const room = store.createGroup("Launch team", [ada.id, cleo.id], false);
    const groupsFile = join(DATA_DIR, "groups.json");
    const before = readFileSync(groupsFile, "utf8");
    writeFileSync(join(DATA_DIR, "bots.json"), "{ not json");

    expect(new Store(selection).group(room.id)?.memberIds).toEqual([ada.id, cleo.id]);
    expect(JSON.parse(readFileSync(groupsFile, "utf8")).find((g: { id: string }) => g.id === room.id).memberIds)
      .toEqual(JSON.parse(before).find((g: { id: string }) => g.id === room.id).memberIds);
  });

  it("renames populated teams without changing members, conversations, the main dog or computer identity", () => {
    const store = new Store(selection);
    const chief = store.createBot({ section: "Delivery" });
    store.setMainBot(chief.id);
    const archived = store.createBot({ section: "Delivery" });
    store.patchBot(archived.id, { hidden: true });
    const room = store.createGroup("Room", [chief.id], false, "Delivery");
    const message = store.appendMessage(chief.threadId, { role: "user", kind: "text", text: "Keep this conversation" });
    writeSectionContext("Delivery", "Shared team instructions");
    const computers = new TeamComputers(join(DATA_DIR, "team-computers.json"), "5c57ceec-f5aa-4d79-a9c7-0e1f93875e70");
    const computer = computers.create("Shared desktop");
    computers.assign(computer.id, "Delivery");
    expect(store.renameSection("Delivery", "Launch", computers)).toBeUndefined();
    expect(store.bot(chief.id)).toBe(chief);
    expect(chief).toMatchObject({ section: "Launch", chiefOfStaff: true });
    expect(archived).toMatchObject({ section: "Launch", hidden: true });
    expect(room.section).toBe("Launch");
    expect(readSectionContext("Launch")?.text).toBe("Shared team instructions");
    expect(readSectionContext("Delivery")).toBeNull();
    expect(computers.forSection("Launch")?.id).toBe(computer.id);
    const restored = new Store(selection);
    expect(restored.bot(chief.id)?.section).toBe("Launch");
    expect(restored.mainBotId()).toBe(chief.id);
    expect(restored.group(room.id)?.section).toBe("Launch");
    expect(restored.messagesFor(chief.threadId)).toContainEqual(message);
    expect(restored.sections).not.toContain("Delivery");
  });

  it("rejects rename conflicts and active work without changing teams", () => {
    const store = new Store(selection);
    const bot = store.createBot({ section: "Delivery" });
    store.setBotsSection([], "Existing");
    expect(store.renameSection("Delivery", "Existing")).toContain("already exists");
    expect(store.renameSection("Delivery", "bad\nname")).toContain("control characters");
    bot.busy = true;
    expect(store.renameSection("Delivery", "Launch")).toBe("Stop the work in this section before renaming it");
    expect(bot.section).toBe("Delivery");
    expect(store.sections).not.toContain("Launch");
  });

  it("restores membership files when a rename cannot save the group registry", () => {
    const store = new Store(selection);
    const bot = store.createBot({ section: "Delivery" });
    const room = store.createGroup("Room", [bot.id], false, "Delivery");
    store.patchBot(bot.id, { title: "General assistant" });
    const disk = () => ["bots.json", "groups.json", "section-contexts.json"].map(name => readFileSync(join(DATA_DIR, name), "utf8"));
    const before = disk();
    const internals = store as unknown as { saveGroups: (...args: unknown[]) => void };
    vi.spyOn(internals, "saveGroups").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    expect(() => store.renameSection("Delivery", "Launch")).toThrow("disk unavailable");
    expect(disk()).toEqual(before);
    expect(bot.section).toBe("Delivery");
    expect(room.section).toBe("Delivery");
  });

  it("deletes a populated team while preserving bots, archived members and room history across restart", () => {
    const store = new Store(selection);
    const bot = store.createBot({ section: "Studio" });
    const archived = store.createBot({ section: "Studio" });
    store.patchBot(archived.id, { hidden: true });
    const room = store.createGroup("Discussion", [bot.id], false, "Studio");
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Keep private history" });
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Keep shared history" });
    writeSectionContext("Studio", "Old brief");
    writeSectionContext("", "General brief");
    const before = [store.messagesFor(bot.threadId), store.messagesFor(room.threadId)];
    expect(store.deleteSection("Studio")).toBeUndefined();
    const restored = new Store(selection);
    expect(restored.sections).not.toContain("Studio");
    expect(restored.bot(bot.id)).toMatchObject({ threadId: bot.threadId, modelSelection: bot.modelSelection });
    expect(restored.bot(bot.id)?.section).toBeUndefined();
    expect(restored.bot(archived.id)?.hidden).toBe(true);
    expect(restored.bot(archived.id)?.section).toBeUndefined();
    expect(restored.group(room.id)).toMatchObject({ memberIds: [bot.id], threadId: room.threadId });
    expect(restored.group(room.id)?.section).toBeUndefined();
    expect([restored.messagesFor(bot.threadId), restored.messagesFor(room.threadId)]).toEqual(before);
    expect(readSectionContext("Studio")).toBeNull();
    expect(readSectionContext("")?.text).toBe("General brief");
  });

  it("refuses active work and keeps the main dog when its section is deleted", () => {
    const store = new Store(selection);
    const main = store.createBot({ section: "Studio" });
    store.setMainBot(main.id);
    store.patchBot(main.id, { busy: true });
    expect(store.deleteSection("Studio")).toBe("Stop the work in this section before deleting it");
    expect(store.renameSection("Studio", "Workshop")).toBe("Stop the work in this section before renaming it");
    store.patchBot(main.id, { busy: false });
    store.createBot();
    expect(store.deleteSection("Studio")).toBeUndefined();
    expect(store.bot(main.id)).toMatchObject({ chiefOfStaff: true, section: undefined });
    expect(store.mainBotId()).toBe(main.id);
    expect(store.deleteSection("missing")).toBe("No such section");
    expect(store.deleteSection("")).toBe("No such section");
  });

  it("restores persisted membership if deleting the team cannot finish", () => {
    const store = new Store(selection);
    const bot = store.createBot({ section: "Studio" });
    const room = store.createGroup("Discussion", [bot.id], false, "Studio");
    const write = vi.spyOn(store as any, "saveGroups").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    expect(() => store.deleteSection("Studio")).toThrow("disk unavailable");
    write.mockRestore();
    const restored = new Store(selection);
    expect(restored.bot(bot.id)?.section).toBe("Studio");
    expect(restored.group(room.id)?.section).toBe("Studio");
    expect(store.bot(bot.id)?.section).toBe("Studio");
    expect(restored.sections).toContain("Studio");
  });

  it("persists compaction records but keeps session bookkeeping off the wire", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const user = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Original history" });
    const key = "sk-ant-" + "a".repeat(90);
    const record = store.appendMessage(bot.threadId, { role: "bot", kind: "compaction", compaction: {
      summary: `Historical data -5 != 5; ${key}`, firstKeptId: "", foldedThroughId: user.id, tokensBefore: 100, by: "person",
    } });
    const patch = { appliedCompactionId: record.id, contextFloor: 500, lastContextModel: "claude:fixture" };
    store.patchTask(bot.id, bot.threadId, patch);
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)).toMatchObject(patch);
    expect(reloaded.messagesFor(bot.threadId)).toHaveLength(2);
    expect(reloaded.messagesFor(bot.threadId)[1].compaction?.summary).toContain("-5 != 5");
    expect(JSON.stringify(reloaded.messagesFor(bot.threadId))).not.toContain(key);
    const wire = toWireTask(reloaded.taskByThread(bot.id, bot.threadId)!, selection());
    for (const field of Object.keys(patch)) expect(wire).not.toHaveProperty(field);
  });

  it("round-trips audio attachments with their metadata through persistence", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const reply = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Voice note attached",
      attachments: [
        { kind: "image", path: "/attachments/shot.png", mime: "image/png" },
        { kind: "audio", path: "/attachments/note.mp3", mime: "audio/mpeg", durationMs: 4200 },
      ],
    });
    expect(reply.attachments?.[1]).toEqual({
      kind: "audio",
      path: "/attachments/note.mp3",
      mime: "audio/mpeg",
      durationMs: 4200,
    });
    const reloaded = new Store(selection);
    const stored = reloaded.messagesFor(bot.threadId).find((message) => message.id === reply.id);
    expect(stored?.attachments).toEqual(reply.attachments);
    const encoded = JSON.stringify(stored);
    expect(encoded).toContain('"kind":"audio"');
    expect(encoded).toContain('"durationMs":4200');
  });

  it("keeps surface pin provenance server-private and round-trips it through bots.json", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.patchTask(bot.id, bot.threadId, { surface: "local", surfaceSource: "user" });
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)).toMatchObject({ surface: "local", surfaceSource: "user" });
    expect(toWireTask(reloaded.taskByThread(bot.id, bot.threadId)!, selection())).not.toHaveProperty("surfaceSource");
    const saved = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as any[];
    expect(saved[0].tasks[0]).toMatchObject({ surface: "local", surfaceSource: "user" });
  });

  it("clears only auto surface pins that conflict with a Works on change", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const autoMismatch = store.createTask(bot.id, "Auto mismatch", false)!;
    const personMismatch = store.createTask(bot.id, "Person mismatch", false)!;
    const legacyMismatch = store.createTask(bot.id, "Legacy person mismatch", false)!;
    const autoMatch = store.createTask(bot.id, "Auto match", false)!;
    store.patchTask(bot.id, autoMismatch.threadId, { surface: "local", surfaceSource: "auto" });
    store.patchTask(bot.id, personMismatch.threadId, { surface: "local", surfaceSource: "user" });
    store.patchTask(bot.id, legacyMismatch.threadId, { surface: "local" });
    store.patchTask(bot.id, autoMatch.threadId, { surface: "cloud", surfaceSource: "auto" });
    const changes = vi.fn();
    store.onChange(changes);
    expect(store.clearAutoSurfacePins(bot.id, "cloud")).toBe(1);
    const cleared = store.taskByThread(bot.id, autoMismatch.threadId)!;
    expect(cleared.surface).toBeUndefined();
    expect(cleared.surfaceSource).toBeUndefined();
    expect(store.taskByThread(bot.id, personMismatch.threadId)).toMatchObject({ surface: "local", surfaceSource: "user" });
    expect(store.taskByThread(bot.id, legacyMismatch.threadId)).toMatchObject({ surface: "local" });
    expect(store.taskByThread(bot.id, autoMatch.threadId)).toMatchObject({ surface: "cloud" });
    expect(changes).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as any[];
    const savedCleared = saved[0].tasks.find((task: any) => task.threadId === autoMismatch.threadId);
    expect(savedCleared).not.toHaveProperty("surface");
    expect(savedCleared).not.toHaveProperty("surfaceSource");
    expect(store.clearAutoSurfacePins(bot.id, "cloud")).toBe(0);
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, personMismatch.threadId)).toMatchObject({ surface: "local", surfaceSource: "user" });
    expect(reloaded.taskByThread(bot.id, legacyMismatch.threadId)).toMatchObject({ surface: "local" });
    expect(reloaded.taskByThread(bot.id, legacyMismatch.threadId)?.surfaceSource).toBeUndefined();
    expect(reloaded.taskByThread(bot.id, autoMatch.threadId)).toMatchObject({ surface: "cloud" });
    expect(reloaded.taskByThread(bot.id, autoMismatch.threadId)!.surface).toBeUndefined();
  });

  it("reads a retired Local VM or browser as Auto on load, keeping the places it still offers", () => {
    const store = new Store(selection);
    const vm = store.createBot({}, { seedMessages: false });
    const browser = store.createBot({}, { seedMessages: false });
    const kept = store.createBot({}, { seedMessages: false });
    const vmPin = store.createTask(kept.id, "VM pin", false)!;
    const browserPin = store.createTask(kept.id, "Browser pin", false)!;
    const cloudPin = store.createTask(kept.id, "Cloud pin", false)!;
    const file = join(DATA_DIR, "bots.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as any[];
    const byId = (id: string) => saved.find((bot) => bot.id === id);
    byId(vm.id).computer = "vm";
    byId(browser.id).computer = "browser";
    byId(kept.id).computer = "local";
    const pin = (threadId: string, surface: string) => Object.assign(byId(kept.id).tasks.find((task: any) => task.threadId === threadId), { surface, surfaceSource: "user" });
    pin(vmPin.threadId, "vm");
    pin(browserPin.threadId, "browser");
    pin(cloudPin.threadId, "cloud");
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = new Store(selection);
    expect(reloaded.bot(vm.id)?.computer).toBeUndefined();
    expect(reloaded.bot(browser.id)?.computer).toBeUndefined();
    expect(reloaded.bot(kept.id)?.computer).toBe("local");
    expect(reloaded.taskByThread(kept.id, vmPin.threadId)).not.toHaveProperty("surface");
    expect(reloaded.taskByThread(kept.id, browserPin.threadId)).not.toHaveProperty("surfaceSource");
    expect(reloaded.taskByThread(kept.id, cloudPin.threadId)).toMatchObject({ surface: "cloud", surfaceSource: "user" });
    const resaved = JSON.parse(readFileSync(file, "utf8")) as any[];
    expect(resaved.find((bot) => bot.id === vm.id)).not.toHaveProperty("computer");
  });

  it("leaves bots.json alone when a save changes nothing, and writes the next real change", () => {
    const file = join(DATA_DIR, "bots.json");
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.setResumeCursor(bot.id, "claude", { sessionId: "s-1" }, bot.threadId);
    store.patchTask(bot.id, bot.threadId, { lastContextModel: "claude-sonnet-5" });
    const saved = statSync(file).ino;
    const events: unknown[] = [];
    store.onChange((change) => events.push(change));

    store.setResumeCursor(bot.id, "claude", { sessionId: "s-1" }, bot.threadId);
    store.patchTask(bot.id, bot.threadId, { lastContextModel: "claude-sonnet-5" });
    expect(statSync(file).ino).toBe(saved);
    expect(events).toEqual([{ type: "bot", botId: bot.id }, { type: "bot", botId: bot.id }]);

    store.setResumeCursor(bot.id, "claude", { sessionId: "s-2" }, bot.threadId);
    store.flushBots();
    expect(statSync(file).ino).not.toBe(saved);
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({ claude: { sessionId: "s-2" } });
  });

  it("still overwrites a bots.json changed on disk when the next save differs from it", () => {
    const file = join(DATA_DIR, "bots.json");
    const store = new Store(selection);
    const bot = store.createBot({ name: "Original" }, { seedMessages: false });
    store.setResumeCursor(bot.id, "claude", { sessionId: "s-1" }, bot.threadId);
    store.flushBots();
    const edited = JSON.parse(readFileSync(file, "utf8"));
    edited[0].name = "Edited on disk";
    writeFileSync(file, JSON.stringify(edited, null, 2));

    store.setResumeCursor(bot.id, "claude", { sessionId: "s-1" }, bot.threadId);
    store.flushBots();
    expect(JSON.parse(readFileSync(file, "utf8"))[0].name).toBe("Original");
  });

  it.skipIf(process.platform === "win32")("writes the bot and group registries owner-only and tightens loose ones on load", () => {
    const mode = (name: string) => statSync(join(DATA_DIR, name)).mode & 0o777;
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.createGroup("Team", [bot.id]);
    expect(mode("bots.json")).toBe(0o600);
    expect(mode("groups.json")).toBe(0o600);
    for (const name of ["bots.json", "groups.json"]) chmodSync(join(DATA_DIR, name), 0o644);
    const reloaded = new Store(selection);
    expect(mode("bots.json")).toBe(0o600);
    expect(mode("groups.json")).toBe(0o600);
    expect(reloaded.bots.map((record) => record.id)).toContain(bot.id);
    reloaded.createGroup("Second team", [bot.id]);
    reloaded.createBot({}, { seedMessages: false });
    expect(mode("bots.json")).toBe(0o600);
    expect(mode("groups.json")).toBe(0o600);
  });

  it("commits receipt-backed transcript changes before publishing and replays without duplicates", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const threadId = bot.threadId;
    const before = structuredClone(store.messagesFor(threadId));
    const changes = vi.fn();
    store.onChange(changes);
    const database = new DatabaseSync(join(DATA_DIR, "home-state.db"));
    const failReceipts = () => database.exec("CREATE TRIGGER reject_test_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END");
    const allowReceipts = () => database.exec("DROP TRIGGER reject_test_receipt");
    const append = () => store.appendMessage(threadId, { role: "bot", kind: "text", text: "Recorded work" }, { kind: "test.append", key: threadId });
    try {
      failReceipts();
      expect(append).toThrow("fixture receipt failure");
      expect(store.messagesFor(threadId)).toEqual(before);
      expect(mdb.readThread(threadId, "/nonexistent").messages).toEqual(before);
      expect(changes).not.toHaveBeenCalled();
      allowReceipts();
      const message = append();
      expect(append()).toEqual(message);
      expect(store.messagesFor(threadId)).toHaveLength(before.length + 1);
      expect(changes).toHaveBeenCalledTimes(1);
      changes.mockClear();
      const patch = () => store.patchMessage(threadId, message.id, { text: "Updated evidence" }, { kind: "test.patch", key: message.id });
      failReceipts();
      expect(patch).toThrow("fixture receipt failure");
      expect(store.messagesFor(threadId).at(-1)?.text).toBe("Recorded work");
      expect(mdb.readThread(threadId, "/nonexistent").messages.at(-1)?.text).toBe("Recorded work");
      expect(changes).not.toHaveBeenCalled();
      allowReceipts();
      expect(patch()?.text).toBe("Updated evidence");
      expect(patch()?.text).toBe("Updated evidence");
      expect(changes).toHaveBeenCalledTimes(1);
    } finally { database.close(); }
  });

  it("commits a confirmed model switch once, moving followers safely and rolling back failed writes", () => {
    const store = new Store(selection, undefined, (instanceId) => ({ claude: "claudeAgent", codex: "codex" })[instanceId]);
    const bot = store.createBot();
    store.patchBot(bot.id, { approvalMode: "full", alwaysAllow: ["old-tool"] });
    const first = store.activeTask(bot.id)!;
    const sibling = store.createTask(bot.id, undefined, false)!;
    const picked = store.createTask(bot.id, undefined, false)!;
    const opus = { instanceId: "claude", model: "claude-opus-5" };
    store.switchTaskModel(bot.id, picked.threadId, opus, false, false);
    const next = { instanceId: "codex", model: "fixture-model" };
    const save = vi.spyOn(store as unknown as { saveBots(bots: BotRecord[]): void }, "saveBots");
    store.switchTaskModel(bot.id, first.threadId, next, false, true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(store.projectBotForTask(bot.id, first.threadId)).toMatchObject({ modelSelection: next, approvalMode: "ask", alwaysAllow: [] });
    expect(bot).toMatchObject({ modelSelection: selection(), approvalMode: "full" });
    expect(sibling).toMatchObject({ approvalMode: "full", alwaysAllow: ["old-tool"] });
    expect(sibling.modelSelection).toBeUndefined();
    delete sibling.approvalMode;
    delete sibling.autoApprove;
    delete sibling.alwaysAllow;
    save.mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.switchTaskModel(bot.id, first.threadId, next, true, true)).toThrow("disk full");
    expect(bot).toMatchObject({ modelSelection: selection(), approvalMode: "full" });
    expect(sibling.modelSelection).toBeUndefined();
    store.switchTaskModel(bot.id, first.threadId, next, true, true);
    expect(bot).toMatchObject({ modelSelection: next, approvalMode: "ask", alwaysAllow: [] });
    expect(first.modelSelection).toBeUndefined();
    expect(sibling).toMatchObject({ approvalMode: "full", alwaysAllow: ["old-tool"] });
    expect(store.projectBotForTask(bot.id, sibling.threadId)?.modelSelection).toEqual(next);
    expect(picked).toMatchObject({ modelSelection: opus, approvalMode: "full", alwaysAllow: ["old-tool"] });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)).toMatchObject({ modelSelection: next, approvalMode: "ask" });
    expect(reloaded.taskByThread(bot.id, sibling.threadId)).toMatchObject({ approvalMode: "full" });
    expect(reloaded.taskByThread(bot.id, picked.threadId)).toMatchObject({ modelSelection: opus, approvalMode: "full" });
  });

  it("createBot seeds a greeting without promising engine-specific tools", () => {
    const store = new Store(selection);
    const bot = store.createBot();

    const messages = store.messagesFor(bot.threadId);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "bot",
      kind: "text",
      text: `Hi, I'm ${bot.name}. What would you like me to do?`,
    });
    expect(bot.modelSelection).toEqual(selection());
  });

  it("createBot seeds the greeting it is given, written once, so a dog being introduced never shows a greeting that changes", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Rover" }, { greeting: (name) => `Hi Jacob, I'm ${name}.` });

    expect(store.messagesFor(bot.threadId).map((message) => message.text)).toEqual(["Hi Jacob, I'm Rover."]);
  });

  it("clears provider-owned voice ids as one durable mutation", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    store.patchBot(first.id, { voice: "provider-a-1" });
    store.patchBot(second.id, { voice: "provider-a-2" });

    const save = vi.spyOn(store as unknown as { saveBots(bots: BotRecord[]): void }, "saveBots");
    save.mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.clearVoiceSelections()).toThrow("disk full");
    expect(first.voice).toBe("provider-a-1");
    expect(second.voice).toBe("provider-a-2");

    expect(store.clearVoiceSelections().map((bot) => bot.id).sort()).toEqual([first.id, second.id].sort());
    expect(first.voice).toBeUndefined();
    expect(second.voice).toBeUndefined();
    const reloaded = new Store(selection);
    expect(reloaded.bot(first.id)?.voice).toBeUndefined();
    expect(reloaded.bot(second.id)?.voice).toBeUndefined();
  });

  it("restarts with legacy bot and group migrations despite an unreadable team registry, without permitting later team writes", () => {
    const original = new Store(selection);
    const bot = original.createBot({ name: "Legacy bot", section: "Research" });
    const group = original.createGroup("Legacy group", [bot.id], false, "Engineering");
    original.appendMessage(group.threadId, { role: "user", kind: "text", text: "Keep the group conversation" });
    const botMessages = original.messagesFor(bot.threadId);
    const groupMessages = original.messagesFor(group.threadId);
    const bots = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    const groups = JSON.parse(readFileSync(join(DATA_DIR, "groups.json"), "utf8"));
    delete bots[0].tasks; delete bots[0].soulHash;
    delete groups[0].tasks; delete groups[0].defaultResponder;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(bots));
    writeFileSync(join(DATA_DIR, "groups.json"), JSON.stringify(groups));
    const malformed = '{"version":1,"contexts":';
    writeFileSync(SECTION_CONTEXTS_FILE, malformed);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = new Store(selection);
      expect(restored.bot(bot.id)?.tasks?.[0].threadId).toBe(bot.threadId);
      expect(restored.group(group.id)?.tasks?.[0].threadId).toBe(group.threadId);
      expect(restored.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: bot.id });
      expect(restored.messagesFor(bot.threadId)).toEqual(botMessages);
      expect(restored.messagesFor(group.threadId)).toEqual(groupMessages);
      expect(JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"))[0].tasks).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(DATA_DIR, "groups.json"), "utf8"))[0].tasks).toHaveLength(1);
      expect(warning.mock.calls.some(([message]) => String(message).includes("[teams] Startup could not register"))).toBe(true);
      const beforeBots = structuredClone(restored.bots);
      const beforeGroups = structuredClone(restored.groups);
      const beforeBotsFile = readFileSync(join(DATA_DIR, "bots.json"), "utf8");
      const beforeGroupsFile = readFileSync(join(DATA_DIR, "groups.json"), "utf8");
      expect(() => restored.setBotsSection([bot.id], "Do not create")).toThrow(/left unchanged/);
      expect(() => restored.createBot({ name: "Must not appear", section: "Do not create" })).toThrow(/left unchanged/);
      expect(() => restored.createGroup("Must not appear", [bot.id], false, "Do not create")).toThrow(/left unchanged/);
      expect(() => restored.patchGroup(group.id, { name: "Must not rename", section: "Do not create" })).toThrow(/left unchanged/);
      expect(restored.bots).toEqual(beforeBots);
      expect(restored.groups).toEqual(beforeGroups);
      expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toBe(beforeBotsFile);
      expect(readFileSync(join(DATA_DIR, "groups.json"), "utf8")).toBe(beforeGroupsFile);
      expect(new Store(selection).messagesFor(group.threadId)).toEqual(groupMessages);
      expect(readFileSync(SECTION_CONTEXTS_FILE, "utf8")).toBe(malformed);
    } finally { warning.mockRestore(); }
  });

  it("messagesTail reads a bounded page via SQL on a fresh Store, and older messages still load in full", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    for (let i = 0; i < 10; i++) {
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `message ${i}` });
    }

    const reloaded = new Store(selection);
    const tail = reloaded.messagesTail(bot.threadId, 3);
    expect(tail.messages.map((m) => m.text)).toEqual(["message 7", "message 8", "message 9"]);
    expect(tail.hasMore).toBe(true);
    expect(tail.activeLeafId).toBe(tail.messages.at(-1)!.id);

    expect(reloaded.messagesFor(bot.threadId).map((m) => m.text)).toEqual(
      Array.from({ length: 10 }, (_, i) => `message ${i}`),
    );

    const whole = new Store(selection).messagesTail(bot.threadId, 100);
    expect(whole.messages).toHaveLength(10);
    expect(whole.hasMore).toBe(false);
  });

  it("reads a tail without caching the chat, and never caches a zero-message page as an empty thread", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "keep this" });
    const read = vi.spyOn(mdb, "readThread");
    try {
      const fresh = new Store(selection);
      expect(fresh.messagesTail(bot.threadId, 10)).toMatchObject({ hasMore: false });
      expect(fresh.hasCachedThread(bot.threadId)).toBe(false);
      read.mockClear();
      expect(fresh.messagesFor(bot.threadId)).toHaveLength(1);
      expect(read).toHaveBeenCalledTimes(1);

      const zeroPage = new Store(selection);
      expect(zeroPage.messagesTail(bot.threadId, 0)).toMatchObject({ messages: [], hasMore: true });
      expect(zeroPage.messagesFor(bot.threadId)[0]?.text).toBe("keep this");
    } finally {
      read.mockRestore();
    }
  });

  it("dismisses an open options card when the user talks, and leaves live asks", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Quick question", subtitle: "", options: ["A", "B"] },
    });
    expect(quiz.card?.dismissed).toBeUndefined();

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);

    const reloaded = new Store(selection);
    expect(reloaded.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);

    const ask = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Approval needed",
        subtitle: "run rm",
        options: ["Allow", "Deny"],
        requestId: "req-1",
        tool: "Bash",
      },
    });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "later" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === ask.id)?.card?.dismissed).toBeUndefined();
  });

  it("keeps the morning note open when the person writes about it, and still closes the quiz after it", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const note = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Morning check", subtitle: "The routine “Digest” failed last time.", options: ["Not now"], morningNote: true },
    });
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Quick question", subtitle: "", options: ["A", "B"] },
    });

    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "why did it fail?" });

    const after = new Store(selection).messagesFor(bot.threadId);
    expect(after.find((m) => m.id === note.id)?.card?.dismissed).toBeUndefined();
    expect(after.find((m) => m.id === quiz.id)?.card?.dismissed).toBe(true);
  });

  it("persists a structured question card with its origin and answer across restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const secret = "sk-ant-" + "b".repeat(90);
    const ask = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Your dog has a question",
        subtitle: `Ship the release using ${secret}?`,
        options: ["Ship now", "Wait"],
        requestId: "req-q",
        questionRequest: {
          version: 1,
          origin: "output",
          questions: [{
            question: `Ship the release using ${secret}?`,
            header: "Release",
            options: [{ label: "Ship now", description: `uses ${secret}` }],
          }],
        },
      },
    });
    store.patchMessage(bot.threadId, ask.id, {
      card: {
        ...ask.card!,
        answered: "answer",
        answeredText: "The user answered your questions.\n\nQ: Ship the release?\nA: Ship now",
      },
    });

    const reloaded = new Store(selection);
    const restored = reloaded.messagesFor(bot.threadId).find((m) => m.id === ask.id)?.card;
    expect(restored?.requestId).toBe("req-q");
    expect(restored?.questionRequest?.origin).toBe("output");
    expect(restored?.questionRequest?.questions[0]?.header).toBe("Release");
    expect(restored?.answeredText).toContain("A: Ship now");
    expect(JSON.stringify(restored)).not.toContain(secret);
  });

  it("does not dismiss an open options card for bot-authored messages", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Quick question", subtitle: "", options: ["A", "B"] },
    });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "still here" });
    expect(store.messagesFor(bot.threadId).find((m) => m.id === quiz.id)?.card?.dismissed).toBeUndefined();
  });

  it("marks only the last assistant message from a settled provider turn as terminal", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const progress = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Checking connected apps.",
      turnId: "turn-1",
    });
    const final = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Here are your tasks.",
      turnId: "turn-1",
    });

    expect(store.markTerminalAssistantMessage(bot.threadId, "turn-1")?.id).toBe(final.id);
    expect(store.messagesFor(bot.threadId).find((message) => message.id === progress.id)?.turnTerminal).toBeUndefined();
    expect(store.messagesFor(bot.threadId).find((message) => message.id === final.id)?.turnTerminal).toBe(true);
    expect(new Store(selection).messagesFor(bot.threadId).find((message) => message.id === final.id)?.turnTerminal).toBe(true);
  });

  it("keeps the turn's written answer terminal when an image lands after it", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const answer = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Here is the page.", turnId: "turn-img" });
    const shot = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "",
      turnId: "turn-img",
      attachments: [{ kind: "image", path: "/attachments/shot.png", mime: "image/png" }],
    });

    expect(store.markTerminalAssistantMessage(bot.threadId, "turn-img")?.id).toBe(answer.id);
    expect(store.messagesFor(bot.threadId).find((message) => message.id === shot.id)?.turnTerminal).toBeUndefined();
  });

  it("makes an image the terminal answer of a turn that wrote nothing", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const shot = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "",
      turnId: "turn-only-image",
      attachments: [{ kind: "image", path: "/attachments/shot.png", mime: "image/png" }],
    });

    expect(store.markTerminalAssistantMessage(bot.threadId, "turn-only-image")?.id).toBe(shot.id);
  });

  it("createBot with seedMessages:false starts with an empty transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Imported" }, { seedMessages: false });
    expect(store.messagesFor(bot.threadId)).toHaveLength(0);
  });

  it("persists request provenance, failure and cancellation without altering message identity", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const source = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Fixture request", sendId: "fixture-send-id-1234" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Earlier handoff", turnId: "initial-turn",
      requestMessageId: source.id, turnTerminal: true, turnSucceeded: true });
    store.appendMessage(bot.threadId, { role: "bot", kind: "activity", turnSucceeded: false, tool: { name: "error: fixture continuation failed", ok: false } });
    store.patchMessage(bot.threadId, source.id, { requestCancelled: true, requestPending: true });
    const saved = new Store(selection).messagesFor(bot.threadId);
    expect(saved[0]).toMatchObject({ id: source.id, sendId: source.sendId, requestCancelled: true, requestPending: true });
    expect(saved[1]).toMatchObject({ id: reply.id, requestMessageId: source.id, turnSucceeded: true });
    expect(saved[2].turnSucceeded).toBe(false);
  });

  it("creates explicitly scoped tasks atomically without inheriting remembered grants or changing siblings", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { approvalMode: "full", autoApprove: false, alwaysAllow: ["old-tool"] });
    const old = store.activeTask(bot.id)!;
    const before = structuredClone(old);
    const save = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots");
    const ask = store.createTask(bot.id, "Explicit Ask", true, undefined, undefined, "ask")!;
    expect(save).toHaveBeenCalledTimes(1);
    expect(ask).toMatchObject({ approvalMode: "ask", autoApprove: false, alwaysAllow: [] });
    const full = store.createTask(bot.id, "Authorized Full", true, undefined, undefined, "full")!;
    expect(full).toMatchObject({ approvalMode: "full", autoApprove: false, alwaysAllow: [] });
    expect(old).toEqual(before);
    expect(bot).toMatchObject({ approvalMode: "full", autoApprove: false, alwaysAllow: ["old-tool"] });
  });

  it("keeps a chat's size only while the same engine is replying, since another engine may report none", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const settle = (context: { tokens?: number; engine?: string }) =>
      store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null, context })?.context;
    expect(settle({ tokens: 55_000, engine: "claudeAgent" })).toEqual({ tokens: 55_000, engine: "claudeAgent" });
    expect(settle({ engine: "claudeAgent" })).toEqual({ tokens: 55_000, engine: "claudeAgent" });
    expect(settle({ engine: "antigravityAgent" })).toBeUndefined();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.context).toBeUndefined();
  });

  it("addTaskUsage accumulates settled-turn totals per task and survives a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 1200, output: 300, cachedInput: 1000, costUsd: null })).toMatchObject({
      input: 1200,
      output: 300,
      cachedInput: 1000,
      costUsd: null,
      turns: 1,
    });
    store.addTaskUsage(bot.id, bot.threadId, { input: 800, output: 100, costUsd: null });
    store.addTaskUsage(bot.id, bot.threadId, { input: Number.NaN, output: -20, cachedInput: -5, costUsd: null });
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 0, cachedInput: 20, costUsd: null });
    expect(store.addTaskUsage(bot.id, "no-such-thread", { input: 5, output: 5, costUsd: null })).toBeNull();

    store.flushBots();
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, bot.threadId)?.usage).toMatchObject({
      input: 2010,
      output: 400,
      cachedInput: 1010,
      costUsd: null,
      turns: 4,
    });
    const withContext = store.addTaskUsage(bot.id, bot.threadId, { input: 300, output: 40, cachedInput: 250, costUsd: null, context: { tokens: 142_000, window: 272_000 } });
    expect(withContext).toMatchObject({ lastTurn: { input: 300, output: 40, cachedInput: 250, costUsd: null }, context: { tokens: 142_000, window: 272_000 } });
    const kept = store.addTaskUsage(bot.id, bot.threadId, { input: 5, output: 1, costUsd: null, context: { tokens: 0 } });
    expect(kept).toMatchObject({ lastTurn: { input: 5, output: 1, costUsd: null }, context: { tokens: 142_000, window: 272_000 } });
    expect(kept?.lastTurn).not.toHaveProperty("cachedInput");
  });

  it("shows a chat's context size during a turn, keeping its totals and window, and the turn's end still counts once", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.showTaskContext(bot.id, bot.threadId, { tokens: 90_000 })).toBe(true);
    expect(store.taskByThread(bot.id, bot.threadId)?.usage).toEqual({ input: 0, output: 0, costUsd: null, turns: 0, context: { tokens: 90_000 } });
    store.addTaskUsage(bot.id, bot.threadId, { input: 100, output: 10, costUsd: null, context: { tokens: 120_000, window: 1_000_000, windowSource: "provider" } });
    expect(store.showTaskContext(bot.id, bot.threadId, { tokens: 240_000 })).toBe(true);
    expect(store.taskByThread(bot.id, bot.threadId)?.usage).toMatchObject({ input: 100, output: 10, turns: 1, context: { tokens: 240_000, window: 1_000_000, windowSource: "provider" } });
    store.flushBots();
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.usage?.context).toEqual({ tokens: 240_000, window: 1_000_000, windowSource: "provider" });
    expect(store.showTaskContext(bot.id, "no-such-thread", { tokens: 5 })).toBe(false);
    expect(store.showTaskContext(bot.id, bot.threadId, { tokens: Number.NaN })).toBe(false);
  });

  it("corrects a legacy Fable context fallback while preserving a provider-reported smaller window", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchTask(bot.id, bot.threadId, { lastContextModel: "claude:claude-fable-5-2" });
    store.addTaskUsage(bot.id, bot.threadId, { costUsd: null, context: { tokens: 244_210, window: 200_000 } });
    const task = store.taskByThread(bot.id, bot.threadId)!;
    expect(toWireTask(task, bot.modelSelection).usage?.context).toEqual({ tokens: 244_210, window: 1_000_000, windowSource: "model" });
    expect(task.usage?.context?.window).toBe(200_000);
    store.patchTask(bot.id, bot.threadId, { lastContextModel: undefined, modelSelection: { instanceId: "claude", model: "claude-fable-5-2" } });
    expect(toWireTask(task, bot.modelSelection).usage?.context).toEqual({ tokens: 244_210, window: 1_000_000, windowSource: "model" });
    store.patchTask(bot.id, bot.threadId, { lastContextModel: "claude:claude-sonnet-5" });
    expect(toWireTask(task, bot.modelSelection).usage?.context).toEqual({ tokens: 244_210, window: 200_000 });
    store.patchTask(bot.id, bot.threadId, { lastContextModel: undefined });
    store.addTaskUsage(bot.id, bot.threadId, { costUsd: null, context: { tokens: 150_000, window: 200_000, windowSource: "provider" } });
    store.flushBots();
    const restored = new Store(selection).taskByThread(bot.id, bot.threadId)!;
    expect(toWireTask(restored, bot.modelSelection).usage?.context).toEqual({ tokens: 150_000, window: 200_000, windowSource: "provider" });
  });

  it("chain-inserts a late turn artifact after its anchor without stealing the leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const turnEnd = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done with the task" });
    const followUp = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "next question" });
    const patches: string[] = [];
    store.onChange((change) => {
      if (change.type === "message.patch") patches.push(change.message.id);
    });

    const artifact = store.insertMessageAfter(bot.threadId, turnEnd.id, { role: "bot", kind: "screen", png: "abc" });

    const path = store.activePath(bot.threadId).map((m) => m.id);
    expect(path.slice(-3)).toEqual([turnEnd.id, artifact.id, followUp.id]);
    expect(store.activePath(bot.threadId).at(-1)?.id).toBe(followUp.id);
    expect(artifact.parentId).toBe(turnEnd.id);
    expect(patches).toContain(followUp.id);
    expect(new Store(selection).messagesTail(bot.threadId, 2).activeLeafId).toBe(followUp.id);
    expect(new Store(selection).activePath(bot.threadId).map((m) => m.id)).toEqual(path);
  });

  it("insertMessageAfter is a plain append when the anchor is still the leaf, or unknown", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const turnEnd = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "done" });
    const artifact = store.insertMessageAfter(bot.threadId, turnEnd.id, { role: "bot", kind: "screen", png: "abc" });
    expect(store.activePath(bot.threadId).at(-1)?.id).toBe(artifact.id);
    expect(new Store(selection).activePath(bot.threadId).at(-1)?.id).toBe(artifact.id);

    const orphan = store.insertMessageAfter(bot.threadId, "no-such-message", { role: "bot", kind: "text", text: "x" });
    expect(store.activePath(bot.threadId).at(-1)?.id).toBe(orphan.id);
  });

  it("persists the per-bot composio gate", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { composio: false });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.composio).toBe(false);
  });

  it("persists per-bot connector tool grants without touching legacy records", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const legacy = store.createBot();
    store.patchBot(bot.id, {
      connectorTools: {
        gmail: { tools: ["GMAIL_SEND_EMAIL", "GMAIL_GET_MESSAGE", "GMAIL_SEND_EMAIL"] },
        github: { tools: "*" },
      },
    });
    expect(store.bot(bot.id)?.connectorTools).toEqual({
      gmail: { tools: ["GMAIL_SEND_EMAIL", "GMAIL_GET_MESSAGE"] },
      github: { tools: "*" },
    });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.connectorTools).toEqual(store.bot(bot.id)?.connectorTools);
    expect(reloaded.bot(legacy.id)?.connectorTools).toBeUndefined();
    expect(reloaded.bot(legacy.id)?.composio).toBeUndefined();
  });

  it("rejects malformed connector tool grants at the store boundary", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const malformed: unknown[] = [
      "nope",
      ["gmail"],
      { Gmail: { tools: "*" } },
      { "bad slug!": { tools: "*" } },
      { gmail: { tools: [] } },
      { gmail: { tools: ["gmail_send_email"] } },
      { gmail: { tools: ["GMAIL_SEND_EMAIL", 7] } },
      { gmail: { tools: "*", accountId: "private" } },
      { gmail: { tools: "GMAIL_SEND_EMAIL" } },
      { gmail: "*" },
    ];
    for (const value of malformed) {
      expect(() => store.patchBot(bot.id, { connectorTools: value as never })).toThrow(/connectorTools/);
    }
    expect(store.bot(bot.id)?.connectorTools).toBeUndefined();
    store.patchBot(bot.id, { connectorTools: {} });
    expect(store.bot(bot.id)?.connectorTools).toEqual({});
    store.patchBot(bot.id, { connectorTools: undefined });
    expect(store.bot(bot.id)?.connectorTools).toBeUndefined();
  });

  it("rotates colors across created bots", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    expect(first.color).not.toBe(second.color);
  });

  it("defaults a room to its first member and repairs the lead when membership changes", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const group = store.createGroup("Team", [first.id, second.id]);

    expect(group.defaultResponder).toEqual({ kind: "member", botId: first.id });
    store.patchGroup(group.id, { memberIds: [second.id] });
    expect(group.defaultResponder).toEqual({ kind: "member", botId: second.id });

    const reloaded = new Store(selection);
    expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: second.id });
  });

  it("persists a channel's context when it is created", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const channel = store.createGroup("Website launch", [bot.id], false, "Work");

    expect(channel.section).toBe("Work");
    expect(new Store(selection).group(channel.id)?.section).toBe("Work");
  });

  it("persists a channel's completed setup in the same create write", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const channel = store.createGroup("Launch", [bot.id], false, "Work", {
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      completed: true,
    });

    expect(channel).toMatchObject({
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      setupSkippedAt: null,
    });
    expect(channel.setupCompletedAt).toEqual(expect.any(Number));
    expect(new Store(selection).group(channel.id)).toMatchObject({
      bulletin: "Ship carefully.",
      defaultResponder: { kind: "mentions" },
      setupCompletedAt: channel.setupCompletedAt,
    });
  });

  it("migrates old rooms without routing to their first member", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const second = store.createBot();
    const group = store.createGroup("Legacy team", [first.id, second.id]);
    const groupsFile = join(DATA_DIR, "groups.json");
    const saved = JSON.parse(readFileSync(groupsFile, "utf8"));
    delete saved[0].defaultResponder;
    writeFileSync(groupsFile, JSON.stringify(saved));

    const reloaded = new Store(selection);
    expect(reloaded.group(group.id)?.defaultResponder).toEqual({ kind: "member", botId: first.id });
  });

  it("persists bots and messages across a restart, resetting busy", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { name: "Testy", busy: true });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi there" });

    const reloaded = new Store(selection);
    const back = reloaded.bot(bot.id)!;
    expect(back.name).toBe("Testy");
    expect(back.busy).toBe(false);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.at(-1)).toMatchObject({ role: "user", text: "hi there" });
  });

  it("revokes an unconfirmed elevated approval grant before startup work", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, {
      approvalMode: "full",
      approvalGrant: {
        requestId: "123e4567-e89b-42d3-a456-426614174000",
        mode: "full",
        phase: "confirmed",
      },
    });

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)).toMatchObject({
      approvalMode: "ask",
      autoApprove: false,
    });
    expect(reloaded.bot(bot.id)).not.toHaveProperty("approvalGrant");

    const persisted: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(persisted.find((candidate) => candidate.id === bot.id)).toMatchObject({
      approvalMode: "ask",
      autoApprove: false,
    });
    expect(persisted.find((candidate) => candidate.id === bot.id)).not.toHaveProperty("approvalGrant");
  });

  it("drops the retired send policy and per-app access on load", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, {
      outbound: { policy: "allow", dailyCap: 5 },
      connectorScopes: { apps: { gmail: "read" } },
    } as Partial<BotRecord>);

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)).not.toHaveProperty("outbound");
    expect(reloaded.bot(bot.id)).not.toHaveProperty("connectorScopes");
    const persisted: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(persisted.find((candidate) => candidate.id === bot.id)).not.toHaveProperty("outbound");
    expect(persisted.find((candidate) => candidate.id === bot.id)).not.toHaveProperty("connectorScopes");
    const setAside = JSON.parse(readFileSync(join(DATA_DIR, "removed-dog-settings.json"), "utf8"));
    expect(setAside).toEqual([{
      id: bot.id, name: bot.name,
      outbound: { policy: "allow", dailyCap: 5 },
      connectorScopes: { apps: { gmail: "read" } },
      removedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    }]);
    new Store(selection);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "removed-dog-settings.json"), "utf8"))).toEqual(setAside);
  });

  it.each(["prepared", "confirmed", "activated", "committed"] as const)("revokes a thread-scoped grant after restart in phase %s", (phase) => {
    const store = new Store(selection);
    const bot = store.createBot();
    const target = store.createTask(bot.id, "Target")!;
    store.patchBot(bot.id, { approvalMode: "full", approvalGrant: {
      requestId: "123e4567-e89b-42d3-a456-426614174000", mode: "full", phase, threadId: target.threadId,
    } });
    store.patchTask(bot.id, target.threadId, { approvalMode: "full" });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.approvalMode).toBe("ask");
    expect(reloaded.bot(bot.id)?.approvalGrant).toBeUndefined();
    expect(reloaded.projectBotForTask(bot.id, target.threadId)?.approvalMode).toBe("ask");
  });

  it.each(["prepared", "confirmed", "activated", "committed"] as const)("recovers a composer-only grant in phase %s without downgrading other threads", (phase) => {
    const store = new Store(selection);
    const bot = store.createBot();
    const target = store.createTask(bot.id, "Target")!;
    const sibling = store.createTask(bot.id, "Other work")!;
    store.patchBot(bot.id, { approvalMode: "full", approvalGrant: {
      requestId: "123e4567-e89b-42d3-a456-426614174000", mode: "custom", phase, threadId: target.threadId, threadOnly: true,
    } });
    store.patchTask(bot.id, target.threadId, { approvalMode: "custom" });
    store.patchTask(bot.id, sibling.threadId, { approvalMode: "full" });
    expect(store.projectBotForTask(bot.id, sibling.threadId)?.approvalGrant).toBeUndefined();
    expect(store.projectBotForTask(bot.id, target.threadId)?.approvalGrant?.phase).toBe(phase);
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.approvalMode).toBe("full");
    expect(reloaded.bot(bot.id)?.approvalGrant).toBeUndefined();
    expect(reloaded.projectBotForTask(bot.id, target.threadId)?.approvalMode).toBe("ask");
    expect(reloaded.projectBotForTask(bot.id, sibling.threadId)?.approvalMode).toBe("full");
  });

  it("normalizes persisted cloud backends without changing valid or absent values", () => {
    const store = new Store(selection);
    const boat = store.createBot();
    const vps = store.createBot();
    const invalid = store.createBot();
    const absent = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((bot) => bot.id === boat.id)!.cloudBackend = "box";
    raw.find((bot) => bot.id === vps.id)!.cloudBackend = "vps";
    (raw.find((bot) => bot.id === invalid.id) as unknown as { cloudBackend: string }).cloudBackend = "daytona";
    delete raw.find((bot) => bot.id === absent.id)!.cloudBackend;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(boat.id)?.cloudBackend).toBe("box");
    expect(reloaded.bot(vps.id)?.cloudBackend).toBe("vps");
    expect(reloaded.bot(invalid.id)?.cloudBackend).toBeUndefined();
    expect(reloaded.bot(absent.id)?.cloudBackend).toBeUndefined();

    const saved: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(saved.find((bot) => bot.id === boat.id)?.cloudBackend).toBe("box");
    expect(saved.find((bot) => bot.id === vps.id)?.cloudBackend).toBe("vps");
    expect(saved.find((bot) => bot.id === invalid.id)).not.toHaveProperty("cloudBackend");
    expect(saved.find((bot) => bot.id === absent.id)).not.toHaveProperty("cloudBackend");
  });

  it("migrates legacy browser profile references without collapsing case-distinct accounts", () => {
    const store = new Store(selection);
    const first = store.createBot();
    const duplicate = store.createBot();
    const caseVariant = store.createBot();
    const configFile = join(DATA_DIR, "config.json");
    const botsFile = join(DATA_DIR, "bots.json");
    writeFileSync(configFile, JSON.stringify({
      browserProfiles: [
        { id: "Work", name: "Primary" },
        { id: "Work", name: "Duplicate" },
        { id: "work", name: "Lowercase variant" },
      ],
    }));
    const bots: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    bots.find((bot) => bot.id === first.id)!.browserProfile = "Work";
    bots.find((bot) => bot.id === duplicate.id)!.browserProfile = "Work";
    bots.find((bot) => bot.id === caseVariant.id)!.browserProfile = "work";
    writeFileSync(botsFile, JSON.stringify(bots));

    const reloaded = new Store(selection);
    expect(reloaded.bot(first.id)?.browserProfile).toBe("work-2");
    expect(reloaded.bot(duplicate.id)?.browserProfile).toBe("work-2");
    expect(reloaded.bot(caseVariant.id)?.browserProfile).toBe("work");

    const persisted: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    expect(persisted.find((bot) => bot.id === first.id)?.browserProfile).toBe("work-2");
    expect(persisted.find((bot) => bot.id === duplicate.id)?.browserProfile).toBe("work-2");
    expect(persisted.find((bot) => bot.id === caseVariant.id)?.browserProfile).toBe("work");

    const reloadedAgain = new Store(selection);
    expect(reloadedAgain.bot(first.id)?.browserProfile).toBe("work-2");
    expect(reloadedAgain.bot(duplicate.id)?.browserProfile).toBe("work-2");
    expect(reloadedAgain.bot(caseVariant.id)?.browserProfile).toBe("work");
  });

  it("keeps explicit suffix browser references stable across legacy migration", () => {
    const store = new Store(selection);
    const upper = store.createBot();
    const canonical = store.createBot();
    const suffixed = store.createBot();
    const configFile = join(DATA_DIR, "config.json");
    const botsFile = join(DATA_DIR, "bots.json");
    writeFileSync(configFile, JSON.stringify({
      browserProfiles: [
        { id: "Work", name: "Uppercase" },
        { id: "work", name: "Canonical" },
        { id: "work-2", name: "Explicit suffix" },
      ],
    }));
    const bots: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    bots.find((bot) => bot.id === upper.id)!.browserProfile = "Work";
    bots.find((bot) => bot.id === canonical.id)!.browserProfile = "work";
    bots.find((bot) => bot.id === suffixed.id)!.browserProfile = "work-2";
    writeFileSync(botsFile, JSON.stringify(bots));

    const reloaded = new Store(selection);
    expect(reloaded.bot(upper.id)?.browserProfile).toBe("work-3");
    expect(reloaded.bot(canonical.id)?.browserProfile).toBe("work");
    expect(reloaded.bot(suffixed.id)?.browserProfile).toBe("work-2");

    const persisted: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    expect(persisted.find((bot) => bot.id === upper.id)?.browserProfile).toBe("work-3");
    expect(persisted.find((bot) => bot.id === canonical.id)?.browserProfile).toBe("work");
    expect(persisted.find((bot) => bot.id === suffixed.id)?.browserProfile).toBe("work-2");

    const reloadedAgain = new Store(selection);
    expect(reloadedAgain.bot(upper.id)?.browserProfile).toBe("work-3");
    expect(reloadedAgain.bot(canonical.id)?.browserProfile).toBe("work");
    expect(reloadedAgain.bot(suffixed.id)?.browserProfile).toBe("work-2");
  });

  it("migrates unambiguous legacy peer grants without guessing duplicate names", () => {
    const store = new Store(selection);
    const requester = store.createBot();
    const helper = store.patchBot(store.createBot().id, { name: "Helper" })!;
    store.patchBot(store.createBot().id, { name: "Twin" });
    store.patchBot(store.createBot().id, { name: "Twin" });
    store.patchBot(requester.id, {
      alwaysAllow: ["ask_bot:@Helper", "delegate_bot:@Twin", "Bash:git status"],
    });

    const reloaded = new Store(selection);
    expect(reloaded.bot(requester.id)?.alwaysAllow).toEqual([
      peerAllowKey("ask_bot", helper.id),
      "delegate_bot:@Twin",
      "Bash:git status",
    ]);

    const persisted: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    expect(persisted.find((bot) => bot.id === requester.id)?.alwaysAllow).toEqual(
      reloaded.bot(requester.id)?.alwaysAllow,
    );
  });

  it("persists a bot's effort level across a restart, defaulting to unset", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.modelSelection.effort).toBeUndefined();

    store.patchBot(bot.id, { modelSelection: { ...bot.modelSelection, effort: "high" } });

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.modelSelection.effort).toBe("high");
  });

  it("completes every new bot's selection with the workspace defaults, whichever path creates it", () => {
    const store = new Store(selection, (chosen) => ({ ...chosen, effort: "medium" }));
    const defaulted = store.createBot();
    const explicit = store.createBot({ modelSelection: { instanceId: "codex", model: "chosen" } });
    expect(explicit.modelSelection).toEqual({ instanceId: "codex", model: "chosen", effort: "medium" });
    for (const bot of [defaulted, explicit, new Store(selection).bot(explicit.id)!]) {
      expect(bot.modelSelection.effort).toBe("medium");
      expect(bot.tasks?.[0].modelSelection).toBeUndefined();
    }
  });

  it("stores variants independently; conversations without one of their own follow the bot", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = bot.threadId;
    const second = store.createTask(bot.id, "Second")!;
    const chosen = { instanceId: "opencodeGo", model: "provider/model", variant: "low" };
    store.switchTaskModel(bot.id, first, chosen, false, false);
    expect(store.projectBotForTask(bot.id, second.threadId)!.modelSelection).toEqual(selection());
    store.patchBot(bot.id, { modelSelection: { ...chosen, variant: "minimal" } });
    const future = store.createTask(bot.id, "Future")!;
    const reloaded = new Store(selection);
    expect(reloaded.projectBotForTask(bot.id, first)!.modelSelection).toEqual(chosen);
    expect(reloaded.projectBotForTask(bot.id, second.threadId)!.modelSelection).toEqual({ ...chosen, variant: "minimal" });
    expect(reloaded.projectBotForTask(bot.id, future.threadId)!.modelSelection).toEqual({ ...chosen, variant: "minimal" });
  });

  it("starts a task on a model it is handed, as its own copy, without moving the bot default", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const parent = { instanceId: "opencodeGo", model: "provider/model", variant: "low" };
    const handed = structuredClone(parent);
    const child = store.createTask(bot.id, "Child", false, undefined, undefined, undefined, handed)!;
    handed.model = "provider/changed-later";
    const fresh = store.createTask(bot.id, "Fresh", false)!;
    const reloaded = new Store(selection);
    expect(reloaded.projectBotForTask(bot.id, child.threadId)!.modelSelection).toEqual(parent);
    expect(reloaded.projectBotForTask(bot.id, fresh.threadId)!.modelSelection).toEqual(selection());
    expect(reloaded.bot(bot.id)!.modelSelection).toEqual(selection());
  });

  it("applies one reviewed default-model change and keeps a conversation's own pick", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = bot.threadId;
    const second = store.createTask(bot.id, "Second")!;
    const pinned = { instanceId: "claude", model: "claude-opus-4-5" };
    store.switchTaskModel(bot.id, first, pinned, false, false);
    const next = { instanceId: "codex", model: "gpt-5-codex" };
    expect(store.applyModelDefault(bot.id, next)?.modelSelection).toEqual(next);
    expect(store.projectBotForTask(bot.id, first)!.modelSelection).toEqual(pinned);
    expect(store.projectBotForTask(bot.id, second.threadId)!.modelSelection).toEqual(next);
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)!.modelSelection).toEqual(next);
    expect(reloaded.projectBotForTask(bot.id, first)!.modelSelection).toEqual(pinned);
    expect(reloaded.projectBotForTask(bot.id, second.threadId)!.modelSelection).toEqual(next);
  });

  it("keeps one main dog: the oldest dog first, moved on request, kept when hidden, settled after a delete", () => {
    const store = new Store(selection);
    expect(store.mainBotId()).toBeNull();
    const first = store.createBot({ section: "Work" });
    const second = store.createBot({ section: "Personal" });
    expect(store.mainBotId()).toBe(first.id);
    expect(store.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([first.id]);

    expect(store.setMainBot(second.id)?.map((bot) => bot.id).sort()).toEqual([first.id, second.id].sort());
    expect(store.setMainBot("missing")).toBeNull();
    expect(store.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([second.id]);
    expect(store.bot(first.id)?.chiefOfStaff).toBe(false);
    store.patchBot(first.id, { chiefOfStaff: true });
    expect(store.bot(first.id)?.chiefOfStaff).toBe(false);

    store.patchBot(second.id, { hidden: true });
    expect(new Store(selection).mainBotId()).toBe(second.id);

    store.deleteBot(second.id);
    expect(store.mainBotId()).toBe(first.id);
    expect(new Store(selection).bot(first.id)?.chiefOfStaff).toBe(true);
  });

  it("turns saved Chiefs of Staff into one main dog, preferring a visible unsectioned one", () => {
    const store = new Store(selection);
    const oldest = store.createBot({ section: "Ops" });
    const opsChief = store.createBot({ section: "Ops" });
    const generalChief = store.createBot();
    const saved = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as Array<Record<string, unknown>>;
    for (const bot of saved) {
      if (bot.id === opsChief.id) Object.assign(bot, { chiefOfStaff: true, managedSections: ["Sales"] });
      else if (bot.id === generalChief.id) Object.assign(bot, { chiefOfStaff: true, hidden: false });
      else delete bot.chiefOfStaff;
    }
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(saved));
    const reloaded = new Store(selection);
    expect(reloaded.mainBotId()).toBe(generalChief.id);
    expect(reloaded.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([generalChief.id]);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).some((bot: Record<string, unknown>) => "managedSections" in bot)).toBe(false);
    expect(reloaded.bot(oldest.id)?.chiefOfStaff).toBeUndefined();
  });

  it("adds and removes members together without replacing unrelated concurrent additions", () => {
    const store = new Store(selection);
    const outgoing = store.createBot({ section: "Delivery" });
    const incoming = store.createBot({ section: "Research" });
    const concurrent = store.createBot({ section: "Delivery" });
    const archived = store.createBot({ section: "Delivery" });
    store.patchBot(archived.id, { hidden: true });
    const originalThread = outgoing.threadId;
    const result = store.updateTeamMembers("Delivery", [incoming.id], [outgoing.id]);
    expect(result.ok).toBe(true);
    expect(store.bot(outgoing.id)).toMatchObject({ threadId: originalThread, section: undefined });
    expect(store.bot(incoming.id)?.section).toBe("Delivery");
    expect(store.bot(concurrent.id)?.section).toBe("Delivery");
    expect(store.bot(archived.id)?.section).toBe("Delivery");
    const restored = new Store(selection);
    expect(restored.bot(outgoing.id)?.section).toBeUndefined();
    expect(restored.bot(incoming.id)?.section).toBe("Delivery");
    expect(restored.sections).toContain("Delivery");
  });

  it("rejects stale removals without applying the additions and moves the main dog freely", () => {
    const store = new Store(selection);
    const main = store.createBot({ section: "Delivery" });
    const incoming = store.createBot({ section: "Research" });
    expect(store.updateTeamMembers("Delivery", [], [incoming.id])).toEqual({ ok: false, reason: "membership-changed" });
    expect(store.updateTeamMembers("Delivery", ["missing"], [])).toEqual({ ok: false, reason: "unavailable" });
    expect(store.updateTeamMembers("Delivery", [main.id], [main.id])).toEqual({ ok: false, reason: "membership-changed" });
    expect(store.bot(incoming.id)?.section).toBe("Research");
    expect(store.updateTeamMembers("Delivery", [incoming.id], [main.id]).ok).toBe(true);
    expect(store.bot(main.id)).toMatchObject({ section: undefined, chiefOfStaff: true });
  });

  it("keeps membership unchanged if the shared write fails", () => {
    const store = new Store(selection);
    const outgoing = store.createBot({ section: "Delivery" });
    const incoming = store.createBot({ section: "Research" });
    const write = vi.spyOn(store as any, "saveBots").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    expect(() => store.updateTeamMembers("Delivery", [incoming.id], [outgoing.id])).toThrow("disk unavailable");
    write.mockRestore();
    expect(store.bot(outgoing.id)?.section).toBe("Delivery");
    expect(store.bot(incoming.id)?.section).toBe("Research");
    expect(new Store(selection).bot(outgoing.id)?.section).toBe("Delivery");
  });

  it("files visible bots atomically without moving the main dog", () => {
    const store = new Store(selection);
    const incumbent = store.createBot({ section: "Launch" });
    const incoming = store.createBot({ section: "Research" });
    const teammate = store.createBot({ section: "Personal" });

    const result = store.setBotsSection([incoming.id, teammate.id, incoming.id], "Launch");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`unexpected section assignment failure: ${result.reason}`);
    expect(result.bots.map((bot) => bot.id)).toEqual([incoming.id, teammate.id]);
    expect(store.bot(incoming.id)?.section).toBe("Launch");
    expect(store.bot(teammate.id)?.section).toBe("Launch");

    const reloaded = new Store(selection);
    expect(reloaded.bot(incoming.id)?.section).toBe("Launch");
    expect(reloaded.bot(teammate.id)?.section).toBe("Launch");
    expect(reloaded.mainBotId()).toBe(incumbent.id);
  });

  it("rejects missing section assignments without changing bots, and files a hidden dog like any other", () => {
    const store = new Store(selection);
    store.createBot({ section: "Launch" });
    const teammate = store.createBot({ section: "Personal" });
    const hidden = store.createBot({ section: "Private" });
    store.patchBot(hidden.id, { hidden: true });

    const snapshot = () => store.bots.map((bot) => ({ id: bot.id, section: bot.section }));
    const before = snapshot();

    expect(store.setBotsSection([teammate.id, "missing"], "Launch"))
      .toEqual({ ok: false, reason: "unavailable" });
    expect(snapshot()).toEqual(before);
    expect(new Store(selection).bot(teammate.id)?.section).toBe("Personal");

    expect(store.setBotsSection([teammate.id, hidden.id], "Launch")).toMatchObject({ ok: true });
    expect(new Store(selection).bot(hidden.id)).toMatchObject({ section: "Launch", hidden: true });
  });

  it("does not change memory or emit section updates when the atomic write fails", () => {
    const store = new Store(selection);
    const bot = store.createBot({ section: "Original" });
    const changes: string[] = [];
    store.onChange((change) => {
      if (change.type === "bot") changes.push(change.botId);
    });
    (store as unknown as { saveBots: (bots?: BotRecord[]) => void }).saveBots = () => {
      throw new Error("disk unavailable");
    };

    expect(() => store.setBotsSection([bot.id], "Research")).toThrow("disk unavailable");
    expect(store.bot(bot.id)?.section).toBe("Original");
    expect(changes).toEqual([]);
  });

  it("patchMessage merges card patches and returns null for unknown ids", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const card = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Quick question", subtitle: "", options: ["A", "B"] },
    });

    const patched = store.patchMessage(bot.threadId, card.id, {
      card: { ...card.card!, answered: "Work & projects" },
    });
    expect(patched?.card?.answered).toBe("Work & projects");
    expect(store.patchMessage(bot.threadId, "nope", {})).toBeNull();
  });

  it("keeps memory and SQLite pending when a card patch cannot persist", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const card = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Quick question", subtitle: "", options: ["A", "B"] },
    });
    const update = vi.spyOn(mdb, "updateMessage").mockImplementationOnce(() => {
      throw new Error("simulated SQLite failure");
    });
    expect(() => store.patchMessage(bot.threadId, card.id, {
      card: { ...card.card!, answered: "allow" },
    })).toThrow("simulated SQLite failure");
    update.mockRestore();

    expect(store.messagesFor(bot.threadId).find((message) => message.id === card.id)?.card?.answered).toBeUndefined();
    expect(new Store(selection).messagesFor(bot.threadId).find((message) => message.id === card.id)?.card?.answered).toBeUndefined();
  });


  it("setResumeCursor persists per-instance continuations", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", "sess-abc");
    store.setResumeCursor(bot.id, "codex", "thread-xyz");

    store.flushBots();
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.resumeCursors).toEqual({ claude: "sess-abc", codex: "thread-xyz" });
  });

  it("seedIfEmpty creates exactly one starter bot, once", () => {
    const store = new Store(selection);
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);

    const reloaded = new Store(selection);
    reloaded.seedIfEmpty();
    expect(reloaded.bots).toHaveLength(1);
  });

  it("chains appended messages and keeps the newest as active leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const user = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });

    const messages = store.messagesFor(bot.threadId);
    expect(user.parentId).toBe(messages[0].id);
    expect(store.activeLeaf(bot.threadId)).toBe(user.id);
    expect(store.activePath(bot.threadId).map((m) => m.id)).toEqual(messages.map((m) => m.id));
  });

  it("branchMessage forks at the edited message and hides the old tail", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });
    const events: Array<Record<string, unknown>> = [];
    store.onChange((e) => events.push(e as unknown as Record<string, unknown>));

    const edited = store.branchMessage(bot.threadId, original.id, "v2")!;
    expect(edited.parentId).toBe(original.parentId);
    expect(store.activeLeaf(bot.threadId)).toBe(edited.id);
    expect(events.filter((e) => e.type === "message" || e.type === "thread")).toEqual([
      { type: "message", threadId: bot.threadId, message: edited },
      { type: "thread", threadId: bot.threadId, activeLeafId: edited.id },
    ]);

    const path = store.activePath(bot.threadId);
    expect(path.map((m) => m.text)).toContain("v2");
    expect(path.map((m) => m.text)).not.toContain("v1");
    expect(path.map((m) => m.id)).not.toContain(reply.id);
    expect(store.messagesFor(bot.threadId).map((m) => m.id)).toContain(original.id);

    expect(store.branchMessage(bot.threadId, "nope", "x")).toBeNull();
  });

  it("branchMessage keeps a routine's instructions marked until the person rewrites them", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const prompt = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Check the fleet.", fromRoutine: true });

    expect(store.branchMessage(bot.threadId, prompt.id, "Check the fleet.")!.fromRoutine).toBe(true);
    expect(store.branchMessage(bot.threadId, prompt.id, "Check only the laptop.")!.fromRoutine).toBeUndefined();
  });

  it("branchMessage tells clients to show the fork, keeping the edit's sendId", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });
    const changes: Array<{ type: string; activeLeafId?: string; messageId?: string }> = [];
    store.onChange((change) => {
      if (change.type === "message") changes.push({ type: "message", messageId: change.message.id });
      if (change.type === "thread") changes.push({ type: "thread", activeLeafId: change.activeLeafId });
    });

    const edited = store.branchMessage(bot.threadId, original.id, "v2", "edit-send-id")!;
    expect(edited.sendId).toBe("edit-send-id");
    expect(changes).toEqual([
      { type: "message", messageId: edited.id },
      { type: "thread", activeLeafId: edited.id },
    ]);
  });

  it("setActiveLeaf switches branches and descends to the newest leaf", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v1" });
    store.branchMessage(bot.threadId, original.id, "v2");
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answer to v2" });

    expect(store.setActiveLeaf(bot.threadId, original.id)).toBe(reply.id);
    const path = store.activePath(bot.threadId);
    expect(path.map((m) => m.text)).toContain("v1");
    expect(path.map((m) => m.text)).not.toContain("v2");

    expect(store.setActiveLeaf(bot.threadId, "nope")).toBeNull();
  });

  it("persists the branch tree and active leaf across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const original = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "v1" });
    const edited = store.branchMessage(bot.threadId, original.id, "v2")!;

    const reloaded = new Store(selection);
    expect(reloaded.activeLeaf(bot.threadId)).toBe(edited.id);
    expect(reloaded.messagesFor(bot.threadId).map((m) => m.text)).toContain("v1");
    expect(reloaded.activePath(bot.threadId).map((m) => m.text)).not.toContain("v1");
  });


  it("tolerates a corrupt bots.json by starting empty", () => {
    const store = new Store(selection);
    store.createBot();
    writeFileSync(join(DATA_DIR, "bots.json"), "{not json");

    const reloaded = new Store(selection);
    expect(reloaded.bots).toEqual([]);
  });

  it("busy is wiped even when bots.json says otherwise", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const raw: BotRecord[] = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"));
    raw.find((b) => b.id === bot.id)!.busy = true;
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));

    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.busy).toBe(false);
  });
  it("createBot with seedMessages:false starts with an empty transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Imported" }, { seedMessages: false });
    expect(store.messagesFor(bot.threadId)).toHaveLength(0);
  });

  it("persists the per-bot composio gate", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { composio: false });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.composio).toBe(false);
  });

  it("deleteBot removes the bot and its durable transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const skillState = join(DATA_DIR, "skill-state", bot.id);
    mkdirSync(skillState, { recursive: true });
    writeFileSync(join(skillState, "staged.json"), '{"writes":{}}');
    expect(new Store(selection).messagesFor(bot.threadId).length).toBeGreaterThan(0);

    expect(store.deleteBot(bot.id)).toBe(true);
    expect(store.bot(bot.id)).toBeNull();
    expect(new Store(selection).messagesFor(bot.threadId)).toHaveLength(0);
    expect(existsSync(skillState)).toBe(false);
    expect(store.deleteBot(bot.id)).toBe(false);
  });
  it("migrates a pre-branching flat transcript file", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const legacy = [
      { id: "m1", role: "bot", kind: "text", text: "hello", at: 1 },
      { id: "m2", role: "user", kind: "text", text: "hi", at: 2 },
    ];
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify(legacy));

    const reloaded = new Store(selection);
    const messages = reloaded.messagesFor(bot.threadId);
    expect(messages.map((m) => m.parentId)).toEqual([null, "m1"]);
    expect(reloaded.activeLeaf(bot.threadId)).toBe("m2");
    expect(reloaded.activePath(bot.threadId).map((m) => m.id)).toEqual(["m1", "m2"]);
  });
});

describe("Store change stream", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  const record = (store: Store) => {
    const events: Array<Record<string, unknown>> = [];
    store.onChange((e) => events.push(e as unknown as Record<string, unknown>));
    return events;
  };

  it("emits once per write, after the write, with the record it wrote", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Quiet" }, { seedMessages: false });
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(events).toEqual([{ type: "message", threadId: bot.threadId, message: m }]);
    expect(store.messagesFor(bot.threadId).at(-1)).toBe(m);
  });

  it("emits a card patch after a user message hides an open options card", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const quiz = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Quick question", subtitle: "", options: ["A", "B"] },
    });
    const events = record(store);
    const m = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(events.map((event) => event.type)).toEqual(["message", "message.patch"]);
    expect(events[0]).toEqual({ type: "message", threadId: bot.threadId, message: m });
    expect(events[1]).toMatchObject({
      type: "message.patch",
      threadId: bot.threadId,
      message: { id: quiz.id, card: { dismissed: true } },
    });
  });

  it("announces a new bot before its greeting", () => {
    const store = new Store(selection);
    const events = record(store);
    const bot = store.createBot();
    expect(events.map((event) => event.type)).toEqual(["bot", "message"]);
    expect(events[0]).toEqual({ type: "bot", botId: bot.id });
    expect(events.slice(1).every((event) => event.threadId === bot.threadId)).toBe(true);
  });

  it("every message-tree write emits a message or thread event", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "a" });
    const events = record(store);
    store.patchMessage(bot.threadId, first.id, { text: "a2" });
    store.branchMessage(bot.threadId, first.id, "b");
    store.setActiveLeaf(bot.threadId, first.id);
    store.toggleReaction(bot.threadId, first.id, "👍", "user");
    expect(events.map((e) => e.type)).toEqual(["message.patch", "message", "thread", "thread", "message.patch"]);
    expect(events[2]).toMatchObject({ type: "thread", threadId: bot.threadId, activeLeafId: (events[1] as any).message.id });
    expect(events[3]).toMatchObject({ type: "thread", threadId: bot.threadId, activeLeafId: first.id });
  });

  it("announces screen frames whose pixels are pruned", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "frame-1" });
    for (let i = 2; i <= 4; i += 1) {
      store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: `frame-${i}` });
    }
    const events = record(store);
    const newest = store.appendMessage(bot.threadId, { role: "bot", kind: "screen", png: "frame-5" });
    expect(events).toEqual([
      { type: "message.patch", threadId: bot.threadId, message: { ...first, png: undefined } },
      { type: "message", threadId: bot.threadId, message: newest },
    ]);
  });

  it("createTask records which bot opened a thread, and the record survives a reload", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const opener = store.createBot();
    const own = store.createTask(bot.id, "By a person")!;
    expect(own).not.toHaveProperty("openedBy");
    const opened = store.createTask(bot.id, "By a bot", false, undefined, { botId: opener.id, name: opener.name, at: 7 })!;
    expect(opened.openedBy).toEqual({ botId: opener.id, name: opener.name, at: 7 });
    expect(store.bot(bot.id)!.threadId).toBe(own.threadId);
    expect(store.setTaskOpenedBy(bot.id, opened.threadId, { botId: opener.id, name: opener.name, delegationId: "d-1", at: 7 })!.openedBy)
      .toEqual({ botId: opener.id, name: opener.name, delegationId: "d-1", at: 7 });
    expect(store.setTaskOpenedBy(bot.id, "no-such-thread", { botId: opener.id, name: opener.name, at: 7 })).toBeNull();
    const reloaded = new Store(selection);
    expect(reloaded.taskByThread(bot.id, opened.threadId)?.openedBy).toEqual({ botId: opener.id, name: opener.name, delegationId: "d-1", at: 7 });
    expect(reloaded.taskByThread(bot.id, own.threadId)).not.toHaveProperty("openedBy");
  });

  it("first-message titling preserves peer provenance and a person's rename", () => {
    const store = new Store(selection);
    const recipient = store.createBot({ name: "Scout" });
    const sender = store.createBot({ name: "Clive" });
    const brief = "Verify the export";
    const row = store.createTask(recipient.id, undefined, false, undefined, { botId: sender.id, name: sender.name, kind: "work", at: 10 })!;
    store.appendMessage(row.threadId, { role: "bot", kind: "text", text: `@Scout ${brief}`, at: 1_000 });
    const titled = store.titleTaskFromFirstMessage(recipient.id, `@Scout ${brief}`, row.threadId);
    expect(titled?.title).toBe(`@Scout ${brief}`);
    expect(titled?.openedBy?.botId).toBe(sender.id);
    store.renameTask(recipient.id, row.threadId, "Export verification");
    expect(store.retitleTask(recipient.id, row.threadId, `@Scout ${brief}`, "Late title")).toBeNull();
  });

  it("channel first-message titling reports the row it named, and a late retitle cannot undo a rename", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Scout" });
    const group = store.createGroup("Ops", [bot.id])!;
    const task = store.activeGroupTask(group.id)!;
    const titled = store.titleGroupTaskFromFirstMessage(group.id, "Audit the payroll", task.threadId);
    expect(titled?.threadId).toBe(task.threadId);
    expect(titled?.title).toBe("Audit the payroll");
    store.renameGroupTask(group.id, task.threadId, "Payroll audit");
    expect(store.retitleGroupTask(group.id, task.threadId, "Audit the payroll", "Payroll checks")).toBeNull();
    expect(store.activeGroupTask(group.id)!.title).toBe("Payroll audit");
    const fresh = store.createGroupTask(group.id)!.threadId;
    const freshSnippet = store.titleGroupTaskFromFirstMessage(group.id, "Draft the announcement", fresh)!.title;
    expect(store.retitleGroupTask(group.id, fresh, freshSnippet, "Draft announcement")).toMatchObject({ threadId: fresh });
    expect(store.retitleGroupTask(group.id, fresh, freshSnippet, "A second opinion")).toBeNull();
    expect(store.groupTaskByThread(group.id, fresh)!.title).toBe("Draft announcement");
  });

  it("loading collapses the duplicate live pair rows an older server minted, and a second load changes nothing", () => {
    const store = new Store(selection);
    const recipient = store.createBot({ name: "Scout" });
    const sender = store.createBot({ name: "Clive" });
    const older = store.createTask(recipient.id, "@Clive", false, undefined, { botId: sender.id, name: "Clive", kind: "pair", at: 1_000 })!;
    const olderAt = older.openedBy!.at;
    store.appendMessage(older.threadId, { role: "bot", kind: "text", text: "the predecessor's job", at: 1_000 });
    store.deleteBot(sender.id);
    const recreated = store.createBot({ name: "Clive" });
    const newer = store.createTask(recipient.id, "@Clive", false, undefined, { botId: recreated.id, name: "Clive", kind: "pair", at: 2_000 })!;
    const reloaded = new Store(selection);
    const kept = reloaded.taskByThread(recipient.id, newer.threadId)!;
    expect(kept.threadId).toBe(newer.threadId);
    const demoted = reloaded.taskByThread(recipient.id, older.threadId)!;
    expect(demoted.openedBy).toEqual({ botId: sender.id, name: "Clive", at: olderAt });
    expect(demoted.closedBy).toMatchObject({ botId: recreated.id, name: "Clive" });
    expect(reloaded.messagesFor(older.threadId).at(-1)?.text).toBe("the predecessor's job");
    expect(reloaded.tasks(recipient.id).filter((task) => task.openedBy?.kind === "pair")).toHaveLength(1);
    const again = new Store(selection);
    expect(again.taskByThread(recipient.id, older.threadId)).toEqual(demoted);
    expect(again.taskByThread(recipient.id, newer.threadId)!.openedBy).toEqual({ botId: recreated.id, name: "Clive", kind: "pair", at: 2_000 });
    expect(again.tasks(recipient.id).filter((task) => task.openedBy?.kind === "pair")).toHaveLength(1);
  });

  it("setTaskClosedBy stamps who closed a thread, survives a reload, and null reopens it", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const closer = store.createBot();
    const task = store.createTask(bot.id, "Helper")!;
    expect(task).not.toHaveProperty("closedBy");
    expect(store.setTaskClosedBy(bot.id, task.threadId, { botId: closer.id, name: closer.name, at: 9 })!.closedBy)
      .toEqual({ botId: closer.id, name: closer.name, at: 9 });
    expect(store.setTaskClosedBy(bot.id, "no-such-thread", { botId: closer.id, name: closer.name, at: 9 })).toBeNull();
    expect(new Store(selection).taskByThread(bot.id, task.threadId)?.closedBy).toEqual({ botId: closer.id, name: closer.name, at: 9 });
    expect(store.setTaskClosedBy(bot.id, task.threadId, null)).not.toHaveProperty("closedBy");
    expect(new Store(selection).taskByThread(bot.id, task.threadId)).not.toHaveProperty("closedBy");
    expect(store.patchTask(bot.id, task.threadId, { closedBy: { botId: closer.id, name: closer.name, at: 1 } } as never)).not.toHaveProperty("closedBy");
  });

  it("every bot write emits a bot event carrying only the id (the wire shape is the caller's)", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const events = record(store);
    store.patchBot(bot.id, { name: "Zed" });
    store.createTask(bot.id, "t2");
    store.switchTask(bot.id, bot.threadId);
    store.renameTask(bot.id, bot.threadId, "renamed");
    store.setResumeCursor(bot.id, "claude", "s1", bot.threadId);
    store.pinTaskCwd(bot.id, bot.threadId, "/private/workspace");
    store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 5, costUsd: null });
    expect(events.every((e) => e.type === "bot" && e.botId === bot.id)).toBe(true);
    expect(events).toHaveLength(7);
    store.deleteBot(bot.id);
    expect(events).toContainEqual({ type: "thread.deleted", threadId: bot.threadId });
    expect(events.at(-1)).toEqual({ type: "bot.deleted", botId: bot.id });
  });

  it("group writes emit group events; a listener that throws never breaks the write", () => {
    const store = new Store(selection);
    const a = store.createBot();
    const b = store.createBot();
    const events = record(store);
    store.onChange(() => {
      throw new Error("bad listener");
    });
    const g = store.createGroup("ops", [a.id, b.id]);
    store.patchGroup(g.id, { unread: true });
    expect(events.map((e) => e.type)).toEqual(["group", "group"]);
    expect(store.group(g.id)?.unread).toBe(true);
    store.deleteGroup(g.id);
    expect(events).toContainEqual({ type: "thread.deleted", threadId: g.threadId });
    expect(events.at(-1)).toEqual({ type: "group.deleted", groupId: g.id });
  });

  it("delivers each change to the listener snapshot captured before emission", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: string[] = [];
    let removeSecond = () => {};
    store.onChange(() => {
      seen.push("first");
      removeSecond();
      store.onChange(() => seen.push("late"));
    });
    removeSecond = store.onChange(() => seen.push("second"));

    store.patchBot(bot.id, { name: "Snapshot" });

    expect(seen).toEqual(["first", "second"]);
  });

  it("unsubscribe stops delivery", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: unknown[] = [];
    const off = store.onChange((e) => seen.push(e));
    off();
    store.patchBot(bot.id, { name: "x" });
    expect(seen).toEqual([]);
  });
});

describe("Store bot activity state", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("derives busy from activity, so every existing busy reader keeps working", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.activity ?? "idle").toBe("idle");
    expect(Boolean(bot.busy)).toBe(false);
    for (const [state, busy] of [
      ["working", true],
      ["waiting-on-you", true],
      ["no-signal", true],
      ["idle", false],
      ["dead", false],
    ] as const) {
      store.setActivity(bot.id, state);
      expect(store.bot(bot.id)?.activity).toBe(state);
      expect(Boolean(store.bot(bot.id)?.busy)).toBe(busy);
    }
  });

  it("emits a bot change per transition and skips a no-op", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const seen: string[] = [];
    store.onChange((c) => seen.push(c.type));
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "working");
    store.setActivity(bot.id, "idle");
    expect(seen).toEqual(["bot", "bot"]);
  });

  it("neither activity nor busy survives a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setActivity(bot.id, "waiting-on-you");
    const again = new Store(selection);
    expect(again.bot(bot.id)?.activity).toBe("idle");
    expect(Boolean(again.bot(bot.id)?.busy)).toBe(false);
  });
});

describe("Store redacts bot-authored secrets on write", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("masks a key in bot text, tools and cards — but never in what the user typed", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `Your key is ${key}` });
    expect(reply.text).not.toContain(key);
    expect(reply.text).toContain("«redacted");
    const chip = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: `Bash: export TOKEN=${key}`, ok: true, summary: `export TOKEN=${key}` },
    });
    expect(chip.tool?.name).not.toContain(key);
    expect(chip.tool?.summary).not.toContain(key);
    expect(chip.tool?.summary).toContain("«redacted");
    const card = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: { title: "Run this?", summary: `curl -H "Authorization: Bearer ${key}"`, held: `Blocked ${key}`, options: [], requestId: "r1", tool: "Bash" } as never,
    });
    expect((card.card as { summary?: string }).summary).not.toContain(key);
    expect(card.card?.held).not.toContain(key);
    const routineCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Confirm routine",
        subtitle: "Every morning",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: {
          version: 1,
          requestId: "routine-request",
          botId: bot.id,
          threadId: bot.threadId,
          createdAt: 1,
          operation: {
            action: "create",
            routine: {
              name: `Use ${key}`,
              instructions: `Send a request with ${key}`,
              schedule: { type: "daily", time: "09:00", weekdays: [1] },
              runOn: "dog",
              durationMinutes: 30,
            },
          },
        },
      },
    });
    expect(routineCard.card?.routineRequest?.operation.action).toBe("create");
    if (routineCard.card?.routineRequest?.operation.action !== "create") throw new Error("missing routine payload");
    expect(routineCard.card.routineRequest.operation.routine.name).not.toContain(key);
    expect(routineCard.card.routineRequest.operation.routine.instructions).not.toContain(key);
    const profileCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Update profile?",
        subtitle: "Why: because you asked",
        options: ["Confirm", "Cancel"],
        requestId: "profile-request",
        tool: "update_profile",
        profileRequest: {
          version: 1,
          requestId: "profile-request",
          botId: bot.id,
          threadId: bot.threadId,
          targetBotId: bot.id,
          targetName: `Scout ${key}`,
          createdAt: 1,
          reason: `because you asked about ${key}`,
          changes: { name: "Kiwi" },
          before: { name: "Scout", soul: `token ${key}` },
          expectedRevision: "r",
        },
      },
    });
    expect(profileCard.card?.profileRequest?.targetName).not.toContain(key);
    expect(profileCard.card?.profileRequest?.reason).not.toContain(key);
    expect(profileCard.card?.profileRequest?.before.soul).not.toContain(key);
    const skillCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Enable learned skill?",
        subtitle: "Review it first",
        options: ["Enable", "Dismiss"],
        requestId: "skill-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "skill-request",
          botId: bot.id,
          threadId: bot.threadId,
          stagedId: "staged-1",
          action: "create",
          name: "safe-skill",
          gist: `Uses ${key}`,
          source: `learn:${key}`,
          preview: `---\nname: safe-skill\ndescription: Uses ${key}.\n---\n`,
          sha256: "0".repeat(64),
          warnings: [`Found ${key}`],
          createdAt: 1,
        },
      },
    });
    expect(skillCard.card?.skillRequest?.gist).not.toContain(key);
    expect(skillCard.card?.skillRequest?.source).not.toContain(key);
    expect(skillCard.card?.skillRequest?.preview).not.toContain(key);
    expect(skillCard.card?.skillRequest?.sha256).toBeUndefined();
    expect(skillCard.card?.skillRequest?.warnings.join(" ")).not.toContain(key);

    const reviewedPreview = "---\nname: reviewed-skill\ndescription: Already scrubbed.\n---\n";
    const reviewedSha256 = createHash("sha256").update(reviewedPreview).digest("hex");
    const reviewedSkillCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "options",
      card: {
        title: "Enable reviewed skill?",
        subtitle: "Review it first",
        options: ["Enable", "Deny"],
        requestId: "reviewed-skill-request",
        tool: "stage_skill",
        skillRequest: {
          version: 1,
          requestId: "reviewed-skill-request",
          botId: bot.id,
          threadId: bot.threadId,
          stagedId: "staged-2",
          action: "create",
          name: "reviewed-skill",
          gist: "Already scrubbed.",
          source: "learn:reviewed-skill",
          preview: reviewedPreview,
          sha256: reviewedSha256,
          warnings: [],
          createdAt: 2,
        },
      },
    });
    expect(reviewedSkillCard.card?.skillRequest?.preview).toBe(reviewedPreview);
    expect(reviewedSkillCard.card?.skillRequest?.sha256).toBe(reviewedSha256);
    const runCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "routine.run",
      text: `Routine ${key} completed`,
      routineRun: {
        runId: "run-1",
        routineId: "routine-1",
        routineName: `Report ${key}`,
        status: "completed",
        executionThreadId: "execution-1",
        summary: `Finished with ${key}`,
        error: `Ignored ${key}`,
      },
    });
    expect(runCard.routineRun?.routineName).not.toContain(key);
    expect(runCard.routineRun?.summary).not.toContain(key);
    expect(runCard.routineRun?.error).not.toContain(key);
    const secretCard = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "secret",
      secret: {
        target: "xaiApiKey",
        label: "xAI API key",
        description: `The agent accidentally included ${key}`,
        placeholder: "xai-…",
        helpUrl: "https://console.x.ai/",
        requestKey: "credential-request",
      },
    });
    expect(secretCard.secret?.description).not.toContain(key);
    const mine = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `use ${key} for the api` });
    expect(mine.text).toContain(key);
    const again = new Store(selection);
    expect(again.messagesFor(bot.threadId).find((m) => m.id === reply.id)?.text).not.toContain(key);
  });
});

describe("Store task usage", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("banks each turn's tokens and cost on the task, counting turns", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 100, output: 20, costUsd: 0.01 })).toMatchObject({
      input: 100,
      output: 20,
      costUsd: 0.01,
      turns: 1,
    });
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 50, output: 5, costUsd: 0.005 })).toMatchObject({
      input: 150,
      output: 25,
      costUsd: 0.015,
      turns: 2,
    });
    expect(store.taskByThread(bot.id, bot.threadId)?.usage).toMatchObject({ input: 150, output: 25, costUsd: 0.015, turns: 2 });
  });

  it("keeps cost null until some turn reports one, then sums only reported costs", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.costUsd).toBeNull();
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: 0.02 })?.costUsd).toBe(0.02);
    expect(store.addTaskUsage(bot.id, bot.threadId, { input: 10, output: 1, costUsd: null })?.costUsd).toBe(0.02);
  });

  it("counts a turn that reported no tokens at all", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, bot.threadId, { costUsd: null })).toMatchObject({ input: 0, output: 0, costUsd: null, turns: 1 });
  });

  it("ignores an unknown task", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.addTaskUsage(bot.id, "nope", { input: 1, output: 1, costUsd: null })).toBeNull();
  });
});

describe("Store task working folder", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("pins the bot's folder onto a task on its first turn, and never again", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });

    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/tmp/project-a");

    store.patchBot(bot.id, { cwd: "/tmp/project-b" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");

    const next = store.createTask(bot.id, "second")!;
    expect(store.pinTaskCwd(bot.id, next.threadId)).toBe("/tmp/project-b");
  });

  it("pins a private-only conversation to its own folder when it first runs, and never moves one that already ran elsewhere", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    const ran = bot.threadId;
    expect(store.pinTaskCwd(bot.id, ran, "/tmp/private-old")).toBe("/tmp/project-a");
    const fresh = store.createTask(bot.id, "fresh")!;
    expect(store.pinTaskCwd(bot.id, fresh.threadId, "/tmp/private-fresh", { privateOnly: true })).toBe("/tmp/private-fresh");
    expect(store.pinTaskCwd(bot.id, ran, "/tmp/private-old", { privateOnly: true })).toBe("/tmp/project-a");
    expect(store.taskByThread(bot.id, ran)?.cwd).toBe("/tmp/project-a");
  });

  it("pins the default (null) when the bot has no folder, so a later folder can't move a live session", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeNull();
  });

  it("pins a supplied private workspace when the bot has no custom folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(store.pinTaskCwd(bot.id, bot.threadId, "/private/bot-workspace")).toBe("/private/bot-workspace");
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBe("/private/bot-workspace");
  });

  it("a legacy task that already has a session pins to the default, not the bot's new folder", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", "sess-1", bot.threadId);
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
  });
});

describe("Store room working folder", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("pins the room's folder on its first turn, and never again", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    store.patchGroup(group.id, { cwd: "/tmp/project-a" });

    expect(store.pinGroupCwd(group.id)).toBe("/tmp/project-a");
    expect(store.group(group.id)?.pinnedCwd).toBe("/tmp/project-a");

    store.patchGroup(group.id, { cwd: "/tmp/project-b" });
    expect(store.pinGroupCwd(group.id)).toBe("/tmp/project-a");

    const reloaded = new Store(selection);
    expect(reloaded.pinGroupCwd(group.id)).toBe("/tmp/project-a");
  });

  it("pins the default (null) when the room has no folder, so a later folder can't move a running room", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const group = store.createGroup("Team", [bot.id]);
    expect(store.pinGroupCwd(group.id)).toBeNull();
    store.patchGroup(group.id, { cwd: "/tmp/project-a" });
    expect(store.pinGroupCwd(group.id)).toBeNull();
    expect(store.group(group.id)?.pinnedCwd).toBeNull();
  });
});

describe("Store task working folder — cloud runs", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });
  it("a cloud run pins the default so the bot's host folder never shows for that task", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { cwd: "/tmp/project-a" });
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBe("/tmp/project-a");
    expect(store.pinTaskCwd(bot.id, bot.threadId, undefined, { none: true })).toBeNull();
    expect(store.taskByThread(bot.id, bot.threadId)?.cwd).toBeNull();
    expect(store.pinTaskCwd(bot.id, bot.threadId)).toBeNull();
  });
});

describe("soul", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("seeds an empty soul with its hash and writes the SOUL.md mirror on create", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(bot.soul).toBe("");
    expect(bot.soulHash).toBe(soulHash(""));
    expect(readFileSync(soulFile(bot.id), "utf8")).toBe("");
  });

  it("setSoul rewrites the record, the hash, the mirror, and clears drift", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { soulDrift: true });
    const updated = store.setSoul(bot.id, "Be brief.");
    expect(updated?.soul).toBe("Be brief.");
    expect(updated?.soulHash).toBe(soulHash("Be brief."));
    expect(updated?.soulDrift).toBe(false);
    expect(readFileSync(soulFile(bot.id), "utf8")).toBe("Be brief.");
    expect(store.setSoul("nope", "x")).toBeNull();
  });

  it("backfills old bots' mirrors before the first non-soul history change", async () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const raw = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as Record<string, unknown>[];
    for (const record of raw) {
      delete record.soul;
      delete record.soulHash;
    }
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(raw));
    rmSync(join(DATA_DIR, "bots", bot.id), { recursive: true, force: true });
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.soul).toBe("");
    expect(reloaded.bot(bot.id)?.soulHash).toBe(soulHash(""));
    expect(readFileSync(soulFile(bot.id), "utf8")).toBe("");
    reloaded.patchBot(bot.id, { title: "Tracker" });
    recordProfileChange(bot.id, "user", "api", { title: "" }, { title: "Tracker" });
    await flushProfileHistory(bot.id);
    expect(readHistory(bot.id)).toMatchObject([{ field: "title", after: "Tracker" }]);
  });

  it("preserves externally edited mirrors on reload", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setSoul(bot.id, "canonical");
    writeFileSync(soulFile(bot.id), "user edit");
    const reloaded = new Store(selection);
    expect(reloaded.bot(bot.id)?.soul).toBe("canonical");
    expect(readFileSync(soulFile(bot.id), "utf8")).toBe("user edit");
  });

  it("keeps all profile fields, the receipt and mirror unchanged when persistence fails", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const before = JSON.parse(JSON.stringify(bot));
    const save = vi.spyOn(store as unknown as { saveBots(bots: BotRecord[]): void }, "saveBots")
      .mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.patchBotProfile(bot.id, { name: "Kiwi", soul: "new", lastProfileRequestId: "card" })).toThrow("disk full");
    expect(bot).toEqual(before);
    expect(readFileSync(soulFile(bot.id), "utf8")).toBe("");
    expect(JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8"))[0].name).toBe(before.name);
    save.mockRestore();
    const emit = vi.fn();
    store.onChange(emit);
    store.patchBotProfile(bot.id, { name: "Kiwi", soul: "new", lastProfileRequestId: "card" });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(new Store(selection).bot(bot.id)).toMatchObject({ name: "Kiwi", soul: "new", lastProfileRequestId: "card" });
  });

  it("keeps runtime revocations effective in memory even when persistence fails", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { browser: true });
    const save = vi.spyOn(store as unknown as { saveBots(bots: BotRecord[]): void }, "saveBots")
      .mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => store.patchBot(bot.id, { browser: false })).toThrow("disk full");
    expect(bot.browser).toBe(false);
    save.mockRestore();
  });

  it("deleteBot removes the bot folder with the workspace", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    expect(existsSync(soulFile(bot.id))).toBe(true);
    store.deleteBot(bot.id);
    expect(existsSync(join(DATA_DIR, "bots", bot.id))).toBe(false);
  });

  it("setSoul still returns the updated record when the mirror write fails", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const folder = join(DATA_DIR, "bots", bot.id);
    rmSync(folder, { recursive: true, force: true });
    writeFileSync(folder, "not a directory");
    try {
      const call = () => store.setSoul(bot.id, "Be brief.");
      expect(call).not.toThrow();
      const updated = call();
      expect(updated?.soul).toBe("Be brief.");
      expect(updated?.soulHash).toBe(soulHash("Be brief."));
    } finally {
      rmSync(folder, { force: true });
    }
  });

  it("evicts least-recently-used idle threads when the thread cache cap is exceeded and reloads cleanly from SQLite", () => {
    const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 2, maxMessages: 100 });
    const bot = store.createBot();
    const t1 = bot.threadId;
    const t2 = store.createTask(bot.id, "Two")!.threadId;
    const t3 = store.createTask(bot.id, "Three")!.threadId;
    const m1 = store.appendMessage(t1, { role: "user", kind: "text", text: "first" });
    store.appendMessage(t2, { role: "user", kind: "text", text: "second" });
    expect(store.hasCachedThread(t1)).toBe(true);
    expect(store.hasCachedThread(t2)).toBe(true);
    store.messagesFor(t1);
    store.appendMessage(t3, { role: "user", kind: "text", text: "third" });
    expect(store.cachedThreadCount()).toBe(2);
    expect(store.hasCachedThread(t1)).toBe(true);
    expect(store.hasCachedThread(t2)).toBe(false);
    expect(store.hasCachedThread(t3)).toBe(true);
    expect(store.messagesFor(t2).map((m) => m.text)).toContain("second");
    expect(store.activeLeaf(t1)).toBe(m1.id);
  });

  it("does not pin a single huge idle thread in Store.threads and still preserves writes", () => {
    const seed = new Store(selection);
    const bot = seed.createBot();
    for (let i = 0; i < 12; i += 1) seed.appendMessage(bot.threadId, { role: "user", kind: "text", text: `msg-${i}` });

    const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 8, maxMessages: 10 });
    const history = store.messagesFor(bot.threadId);
    expect(history.length).toBeGreaterThan(10);
    expect(store.hasCachedThread(bot.threadId)).toBe(false);
    expect(store.cachedThreadCount()).toBe(0);

    const added = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "after-page" });
    expect(store.hasCachedThread(bot.threadId)).toBe(false);
    const patched = store.patchMessage(bot.threadId, added.id, { text: "after-page-edited" });
    expect(patched?.text).toBe("after-page-edited");
    expect(store.messagesFor(bot.threadId).at(-1)?.text).toBe("after-page-edited");
  });

  it("keeps busy bot and group threads cached during active turns and evicts once they go idle", () => {
    const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 1, maxMessages: 5 });
    const bot = store.createBot();
    const second = store.createTask(bot.id, "Second")!.threadId;
    const room = store.createGroup("Room", [bot.id]);

    store.setTaskActivity(bot.id, bot.threadId, "working");
    for (let i = 0; i < 6; i += 1) store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `busy-${i}` });
    store.patchGroup(room.id, { busyBotId: bot.id });
    store.appendMessage(room.threadId, { role: "user", kind: "text", text: "room-busy" });
    store.appendMessage(second, { role: "user", kind: "text", text: "idle-second" });

    expect(store.hasCachedThread(bot.threadId)).toBe(true);
    expect(store.hasCachedThread(room.threadId)).toBe(true);
    expect(store.hasCachedThread(second)).toBe(true);

    store.setTaskActivity(bot.id, bot.threadId, "idle");
    expect(store.hasCachedThread(bot.threadId)).toBe(false);
    expect(store.hasCachedThread(room.threadId)).toBe(true);

    store.patchGroup(room.id, { busyBotId: null });
    expect(store.cachedThreadCount()).toBeLessThanOrEqual(1);
    expect(store.messagesFor(bot.threadId).map((m) => m.text)).toContain("busy-5");
    expect(store.messagesFor(room.threadId).map((m) => m.text)).toContain("room-busy");
  });

describe("bookkeeping saves", () => {
  beforeEach(async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, BOTS_FLUSH_MS + 200));
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("write a turn's bookkeeping within a moment, as one write for a burst", async () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const write = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots");
    const background = vi.spyOn(store as unknown as { writeBotsInBackground(): void }, "writeBotsInBackground");
    for (let turn = 0; turn < 20; turn++) store.setResumeCursor(bot.id, "claude", { sessionId: `s-${turn}` }, bot.threadId);
    expect(background).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, BOTS_FLUSH_MS + 50));
    await store.settledBots();
    expect(background).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(new Store(selection).bot(bot.id)?.resumeCursors).toEqual({ claude: { sessionId: "s-19" } });
  });

  it("write bookkeeping off the main thread, and a direct save made meanwhile wins over the one in flight", async () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const inside = store as unknown as { botsWriting: unknown; writeBotsInBackground(): void };
    store.setResumeCursor(bot.id, "claude", { sessionId: "background" }, bot.threadId);
    inside.writeBotsInBackground();
    expect(inside.botsWriting).toBeTruthy();
    store.patchBot(bot.id, { name: "Saved now" });
    await store.settledBots();
    const reloaded = new Store(selection).bot(bot.id);
    expect(reloaded?.name).toBe("Saved now");
    expect(reloaded?.resumeCursors).toEqual({ claude: { sessionId: "background" } });
    expect(readdirSync(DATA_DIR).filter((name) => name.startsWith("bots.json.") && name.endsWith(".tmp"))).toEqual([]);
  });

  it("save the latest bookkeeping when the server stops while a background write is in flight", async () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.setResumeCursor(bot.id, "claude", { sessionId: "first" }, bot.threadId);
    await new Promise((resolve) => setTimeout(resolve, BOTS_FLUSH_MS + 5));
    store.setResumeCursor(bot.id, "claude", { sessionId: "last" }, bot.threadId);
    store.flushBots();
    expect(new Store(selection).bot(bot.id)?.resumeCursors).toEqual({ claude: { sessionId: "last" } });
    await store.settledBots();
    expect(new Store(selection).bot(bot.id)?.resumeCursors).toEqual({ claude: { sessionId: "last" } });
  });
});


describe("task patches that change nothing", () => {
  it("do not write the dogs file when a turn marks an already read chat as read, and save read marks with the bookkeeping", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.patchTask(bot.id, bot.threadId, { unread: false, surface: undefined });
    const write = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots");
    const changes: string[] = [];
    store.onChange((change) => changes.push(change.type));
    expect(store.patchTask(bot.id, bot.threadId, { unread: false })).toBe(store.taskByThread(bot.id, bot.threadId));
    expect(store.patchTask(bot.id, bot.threadId, { surface: undefined, resumeCursors: {} })).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
    store.patchTask(bot.id, bot.threadId, { unread: true, lastContextModel: "claude-sonnet-5" });
    expect(write).not.toHaveBeenCalled();
    expect(changes).toEqual(["bot", "bot", "bot"]);
    store.flushBots();
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)).toMatchObject({ unread: true, lastContextModel: "claude-sonnet-5" });
    store.patchTask(bot.id, bot.threadId, { title: "Renamed", unread: false });
    expect(write).toHaveBeenCalledTimes(2);
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.title).toBe("Renamed");
  });
});

describe("waiting asks in a chat", () => {
  it("finds a waiting ask in a chat that is not cached without loading the chat, and sees it settle", () => {
    const seed = new Store(selection);
    const bot = seed.createBot({}, { seedMessages: false });
    const quiet = seed.createTask(bot.id, "Quiet", false)!;
    for (let i = 0; i < 5; i++) seed.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `line ${i}` });
    const ask = seed.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Helper needs you", needsYou: { status: "waiting" } } as never);
    seed.appendMessage(quiet.threadId, { role: "bot", kind: "text", text: "nothing to ask" });
    const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 8, maxMessages: 1_000, availableMemory: () => 16 * 1024 ** 3 });
    expect(store.hasWaitingAsk(bot.threadId)).toBe(true);
    expect(store.hasWaitingAsk(quiet.threadId)).toBe(false);
    expect(store.hasWaitingAsk("no-such-chat")).toBe(false);
    expect(store.cachedThreadCount()).toBe(0);
    store.patchMessage(bot.threadId, ask.id, { needsYou: { status: "answered" } } as never);
    expect(store.hasWaitingAsk(bot.threadId)).toBe(false);
  });
});

describe("finding a chat's dog", () => {
  it("remembers which dog owns a chat and notices when the chat moves or the dog goes", () => {
    const store = new Store(selection);
    const first = store.createBot({}, { seedMessages: false });
    const second = store.createBot({}, { seedMessages: false });
    const task = store.createTask(second.id, "Work", false)!;
    expect(store.botByThread(task.threadId)?.id).toBe(second.id);
    const scans = vi.spyOn(store.bots, "find");
    for (let i = 0; i < 50; i++) expect(store.botByThread(task.threadId)?.id).toBe(second.id);
    expect(scans).not.toHaveBeenCalled();
    scans.mockRestore();
    const moved = store.bot(second.id)!.tasks!.find((candidate) => candidate.threadId === task.threadId)!;
    store.bot(second.id)!.tasks = store.bot(second.id)!.tasks!.filter((candidate) => candidate !== moved);
    store.bot(first.id)!.tasks = [moved, ...store.bot(first.id)!.tasks!];
    expect(store.botByThread(task.threadId)?.id).toBe(first.id);
    store.deleteBot(first.id);
    expect(store.botByThread(task.threadId)).toBeNull();
    expect(store.botByThread("no-such-chat")).toBeNull();
  });
});

describe("finding a chat's task", () => {
  it("finds the task that owns a chat across dogs, and nothing for a group chat", () => {
    const store = new Store(selection);
    const first = store.createBot({}, { seedMessages: false });
    const second = store.createBot({}, { seedMessages: false });
    const task = store.createTask(second.id, "Second's work", false)!;
    const room = store.createGroup("Room", [first.id, second.id]);
    expect(store.taskForThread(task.threadId)).toBe(store.taskByThread(second.id, task.threadId));
    expect(store.taskForThread(first.threadId)).toBe(store.activeTask(first.id));
    expect(store.taskForThread(room.threadId)).toBeUndefined();
  });
});

describe("checking whole chats without the chat cache", () => {
  it("reads an idle chat whole without caching it or pushing other chats out", () => {
    const seed = new Store(selection);
    const bots = Array.from({ length: 6 }, () => seed.createBot({}, { seedMessages: false }));
    for (const bot of bots) for (let i = 0; i < 3; i++) seed.appendMessage(bot.threadId, { role: "user", kind: "text", text: `${bot.id}-${i}` });
    const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 2, maxMessages: 100, availableMemory: () => 16 * 1024 ** 3 });
    store.messagesFor(bots[0]!.threadId);
    store.messagesFor(bots[1]!.threadId);
    for (const bot of bots.slice(2)) {
      const read = store.messagesWithoutCaching(bot.threadId);
      expect(read.map((m) => m.text)).toEqual([0, 1, 2].map((i) => `${bot.id}-${i}`));
      expect(read[1]!.parentId).toBe(read[0]!.id);
    }
    expect(store.hasCachedThread(bots[0]!.threadId)).toBe(true);
    expect(store.hasCachedThread(bots[1]!.threadId)).toBe(true);
    expect(store.cachedThreadCount()).toBe(2);
    const added = store.appendMessage(bots[0]!.threadId, { role: "user", kind: "text", text: "fresh" });
    expect(store.messagesWithoutCaching(bots[0]!.threadId).at(-1)).toBe(added);
  });
});

describe("chat cache with many busy dogs", () => {
  it("reads hundreds of idle chats past a full cache while 200 dogs are busy without stalling", () => {
    const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 220, maxMessages: 100_000, availableMemory: () => 16 * 1024 ** 3 });
    const quiet = vi.spyOn(store as unknown as { saveBots(): void }, "saveBots").mockImplementation(() => {});
    const bots = Array.from({ length: 200 }, () => store.createBot({}, { seedMessages: false }));
    const idle: string[] = [];
    for (const bot of bots) {
      for (let i = 0; i < 14; i++) idle.push(store.createTask(bot.id, `t${i}`, false)!.threadId);
      store.setTaskActivity(bot.id, bot.threadId, "working");
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "go" });
    }
    quiet.mockRestore();
    const busyChecks = vi.spyOn(store as unknown as { isThreadBusy(id: string): boolean }, "isThreadBusy");
    for (const threadId of idle) store.messagesFor(threadId);
    expect(store.cachedThreadCount()).toBe(220);
    for (const bot of bots) expect(store.hasCachedThread(bot.threadId)).toBe(true);
    expect(busyChecks.mock.calls.length).toBeLessThan(idle.length);
  }, 60_000);
});

describe("chat cache under memory pressure", () => {
  it("keeps fewer chats in memory while the home is short of memory", () => {
    let available = 8 * 1024 ** 3;
    vi.useFakeTimers();
    try {
      const store = new Store(selection, undefined, undefined, undefined, { maxThreads: 80, maxMessages: 100_000, availableMemory: () => available });
      const bots = Array.from({ length: 70 }, () => store.createBot({}, { seedMessages: false }));
      for (const bot of bots) store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
      for (const bot of bots) store.messagesFor(bot.threadId);
      expect(store.cachedThreadCount()).toBe(70);
      available = 3 * 1024 ** 3;
      vi.advanceTimersByTime(1_001);
      store.messagesFor(bots[0]!.threadId);
      store.appendMessage(bots[1]!.threadId, { role: "user", kind: "text", text: "again" });
      expect(store.cachedThreadCount()).toBeLessThanOrEqual(64);
    } finally {
      vi.useRealTimers();
    }
  });
});

});
