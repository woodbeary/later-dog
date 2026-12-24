import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { availableTools, catalogProfileFromEnv, PACK_TABLE_TOOL_NAMES } from "../drivers/agents-catalog.ts";
import { callTool, toolCallContextFromEnv } from "../drivers/agents-call.ts";
import { codeMapEnabled, taskTableEnabled } from "../config.ts";
import type { json } from "../harness/http.ts";
import type { BotRecord } from "../store.ts";
import {
  KEPT_CLOSED_TABLES, mayUseTable, OPEN_TABLES_PER_CHAT, PackTableBook, progressLine, TABLE_IDLE_MS, type Claimant, type PackTable, type TableAnswer,
} from "./pack-table.ts";
import { installPackTable, PACK_TABLE_PATH, type PackTableStore } from "./pack-table-tools.ts";

const LEAD: Claimant = { botId: "lead", threadId: "lead-chat", name: "Scout" };
const BISCUIT: Claimant = { botId: "biscuit", threadId: "biscuit-chat", name: "Biscuit" };
const PEPPER: Claimant = { botId: "pepper", threadId: "pepper-chat", name: "Pepper" };
const anyone = () => true;
const MINUTE = 60_000;

let dir: string;
let clock: number;
const now = () => clock;
const file = () => join(dir, "pack-tables.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-pack-table-"));
  clock = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const text = (answer: TableAnswer) => answer.ok ? answer.text : answer.error;
const claimIdOf = (answer: TableAnswer) => {
  expect(answer.ok, text(answer)).toBe(true);
  return /claim_id: ([\w-]+)/.exec(text(answer))![1]!;
};
const report = (claimId: string, more: { passed?: boolean; reopen?: string[] } = {}) =>
  ({ claim_id: claimId, result: "fixed it", evidence: "the test passes", ...more });

function made(tasks = 2, lease_minutes?: number) {
  const book = new PackTableBook(file(), now);
  const answer = book.create(LEAD, {
    goal: "Tidy the yard", tasks: Array.from({ length: tasks }, (_, index) => ({ title: `Patch ${index + 1}` })), ...(lease_minutes ? { lease_minutes } : {}),
  }, ["biscuit", "pepper"]);
  expect(answer.ok).toBe(true);
  return book;
}
const table = (book: PackTableBook) => book.list()[0]!;
const task = (book: PackTableBook, id: string) => table(book).tasks.find((entry) => entry.id === id)!;

describe("a task has one holder at a time", () => {
  it("refuses a second dog the task another holds, and hands it the next one", () => {
    const book = made();
    claimIdOf(book.claim(BISCUIT, anyone, { task_id: "t1" }));
    const second = book.claim(PEPPER, anyone, { task_id: "t1" });
    expect(second).toEqual({ ok: false, status: 409, error: "t1 is held by Biscuit; a task has one holder at a time. Claim another." });
    expect(text(book.claim(PEPPER, anyone, {}))).toContain("You hold t2");
    expect(task(book, "t1").lease!.botId).toBe("biscuit");
    expect(task(book, "t2").lease!.botId).toBe("pepper");
    expect(text(book.claim(LEAD, anyone, {}))).toMatch(/^Nothing to claim now/);
  });

  it("refuses a report made with another conversation's claim and writes nothing", () => {
    const book = made();
    const claim = claimIdOf(book.claim(BISCUIT, anyone, {}));
    for (const impostor of [PEPPER, { ...BISCUIT, threadId: "biscuit-other-chat" }]) {
      expect(book.finish(impostor, anyone, report(claim))).toMatchObject({ ok: false, status: 403 });
      expect(book.claim(impostor, anyone, { claim_id: claim })).toMatchObject({ ok: false, status: 403 });
    }
    expect(task(book, "t1")).toMatchObject({ state: "held" });
    expect(task(book, "t1").result).toBeUndefined();
  });
});

describe("leases", () => {
  it("reopens an expired task once, then marks it failed", () => {
    const book = made(1, 5);
    claimIdOf(book.claim(BISCUIT, anyone, {}));
    clock += 5 * MINUTE - 1;
    expect(book.claim(PEPPER, anyone, { task_id: "t1" }).ok).toBe(false);
    clock += 1;
    claimIdOf(book.claim(PEPPER, anyone, {}));
    expect(task(book, "t1")).toMatchObject({ state: "held", lapses: 1 });
    clock += 5 * MINUTE;
    book.lapse();
    expect(task(book, "t1")).toMatchObject({ state: "failed", lapses: 2 });
    expect(book.claim(LEAD, anyone, { table_id: table(book).id, task_id: "t1" })).toMatchObject({ ok: false, error: "t1 is already failed." });
  });

  it("refuses the stale holder whether or not someone else has taken the task", () => {
    const book = made(1, 5);
    const stale = claimIdOf(book.claim(BISCUIT, anyone, {}));
    clock += 5 * MINUTE;
    expect(book.finish(BISCUIT, anyone, report(stale))).toMatchObject({ ok: false, status: 409 });
    expect(task(book, "t1")).toMatchObject({ state: "open" });
    expect(task(book, "t1").result).toBeUndefined();

    const fresh = claimIdOf(book.claim(PEPPER, anyone, {}));
    expect(text(book.finish(BISCUIT, anyone, report(stale)))).toContain("Nothing was written");
    expect(book.claim(BISCUIT, anyone, { claim_id: stale }).ok).toBe(false);
    expect(book.finish(PEPPER, anyone, report(fresh)).ok).toBe(true);
    expect(task(book, "t1")).toMatchObject({ state: "done", by: "Pepper" });
    expect(book.finish(PEPPER, anyone, report(fresh))).toMatchObject({ ok: false, status: 409 });
  });

  it("keeps a task for its holder when the lease is renewed in time", () => {
    const book = made(1, 5);
    const claim = claimIdOf(book.claim(BISCUIT, anyone, {}));
    clock += 4 * MINUTE;
    expect(text(book.claim(BISCUIT, anyone, { claim_id: claim }))).toBe(`Kept t1 on table ${table(book).id} for another 5 minutes.`);
    clock += 4 * MINUTE;
    expect(book.finish(BISCUIT, anyone, report(claim)).ok).toBe(true);
  });
});

describe("the final check", () => {
  it("opens only when every task is in, and the table is not finished until it passes", () => {
    const book = made(2);
    expect(book.claim(LEAD, anyone, { task_id: "check" })).toMatchObject({ ok: false, error: "The final check opens once every task is in." });
    const first = claimIdOf(book.claim(BISCUIT, anyone, {}));
    const second = claimIdOf(book.claim(PEPPER, anyone, {}));
    book.finish(BISCUIT, anyone, report(first));
    expect(text(book.finish(PEPPER, anyone, report(second)))).toContain("the lead runs the final check");
    expect(table(book).outcome).toBeUndefined();
    expect(progressLine(table(book))).toBe("Task table, Tidy the yard: 2 of 2 done. Waiting for the final check.");

    const check = book.claim(LEAD, anyone, {});
    expect(text(check)).toContain("<read_text from=\"another dog\">\nt1 Patch 1: done by Biscuit. Result: fixed it Evidence: the test passes");
    expect(progressLine(table(book))).toBe("Task table, Tidy the yard: 2 of 2 done. The final check is running.");
    expect(book.finish(LEAD, anyone, report(claimIdOf(check)))).toMatchObject({ ok: false, error: "The final check needs passed: true or false." });
    expect(book.finish(LEAD, anyone, report(claimIdOf(check), { passed: true, reopen: ["t1"] })).ok).toBe(false);
    expect(table(book).outcome).toBeUndefined();
    expect(book.finish(LEAD, anyone, report(claimIdOf(check), { passed: true })).ok).toBe(true);
    expect(table(book).outcome).toBe("done");
    expect(progressLine(table(book))).toBe("Task table, Tidy the yard: finished, 2 of 2 done. The final check passed.");
    expect(book.claim(BISCUIT, anyone, { table_id: table(book).id })).toMatchObject({ ok: false, status: 409 });
  });

  it("sends named tasks back to be done again, and gives up after three rounds", () => {
    const book = made(2);
    for (const holder of [BISCUIT, PEPPER]) book.finish(holder, anyone, report(claimIdOf(book.claim(holder, anyone, {}))));
    expect(book.finish(BISCUIT, anyone, report("nope"))).toMatchObject({ ok: false });
    for (let round = 1; round <= 3; round += 1) {
      const check = claimIdOf(book.claim(LEAD, anyone, {}));
      expect(book.finish(LEAD, anyone, report(check, { passed: false, reopen: ["t9"] }))).toMatchObject({ ok: false, error: `There is no task t9 on table ${table(book).id}.` });
      const answer = book.finish(LEAD, anyone, { claim_id: check, result: `round ${round}: t2 is wrong`, evidence: "ran it", passed: false, reopen: ["t2"] });
      expect(answer.ok).toBe(true);
      if (round === 3) break;
      expect(task(book, "t1").state).toBe("done");
      expect(task(book, "t2")).toEqual({ id: "t2", title: "Patch 2", state: "open", lapses: 0 });
      const again = book.claim(PEPPER, anyone, {});
      expect(text(again)).toContain(`The last check sent work back:\n<read_text from="another dog">\nround ${round}: t2 is wrong`);
      book.finish(PEPPER, anyone, report(claimIdOf(again)));
    }
    expect(table(book).outcome).toBe("failed");
    expect(progressLine(table(book))).toBe("Task table, Tidy the yard: not finished, 2 of 2 done. The final check did not pass 3 times.");
  });

  it("is taken only by the conversation that made the table", () => {
    const book = made(1);
    const id = table(book).id;
    const child = { botId: "lead", threadId: "lead-task", name: "Scout" };
    const only = { ok: false, status: 403, error: "The final check is for the conversation that made the table." };
    for (const other of [BISCUIT, child]) expect(book.claim(other, anyone, { task_id: "check" })).toEqual(only);
    const claim = claimIdOf(book.claim(BISCUIT, anyone, {}));
    expect(text(book.finish(BISCUIT, anyone, report(claim)))).toBe(`Recorded t1: 1 of 1 done. Every task is in; the lead runs the final check.`);
    for (const other of [BISCUIT, child]) {
      expect(book.claim(other, anyone, { table_id: id })).toMatchObject({ ok: false, status: 409 });
    }
    expect(table(book).check.state).toBe("open");
    expect(text(book.claim(LEAD, anyone, {}))).toContain("You hold the final check");
  });

  it("closes as not finished when the check fails outright or is never finished", () => {
    const failed = made(1);
    failed.finish(BISCUIT, anyone, report(claimIdOf(failed.claim(BISCUIT, anyone, {}))));
    failed.finish(LEAD, anyone, report(claimIdOf(failed.claim(LEAD, anyone, {})), { passed: false }));
    expect(table(failed)).toMatchObject({ outcome: "failed", reason: "The final check did not pass." });

    rmSync(file());
    const abandoned = made(1, 1);
    abandoned.finish(BISCUIT, anyone, report(claimIdOf(abandoned.claim(BISCUIT, anyone, {}))));
    for (let tries = 0; tries < 2; tries += 1) {
      claimIdOf(abandoned.claim(LEAD, anyone, {}));
      clock += MINUTE;
    }
    abandoned.lapse();
    expect(table(abandoned)).toMatchObject({ outcome: "failed", reason: "The final check was never finished." });
  });
});

describe("what a restart keeps", () => {
  it("keeps tasks, holders, reports and the row, and still honours a live claim", () => {
    const before = made(3);
    before.finish(BISCUIT, anyone, report(claimIdOf(before.claim(BISCUIT, anyone, {}))));
    const held = claimIdOf(before.claim(PEPPER, anyone, {}));
    before.posted(table(before).id, { messageId: "row-1", line: "shown" });

    const after = new PackTableBook(file(), now);
    expect(table(after)).toEqual(table(before));
    expect(table(after).tasks.map((entry) => entry.state)).toEqual(["done", "held", "open"]);
    expect(table(after).row).toEqual({ messageId: "row-1", line: "shown" });
    expect(after.claim(BISCUIT, anyone, { task_id: "t2" })).toMatchObject({ ok: false });
    expect(after.finish(PEPPER, anyone, report(held)).ok).toBe(true);
    expect(new PackTableBook(file(), now).list()[0]!.tasks.map((entry) => entry.state)).toEqual(["done", "done", "open"]);
  });

  it("counts the time a lease ran while nothing was running", () => {
    const before = made(1, 5);
    const held = claimIdOf(before.claim(BISCUIT, anyone, {}));
    clock += 60 * MINUTE;
    const after = new PackTableBook(file(), now);
    expect(after.finish(BISCUIT, anyone, report(held))).toMatchObject({ ok: false, status: 409 });
    expect(table(after).tasks[0]).toMatchObject({ state: "open", lapses: 1 });
  });

  it("keeps a file it cannot read instead of writing over it", () => {
    writeFileSync(file(), "{ this is not the table file");
    const book = new PackTableBook(file(), now);
    expect(book.list()).toEqual([]);
    book.create(LEAD, { goal: "g", tasks: [{ title: "a" }] }, []);
    const kept = readdirSync(dir).filter((name) => name.startsWith("pack-tables.json.unreadable-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe("{ this is not the table file");
  });

  it("writes no file until there is a table to keep, and keeps secrets out of it", () => {
    const book = new PackTableBook(file(), now);
    book.lapse();
    expect(existsSync(file())).toBe(false);
    const key = `sk-ant-api03-${"a1B2c3D4".repeat(8)}`;
    book.create(LEAD, { goal: `use ${key}`, tasks: [{ title: "call it", detail: `Authorization: Bearer ${key}` }] }, ["biscuit"]);
    book.finish(BISCUIT, anyone, { claim_id: claimIdOf(book.claim(BISCUIT, anyone, {})), result: `the key is ${key}`, evidence: `API_KEY=${key}` });
    expect(readFileSync(file(), "utf8")).not.toContain(key);
  });

  it("keeps a renewed lease across a restart", () => {
    const before = made(1, 5);
    const claim = claimIdOf(before.claim(BISCUIT, anyone, {}));
    clock += 4 * MINUTE;
    before.claim(BISCUIT, anyone, { claim_id: claim });
    clock += 4 * MINUTE;
    const after = new PackTableBook(file(), now);
    expect(after.finish(BISCUIT, anyone, report(claim)).ok).toBe(true);
  });

  it("keeps the table that closed last, however long it had been open", () => {
    const book = new PackTableBook(file(), now);
    const quick = (lead: Claimant) => {
      const before = new Set(book.list().map((entry) => entry.id));
      book.create(lead, { goal: "g", tasks: [{ title: "a" }] }, []);
      return book.list().find((entry) => !before.has(entry.id))!.id;
    };
    const finish = (lead: Claimant, table_id: string) => {
      book.finish(lead, anyone, report(claimIdOf(book.claim(lead, anyone, { table_id }))));
      clock += 1;
      book.finish(lead, anyone, report(claimIdOf(book.claim(lead, anyone, { table_id })), { passed: true }));
    };
    const slow = quick(LEAD);
    const others = Array.from({ length: KEPT_CLOSED_TABLES }, (_, index) => {
      const lead = { ...LEAD, threadId: `chat-${index}` };
      const id = quick(lead);
      finish(lead, id);
      return id;
    });
    clock += 1;
    finish(LEAD, slow);
    const kept = new PackTableBook(file(), now).list().map((entry) => entry.id);
    expect(kept).toHaveLength(KEPT_CLOSED_TABLES);
    expect(kept).toContain(slow);
    expect(kept).not.toContain(others[0]);
  });

  it("closes a table nobody has worked on for a day, and frees its place", () => {
    const book = new PackTableBook(file(), now);
    for (let index = 0; index < OPEN_TABLES_PER_CHAT; index += 1) book.create(LEAD, { goal: "g", tasks: [{ title: "a" }, { title: "b" }] }, ["biscuit"]);
    const busyOne = book.list()[0]!.id;
    clock += TABLE_IDLE_MS - 1;
    claimIdOf(book.claim(BISCUIT, anyone, { table_id: busyOne }));
    clock += 1;
    book.lapse();
    expect(book.list().map((entry) => entry.outcome)).toEqual([undefined, "failed", "failed"]);
    expect(progressLine(book.list()[1]!)).toBe("Task table, g: not finished, 0 of 2 done. No one worked on it for a day.");
    expect(book.create(LEAD, { goal: "g", tasks: [{ title: "a" }] }, []).ok).toBe(true);
  });

  it("caps the open tables one chat can have", () => {
    const book = new PackTableBook(file(), now);
    for (let index = 0; index < OPEN_TABLES_PER_CHAT; index += 1) expect(book.create(LEAD, { goal: "g", tasks: [{ title: "a" }] }, []).ok).toBe(true);
    expect(book.create(LEAD, { goal: "g", tasks: [{ title: "a" }] }, [])).toMatchObject({ ok: false, status: 409 });
    expect(book.create({ ...LEAD, threadId: "another-chat" }, { goal: "g", tasks: [{ title: "a" }] }, []).ok).toBe(true);
  });
});

describe("who may use a table", () => {
  const owned = { botId: "lead", threadId: "lead-chat", helpers: ["biscuit"] } as PackTable;
  const standing = { openedFrom: undefined, guest: false, tableGuest: false };

  it("is its conversation, tasks started from it, and the dogs it names", () => {
    expect(mayUseTable(owned, LEAD, standing)).toBe(true);
    expect(mayUseTable(owned, { botId: "lead", threadId: "task-1", name: "Scout" }, { ...standing, openedFrom: "lead-chat" })).toBe(true);
    expect(mayUseTable(owned, BISCUIT, standing)).toBe(true);
    expect(mayUseTable(owned, PEPPER, standing)).toBe(false);
    expect(mayUseTable(owned, { botId: "lead", threadId: "unrelated", name: "Scout" }, standing)).toBe(false);
    expect(mayUseTable(owned, PEPPER, { ...standing, openedFrom: "lead-chat" })).toBe(false);
  });

  it("never crosses between a guest's conversations and the owner's", () => {
    expect(mayUseTable(owned, BISCUIT, { ...standing, guest: true })).toBe(false);
    expect(mayUseTable(owned, BISCUIT, { ...standing, tableGuest: true })).toBe(false);
    expect(mayUseTable(owned, BISCUIT, { ...standing, guest: true, tableGuest: true })).toBe(false);
    expect(mayUseTable(owned, LEAD, { ...standing, guest: true, tableGuest: true })).toBe(true);
    const child = { botId: "lead", threadId: "task-1", name: "Scout" };
    expect(mayUseTable(owned, child, { openedFrom: "lead-chat", guest: true, tableGuest: true })).toBe(true);
    expect(mayUseTable(owned, child, { openedFrom: "lead-chat", guest: true, tableGuest: false })).toBe(false);
  });

  it("gives a stranger the same answer for a table that exists and one that does not", () => {
    const book = made(1);
    const id = table(book).id;
    const mine = (entry: PackTable) => mayUseTable(entry, { botId: "stranger", threadId: "s", name: "S" }, standing);
    const stranger = { botId: "stranger", threadId: "s", name: "S" };
    expect(text(book.claim(stranger, mine, { table_id: id }))).toBe(text(book.claim(stranger, mine, { table_id: "tb-00000000" })).replace("tb-00000000", id));
    expect(text(book.show(mine, id))).toBe(`There is no table ${id} that you can work on.`);
    expect(text(book.show(mine))).toBe("There is no table you can work on.");
    expect(book.claim(stranger, mine, {}).ok).toBe(false);
  });
});

interface Row { id: string; role: string; kind: string; tool: { name: string; ok?: boolean }; from?: { name: string } }

function fakeHome(extra: Array<Partial<BotRecord>> = []) {
  const bots = [
    { id: "lead", name: "Scout", color: "green" },
    ...Array.from({ length: 10 }, (_, index) => ({ id: `helper-${index}`, name: `Helper ${index}`, color: "blue" })),
    ...extra,
  ] as BotRecord[];
  const chats = new Map<string, Row[]>(bots.map((dog) => [`${dog.id}-chat`, []]));
  const children = new Map<string, string>();
  const groups = new Set<string>();
  const branchStarts = new Map<string, number>();
  const openers = new Map<string, string>();
  const listeners = new Set<(change: { type: string; threadId?: string; botId?: string }) => void>();
  const emit = (change: { type: string; threadId?: string; botId?: string }) => { for (const listener of listeners) listener(change); };
  const patches: Array<{ threadId: string; messageId: string; name: string }> = [];
  const store: PackTableStore = {
    bots,
    bot: (botId) => bots.find((dog) => dog.id === botId),
    botByThread: (threadId) => chats.has(threadId) && !groups.has(threadId) ? {} : null,
    groupByThread: (threadId) => groups.has(threadId) ? {} : undefined,
    taskByThread: (botId, threadId) => children.has(threadId) ? { openedBy: { botId: openers.get(threadId) ?? botId, name: "Scout", kind: "work", threadId: children.get(threadId), at: 0 } } : undefined,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    appendMessage: (threadId, message) => {
      const row = { id: `m-${patches.length}-${chats.get(threadId)!.length}`, ...message };
      chats.get(threadId)!.push(row);
      return row;
    },
    activePath: (threadId) => (chats.get(threadId) ?? []).slice(branchStarts.get(threadId) ?? 0),
    patchMessage: (threadId, messageId, patch) => {
      const row = chats.get(threadId)?.find((entry) => entry.id === messageId);
      if (!row) return null;
      row.tool = patch.tool;
      patches.push({ threadId, messageId, name: patch.tool.name });
      return row;
    },
  };
  return { store, chats, children, groups, branchStarts, openers, emit, listeners, patches, bots };
}

function server(home: ReturnType<typeof fakeHome>, options: { enabled?: () => boolean; active?: () => boolean; guestDriven?: (threadId: string) => boolean; sweepMs?: number } = {}) {
  const installed = installPackTable({
    dataDir: dir, store: home.store, enabled: options.enabled ?? anyone, active: options.active ?? anyone,
    guestDriven: options.guestDriven ?? (() => false), now, sweepMs: options.sweepMs,
  });
  const call = async (botId: string, action: string, input: Record<string, unknown> = {}, threadId = `${botId}-chat`) => {
    let sent: { status: number; body: { text?: string; error?: string } } | undefined;
    await installed.route({
      req: new PassThrough() as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://local${PACK_TABLE_PATH}`),
      path: PACK_TABLE_PATH,
      method: "POST",
      json: ((_res: ServerResponse, status: number, body: { text?: string; error?: string }) => { sent = { status, body }; }) as typeof json,
      sender: home.bots.find((dog) => dog.id === botId)!,
      threadId,
      capability: {},
      readBody: async () => ({ action, input }),
    });
    return sent!;
  };
  return { ...installed, call };
}

const names = (count: number) => Array.from({ length: count }, (_, index) => `Helper ${index}`);
const claimed = (answer: { body: { text?: string; error?: string } }) => {
  const match = /claim_id: ([\w-]+)/.exec(answer.body.text ?? "");
  expect(match, answer.body.error).toBeTruthy();
  return match![1]!;
};

describe("ten helpers on one table", () => {
  it("finish every task once each, with one progress row in the lead chat updated in place", async () => {
    const home = fakeHome();
    const { call, stop } = server(home);
    const create = await call("lead", "table_create", {
      goal: "Ten small jobs", tasks: Array.from({ length: 10 }, (_, index) => ({ title: `Job ${index + 1}` })), helpers: names(10),
    });
    expect(create.status, create.body.error).toBe(200);
    const rows = () => home.chats.get("lead-chat")!;
    expect(rows()).toHaveLength(1);
    const rowId = rows()[0]!.id;
    expect(rows()[0]).toMatchObject({ role: "bot", kind: "activity", tool: { name: "notice: Task table, Ten small jobs: 0 of 10 done.", ok: true } });

    const helpers = Array.from({ length: 10 }, (_, index) => `helper-${index}`);
    const claims = await Promise.all(helpers.map((helper) => call(helper, "table_claim")));
    const held = claims.map((answer) => /You hold (t\d+) /.exec(answer.body.text ?? "")![1]);
    expect(new Set(held).size).toBe(10);
    expect((await call("lead", "table_claim")).body.error).toMatch(/^Nothing to claim now/);
    expect(rows()[0]!.tool.name).toBe("notice: Task table, Ten small jobs: 0 of 10 done, 10 being worked on.");

    const done = await Promise.all(helpers.map((helper, index) =>
      call(helper, "table_finish", { claim_id: claimed(claims[index]!), result: `done by ${helper}`, evidence: "seen" })));
    expect(done.map((answer) => answer.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(rows()[0]!.tool.name).toBe("notice: Task table, Ten small jobs: 10 of 10 done. Waiting for the final check.");

    const check = await call("lead", "table_claim");
    expect((await call("lead", "table_finish", { claim_id: claimed(check), result: "all good", evidence: "read each", passed: true })).status).toBe(200);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.id).toBe(rowId);
    expect(rows()[0]!.tool.name).toBe("notice: Task table, Ten small jobs: finished, 10 of 10 done. The final check passed.");
    expect(new Set(home.patches.map((patch) => patch.messageId))).toEqual(new Set([rowId]));
    for (const helper of helpers) expect(home.chats.get(`${helper}-chat`)).toEqual([]);
    stop();
  });

  it("updates the same row after a restart", async () => {
    const home = fakeHome();
    const first = server(home);
    await first.call("lead", "table_create", { goal: "Carry on", tasks: [{ title: "a" }], helpers: ["helper-0"] });
    const claim = claimed(await first.call("helper-0", "table_claim"));
    first.stop();
    const rowId = home.chats.get("lead-chat")![0]!.id;

    const second = server(home);
    expect((await second.call("helper-0", "table_finish", { claim_id: claim, result: "r", evidence: "e" })).status).toBe(200);
    expect(home.chats.get("lead-chat")).toHaveLength(1);
    expect(home.chats.get("lead-chat")![0]).toMatchObject({ id: rowId, tool: { name: "notice: Task table, Carry on: 1 of 1 done. Waiting for the final check." } });
    second.stop();
  });

  it("shows a lease that ran out on the row without anyone calling, and posts the row again if it was removed", async () => {
    const home = fakeHome();
    const { call, sweep, stop } = server(home);
    await call("lead", "table_create", { goal: "Watch", tasks: [{ title: "a" }], helpers: ["helper-0"], lease_minutes: 1 });
    await call("helper-0", "table_claim");
    expect(home.chats.get("lead-chat")![0]!.tool.name).toContain("1 being worked on");
    clock += MINUTE;
    sweep();
    expect(home.chats.get("lead-chat")![0]!.tool.name).toBe("notice: Task table, Watch: 0 of 1 done.");
    home.chats.get("lead-chat")!.length = 0;
    await call("helper-0", "table_claim");
    expect(home.chats.get("lead-chat")).toHaveLength(1);
    stop();
  });

  it("posts the row on the branch the chat moved to, and leaves a finished table's row alone", async () => {
    const home = fakeHome();
    const { call, sweep, stop } = server(home);
    await call("lead", "table_create", { goal: "Branch", tasks: [{ title: "a" }], helpers: ["helper-0"] });
    const rows = home.chats.get("lead-chat")!;
    home.branchStarts.set("lead-chat", rows.length);
    sweep();
    expect(rows).toHaveLength(2);
    expect(rows[1]!.tool.name).toBe("notice: Task table, Branch: 0 of 1 done.");
    await call("helper-0", "table_claim");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.tool.name).toContain("1 being worked on");
    clock += TABLE_IDLE_MS;
    sweep();
    sweep();
    const shown = rows.length;
    home.branchStarts.set("lead-chat", shown);
    sweep();
    expect(rows).toHaveLength(shown);
    stop();
  });

  it("does not ask a guest's conversation to start dogs that would be refused", async () => {
    const home = fakeHome();
    const { call, book, stop } = server(home, { guestDriven: () => true });
    const create = await call("lead", "table_create", { goal: "Guests", tasks: [{ title: "a" }], helpers: ["helper-0"] });
    expect(create.body.text).toContain("so the helpers you named were not added");
    expect(create.body.text).not.toContain("coordinate_bots");
    expect(book.list()[0]!.helpers).toEqual([]);
    stop();
  });

  it("names the lead on the row in a group chat", async () => {
    const home = fakeHome();
    home.chats.set("group-chat", []);
    home.groups.add("group-chat");
    const { call, stop } = server(home);
    await call("lead", "table_create", { goal: "Together", tasks: [{ title: "a" }] }, "group-chat");
    expect(home.chats.get("group-chat")![0]!.from).toMatchObject({ name: "Scout" });
    expect((await call("helper-3", "table_claim", {}, "group-chat")).status).toBe(200);
    stop();
  });
});

describe("the route keeps tables to their own helpers", () => {
  it("lets in named dogs and tasks started from the lead chat, and no one else", async () => {
    const home = fakeHome();
    home.chats.set("lead-task", []);
    home.children.set("lead-task", "lead-chat");
    const { call, stop } = server(home);
    await call("lead", "table_create", { goal: "Private", tasks: [{ title: "a" }, { title: "b" }, { title: "c" }], helpers: ["Helper 1"] });
    for (const [botId, threadId] of [["helper-2", "helper-2-chat"], ["lead", "lead-unrelated"]] as const) {
      expect(await call(botId, "table_claim", {}, threadId)).toEqual({ status: 404, body: { error: "There is no open table you can work on." } });
      expect((await call(botId, "table_show", {}, threadId)).body.text).toBe("There is no table you can work on.");
    }
    expect((await call("helper-1", "table_claim")).status).toBe(200);
    expect((await call("lead", "table_claim", {}, "lead-task")).status).toBe(200);
    stop();
  });

  it("will not name a helper the lead cannot reach, by name or by id", async () => {
    const home = fakeHome([{ id: "shy", name: "Shy", color: "red", peers: [] }]);
    const lead = home.bots.find((dog) => dog.id === "lead")!;
    lead.peers = ["helper-0"];
    const { call, stop } = server(home);
    for (const helper of ["helper-1", "Helper 1", "nobody"]) {
      expect((await call("lead", "table_create", { goal: "g", tasks: [{ title: "a" }], helpers: [helper] })).status).toBe(403);
    }
    expect(home.chats.get("lead-chat")).toEqual([]);
    expect(existsSync(file())).toBe(false);
    stop();
  });

  it("keeps a guest's other conversations out of the owner's table", async () => {
    const home = fakeHome();
    const { call, stop } = server(home, { guestDriven: (threadId) => threadId === "helper-0-chat" });
    await call("lead", "table_create", { goal: "Owner only", tasks: [{ title: "a" }], helpers: ["helper-0"] });
    expect((await call("helper-0", "table_claim")).status).toBe(404);
    stop();
  });

  it("does not treat a task another dog opened from the lead chat as the lead's own", async () => {
    const home = fakeHome();
    home.chats.set("lead-task", []);
    home.children.set("lead-task", "lead-chat");
    home.openers.set("lead-task", "helper-5");
    const { call, stop } = server(home);
    await call("lead", "table_create", { goal: "g", tasks: [{ title: "a" }] });
    expect((await call("lead", "table_claim", {}, "lead-task")).status).toBe(404);
    stop();
  });

  it("writes nothing for a turn that is over", async () => {
    const home = fakeHome();
    const { call, stop } = server(home, { active: () => false });
    expect((await call("lead", "table_create", { goal: "g", tasks: [{ title: "a" }] })).status).toBe(401);
    expect(existsSync(file())).toBe(false);
    expect(home.chats.get("lead-chat")).toEqual([]);
    stop();
  });

  it("forgets the tables of a deleted chat or dog, and nothing else", async () => {
    const home = fakeHome();
    home.chats.set("group-chat", []);
    home.groups.add("group-chat");
    const { call, book, stop } = server(home);
    await call("lead", "table_create", { goal: "direct", tasks: [{ title: "a" }], helpers: ["helper-0"] });
    await call("lead", "table_create", { goal: "group", tasks: [{ title: "a" }] }, "group-chat");
    await call("helper-1", "table_create", { goal: "kept", tasks: [{ title: "a" }] });
    home.emit({ type: "thread.deleted", threadId: "lead-chat" });
    expect(book.list().map((entry) => entry.goal)).toEqual(["group", "kept"]);
    expect((await call("helper-0", "table_show")).body.text).toBe("There is no table you can work on.");
    home.emit({ type: "bot.deleted", botId: "lead" });
    expect(new PackTableBook(file(), now).list().map((entry) => entry.goal)).toEqual(["kept"]);
    stop();
    expect(home.listeners.size).toBe(0);
  });

  it("notices a lapsed lease on its own timer", async () => {
    const home = fakeHome();
    const { call, stop } = server(home, { sweepMs: 10 });
    await call("lead", "table_create", { goal: "Timer", tasks: [{ title: "a" }], helpers: ["helper-0"], lease_minutes: 1 });
    await call("helper-0", "table_claim");
    clock += MINUTE;
    await expect.poll(() => home.chats.get("lead-chat")![0]!.tool.name).toBe("notice: Task table, Timer: 0 of 1 done.");
    stop();
  });

  it("answers nothing and keeps nothing while switched off", async () => {
    const home = fakeHome();
    let on = false;
    const { call, sweep, stop } = server(home, { enabled: () => on });
    const refused = await call("lead", "table_create", { goal: "g", tasks: [{ title: "a" }] });
    expect(refused).toEqual({ status: 403, body: { error: "The task table is turned off in this workspace." } });
    expect(existsSync(file())).toBe(false);
    on = true;
    await call("lead", "table_create", { goal: "g", tasks: [{ title: "a" }], helpers: ["helper-0"], lease_minutes: 1 });
    await call("helper-0", "table_claim");
    on = false;
    clock += MINUTE;
    sweep();
    expect(home.chats.get("lead-chat")![0]!.tool.name).toContain("1 being worked on");
    stop();
  });

  it("says what is wrong with a request", async () => {
    const home = fakeHome();
    const { call, stop } = server(home);
    expect((await call("lead", "table_create", { goal: "g", tasks: [] })).body.error).toMatch(/^Check the request: tasks:/);
    expect((await call("lead", "table_finish", { claim_id: "x", result: "r" })).body.error).toMatch(/evidence/);
    expect((await call("lead", "table_nothing")).status).toBe(400);
    stop();
  });
});

describe("the switches", () => {
  it("are on only when set to true", () => {
    for (const enabled of [codeMapEnabled, taskTableEnabled]) {
      expect(enabled({})).toBe(false);
      expect(enabled({ features: {} })).toBe(false);
    }
    expect(taskTableEnabled({ features: { taskTable: true } })).toBe(true);
    expect(codeMapEnabled({ features: { codeMap: true } })).toBe(true);
    expect(taskTableEnabled({ features: { taskTable: false, codeMap: true } })).toBe(false);
  });

  it("lists the table tools only when on, and leaves every other tool as it was", () => {
    const off = availableTools(catalogProfileFromEnv({ LATERDOG_BOT_ID: "b" }));
    const on = availableTools(catalogProfileFromEnv({ LATERDOG_BOT_ID: "b", LATERDOG_TASK_TABLE: "1" }));
    expect(off.filter((tool) => PACK_TABLE_TOOL_NAMES.has(tool.name))).toEqual([]);
    expect(on.filter((tool) => PACK_TABLE_TOOL_NAMES.has(tool.name)).map((tool) => tool.name)).toEqual(["table_create", "table_claim", "table_finish", "table_show"]);
    expect(JSON.stringify(on.filter((tool) => !PACK_TABLE_TOOL_NAMES.has(tool.name)))).toBe(JSON.stringify(off));
  });

  it("sends a table tool call to the table route with its own words", async () => {
    const sent: Array<{ path: string; body: unknown }> = [];
    const context = toolCallContextFromEnv({ LATERDOG_BOT_ID: "b", LATERDOG_THREAD_ID: "t" });
    context.client = { ...context.client, apiResponse: async (path, init) => {
      sent.push({ path, body: JSON.parse(String(init?.body)) });
      return sent.length === 1 ? { ok: true, status: 200, body: { text: "claimed" } } : { ok: false, status: 409, body: { error: "held" } };
    } };
    expect(await callTool("table_claim", { task_id: "t1" }, context)).toEqual({ text: "claimed" });
    expect(await callTool("table_claim", {}, context)).toEqual({ text: "held", isError: true });
    expect(sent).toEqual([
      { path: "/api/internal/pack-table", body: { action: "table_claim", input: { task_id: "t1" } } },
      { path: "/api/internal/pack-table", body: { action: "table_claim", input: {} } },
    ]);
  });
});
