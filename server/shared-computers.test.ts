import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EGRESS_ACTION, MAX_SHARED_COMMAND, NEVER_CONFIRMED, macTooOld, provenRequestPerson, SHARED_ACTIONS, SHARED_JOBS_PER_COMPUTER, SharedComputers, sharedActionsHeader, sharedComputerOperation, sharedComputerOperationProblem, sharedComputerScopeRefusal, type SharedComputerOperation } from "./shared-computers.ts";
import { onceOnMac, UNANSWERED_MAC_COMMAND_TEXT } from "./laterdog/mac-unanswered.ts";
import { openUnansweredCommands } from "./laterdog/unanswered-commands.ts";
import { prepareMacVault, type VaultItems } from "./laterdog/vault-commands.ts";
import { SharedComputerControl } from "./shared-computer-control.ts";
import { TurnResources } from "./turn-resources.ts";

const secret = "a".repeat(64);
const other = "b".repeat(64);
const registration = (scopes: Partial<{ folders: { id: string; name: string; write: boolean }[]; terminal: boolean; computer: boolean }> = {}) =>
  ({ id: randomUUID(), name: "Desktop", environmentId: randomUUID(), folders: [], terminal: false, computer: false, ...scopes });
const alice = { session: "owner", person: "p_alice" };
const bob = { session: "intruder", person: "p_bob" };
afterEach(() => vi.useRealTimers());
const nothingQueued = async (broker: SharedComputers, id: string) => {
  vi.useFakeTimers();
  const poll = broker.poll(id, alice.session, secret);
  await vi.advanceTimersByTimeAsync(20_000);
  return poll;
};
describe("shared computer authority and lifecycle", () => {
  it("keeps what only a person is shown away from the Mac, whose app refuses fields it does not know", async () => {
    const broker = new SharedComputers(() => true);
    const desktop = registration({ terminal: true }); broker.register(desktop, alice, secret);
    const asked = broker.request({ computer_id: desktop.id, action: "run_command", command: "true", shown: { command: "gh auth status", notes: ["# a note"] } }, alice.person, () => true);
    const job = await broker.poll(desktop.id, "owner", secret);
    expect(job?.operation).toEqual({ computer_id: desktop.id, action: "run_command", command: "true" });
    broker.complete(desktop.id, "owner", secret, job!.id, { ok: true });
    await expect(asked).resolves.toEqual({ ok: true });
    expect(sharedComputerOperation.safeParse({ action: "run_command", command: "true", shown: { command: "ls" } }).success).toBe(false);
    broker.close();
  });

  it("sends a Mac only the actions its later.dog app says it can do", async () => {
    const broker = new SharedComputers(() => true);
    const folder = { id: randomUUID(), name: "Home", write: true };
    const old = registration({ folders: [folder], terminal: true }); broker.register(old, alice, secret);
    const edit = { computer_id: old.id, folder_id: folder.id, action: "edit_file" as const, path: "a.ts", old_text: "a", new_text: "b" };
    await expect(broker.request(edit, alice.person, () => true)).rejects.toThrow(macTooOld("edit_file"));
    const listed = broker.request({ computer_id: old.id, folder_id: folder.id, action: "list_files" }, alice.person, () => true);
    const job = await broker.poll(old.id, "owner", secret);
    broker.complete(old.id, "owner", secret, job!.id, { ok: true });
    await expect(listed).resolves.toEqual({ ok: true });
    broker.register(old, alice, secret, sharedActionsHeader(SHARED_ACTIONS.join(",")));
    const edited = broker.request(edit, alice.person, () => true);
    const sent = await broker.poll(old.id, "owner", secret);
    expect(sent?.operation).toMatchObject({ action: "edit_file", old_text: "a", new_text: "b" });
    broker.complete(old.id, "owner", secret, sent!.id, { ok: true });
    await expect(edited).resolves.toEqual({ ok: true });
    expect([...sharedActionsHeader("run_command, command_output,format_disk,,")!]).toEqual(["run_command", "command_output"]);
    expect(sharedActionsHeader(undefined)).toBeUndefined();
    broker.close();
  });
  it("offers an unconfirmed read again at once", async () => {
    const broker = new SharedComputers(() => true);
    const folder = { id: randomUUID(), name: "Home", write: true };
    const mac = registration({ folders: [folder], terminal: true }); broker.register(mac, alice, secret);
    const listed = broker.request({ computer_id: mac.id, folder_id: folder.id, action: "list_files" }, alice.person, () => true);
    const first = await broker.poll(mac.id, "owner", secret);
    const again = await broker.poll(mac.id, "owner", secret);
    expect(again!.id).toBe(first!.id);
    broker.complete(mac.id, "owner", secret, again!.id, { ok: true });
    await expect(listed).resolves.toEqual({ ok: true });
    broker.close();
  });
  it("offers an unconfirmed change again to an app that confirms first, and says when it never ran", async () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const folder = { id: randomUUID(), name: "Home", write: true };
    const mac = registration({ folders: [folder], terminal: true }); broker.register(mac, alice, secret, undefined, true);
    const run = () => broker.request({ computer_id: mac.id, folder_id: folder.id, action: "run_command", command: "date >> log" }, alice.person, () => true);
    const never = expect(run()).rejects.toThrow(NEVER_CONFIRMED);
    const first = await broker.poll(mac.id, "owner", secret);
    const again = await broker.poll(mac.id, "owner", secret);
    expect(again!.id).toBe(first!.id);
    await vi.advanceTimersByTimeAsync(45_000);
    await never;
    broker.register(mac, alice, secret, undefined, true);
    const started = expect(run()).rejects.toThrow("Its outcome is unknown");
    const taken = await broker.poll(mac.id, "owner", secret);
    expect(broker.liveJob(mac.id, "owner", secret, taken!.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(45_000);
    await started;
    broker.close();
  });
  it("waits before offering a change again to an app that does not confirm, and never once it said it is running it", async () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const folder = { id: randomUUID(), name: "Home", write: true };
    const mac = registration({ folders: [folder], terminal: true }); broker.register(mac, alice, secret);
    const change = { computer_id: mac.id, folder_id: folder.id, action: "run_command" as const, command: "date >> log" };
    const lost = broker.request(change, alice.person, () => true);
    const first = await broker.poll(mac.id, "owner", secret);
    const again = broker.poll(mac.id, "owner", secret);
    let offered: unknown;
    void again.then((job) => { offered = job; });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(offered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await again).toMatchObject({ id: first!.id });
    broker.complete(mac.id, "owner", secret, first!.id, { ok: true });
    await expect(lost).resolves.toEqual({ ok: true });

    const running = broker.request(change, alice.person, () => true);
    const job = await broker.poll(mac.id, "owner", secret);
    expect(broker.liveJob(mac.id, "owner", secret, job!.id)).toBe(true);
    const next = broker.poll(mac.id, "owner", secret);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await next).toBeNull();
    broker.complete(mac.id, "owner", secret, job!.id, { ok: true });
    await expect(running).resolves.toEqual({ ok: true });
    broker.close();
  });
  it("names the one online computer as part of an exact call, and nothing when it cannot", () => {
    const broker = new SharedComputers(() => true);
    const first = registration({ terminal: true }); broker.register(first, alice, secret);
    expect(broker.pinned(alice.person, { action: "run_command" })).toEqual({ action: "run_command", computer_id: first.id });
    expect(broker.pinned(alice.person, { action: "run_command", computer_id: "named" })).toEqual({ action: "run_command", computer_id: "named" });
    expect(broker.pinned(bob.person, { action: "run_command" })).toHaveProperty("unresolved");
    broker.register(registration({ terminal: true }), { session: "second", person: alice.person }, other);
    expect(broker.pinned(alice.person, { action: "run_command" }).unresolved).not.toBe(broker.pinned(alice.person, { action: "run_command" }).unresolved);
    broker.close();
  });
  it("tells the Mac which dog asked for each action, and nothing when no dog is named", async () => {
    const broker = new SharedComputers(() => true);
    const computer = registration({ computer: true }); broker.register(computer, alice, secret);
    const named = broker.request({ computer_id: computer.id, action: "computer_tools" }, alice.person, () => true, "Rex");
    const first = await broker.poll(computer.id, "owner", secret);
    expect(first).toMatchObject({ by: "Rex", operation: { action: "computer_tools" } });
    broker.complete(computer.id, "owner", secret, first!.id, { ok: true });
    await expect(named).resolves.toEqual({ ok: true });
    const unnamed = broker.request({ computer_id: computer.id, action: "computer_tools" }, alice.person, () => true);
    const second = await broker.poll(computer.id, "owner", secret);
    expect(second).not.toHaveProperty("by");
    broker.complete(computer.id, "owner", secret, second!.id, { ok: true });
    await unnamed;
    broker.close();
  });
  it("needs the terminal for command follow-ups, a writable folder for edits and deletes, and a folder for searches", () => {
    const readOnly = { id: randomUUID(), name: "Docs", write: false };
    const lent = registration({ folders: [readOnly], terminal: false });
    for (const action of ["run_command", "command_output", "command_input", "command_stop"] as const) {
      expect(sharedComputerScopeRefusal(lent, { action })).toMatch(/Terminal access/);
    }
    for (const action of ["edit_file", "delete_file", "write_file"] as const) {
      expect(sharedComputerScopeRefusal(lent, { action, folder_id: readOnly.id })).toMatch(/read-only/);
    }
    expect(sharedComputerScopeRefusal(lent, { action: "search_files", folder_id: readOnly.id })).toBeNull();
    expect(sharedComputerScopeRefusal(lent, { action: "search_files" })).toMatch(/folder_id/);
    expect(sharedComputerOperation.safeParse({ action: "run_command", command: "pnpm test", cwd: "~/code/app", wait_seconds: 30 }).success).toBe(true);
    expect(sharedComputerOperation.safeParse({ action: "run_command", command: "pnpm test", wait_seconds: 31 }).success).toBe(false);
    expect(sharedComputerOperation.safeParse({ action: "command_input", command_id: randomUUID(), input: "y\n", close_input: true }).success).toBe(true);
    expect(sharedComputerOperation.safeParse({ action: "search_files", pattern: "TODO", glob: "*.ts", max_results: 501 }).success).toBe(false);
  });
  it("requires both the owning paired session and the connector secret", async () => {
    const broker = new SharedComputers(id => id === "owner");
    const computer = registration(); broker.register(computer, alice, secret);
    for (const [session, key] of [["intruder", secret], ["owner", "wrong"], ["owner", "é".repeat(64)]]) {
      await expect(broker.poll(computer.id, session, key)).rejects.toMatchObject({ status: 403 });
    }
    expect(JSON.stringify(broker.list(alice.person))).not.toContain(secret);
    broker.close();
  });
  it("delivers a job once, runs several side by side up to a limit, and never replays after disconnect", async () => {
    const broker = new SharedComputers(() => true);
    const computer = registration(); broker.register(computer, alice, secret);
    const operation = { computer_id: computer.id, action: "computer_tools" as const };
    const lent = registration({ computer: true }); lent.id = computer.id; broker.register(lent, alice, secret);
    const result = broker.request(operation, alice.person, () => true);
    const alongside = Array.from({ length: SHARED_JOBS_PER_COMPUTER - 1 }, () => broker.request(operation, alice.person, () => true));
    for (const other of alongside) other.catch(() => {});
    await expect(broker.request(operation, alice.person, () => true)).rejects.toThrow(/busy/);
    const job = await broker.poll(computer.id, "owner", secret);
    expect(job?.operation).toEqual(operation);
    expect(broker.liveJob(computer.id, "owner", secret, job!.id)).toBe(true);
    broker.complete(computer.id, "owner", secret, job!.id, { ok: true });
    await expect(result).resolves.toEqual({ ok: true });
    expect(() => broker.complete(computer.id, "owner", secret, job!.id, {})).toThrow(/expired/);
    const pending = broker.request(operation, alice.person, () => true);
    const rejection = expect(pending).rejects.toThrow(/in-flight/);
    await broker.poll(computer.id, "owner", secret);
    broker.disconnect(computer.id, "owner", secret); await rejection;
    expect(broker.list(alice.person)).toEqual([]);
    await expect(broker.request(operation, alice.person, () => true)).rejects.toThrow(/offline/);
    broker.close();
  });
  it("turn cancellation rejects queued and already delivered actions", async () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const computer = registration({ computer: true }); broker.register(computer, alice, secret);
    let active = true;
    const pending = broker.request({ computer_id: computer.id, action: "computer_tools" }, alice.person, () => active);
    const rejection = expect(pending).rejects.toThrow(/turn ended/);
    const job = await broker.poll(computer.id, "owner", secret);
    active = false;
    expect(broker.liveJob(computer.id, "owner", secret, job!.id)).toBe(false);
    broker.complete(computer.id, "owner", secret, job!.id, {}); await rejection;
    active = true;
    const queued = broker.request({ computer_id: computer.id, action: "computer_tools" }, alice.person, () => active);
    const stopped = expect(queued).rejects.toThrow(/turn ended/);
    active = false;
    const poll = broker.poll(computer.id, "owner", secret);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(poll).resolves.toBeNull(); await stopped;
    broker.close();
  });
  it("expires offline registrations and rejects revoked sessions", async () => {
    vi.useFakeTimers(); let valid = true;
    const broker = new SharedComputers(() => valid);
    const computer = registration(); broker.register(computer, alice, secret);
    valid = false; expect(broker.list(alice.person)).toEqual([]);
    await expect(broker.poll(computer.id, "owner", secret)).rejects.toThrow(/not authorized/);
    valid = true; await vi.advanceTimersByTimeAsync(40_001);
    expect(broker.list(alice.person)).toEqual([]); broker.close();
  });
});

describe("owner partition (audit H1, H2)", () => {
  it("another person's bot turn cannot list or use a lent computer", async () => {
    const broker = new SharedComputers(() => true);
    const computer = registration({ terminal: true, computer: true, folders: [{ id: randomUUID(), name: "Docs", write: true }] });
    broker.register(computer, alice, secret);
    expect(broker.list(alice.person)).toHaveLength(1);
    expect(broker.list(bob.person)).toEqual([]);
    expect(broker.list(null)).toEqual([]);
    await expect(broker.request({ computer_id: computer.id, action: "run_command", command: "id" }, bob.person, () => true)).rejects.toThrow(/offline/);
    await expect(broker.request({ computer_id: computer.id, action: "run_command", command: "id" }, null, () => true)).rejects.toMatchObject({ status: 403 });
    await expect(nothingQueued(broker, computer.id)).resolves.toBeNull();
    broker.close();
  });
  it("a second session cannot squat a lent computer's id, even after its owner goes offline", async () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const computer = registration({ folders: [{ id: randomUUID(), name: "Docs", write: true }] });
    broker.register(computer, alice, secret);
    await vi.advanceTimersByTimeAsync(40_001);
    broker.register(computer, bob, other);
    await expect(broker.request({ computer_id: computer.id, action: "write_file", folder_id: computer.folders[0]!.id, path: "a.txt", content: "secret" }, alice.person, () => true)).rejects.toThrow(/offline/);
    expect(broker.list(alice.person)).toEqual([]);
    broker.register(computer, alice, secret);
    expect(broker.list(alice.person)).toHaveLength(1);
    await expect(broker.poll(computer.id, bob.session, secret)).rejects.toMatchObject({ status: 403 });
    broker.close();
  });
  it("a new grant from the same desktop replaces its earlier one; other desktops are untouched", async () => {
    const broker = new SharedComputers(() => true);
    const first = registration({ computer: true }); broker.register(first, alice, secret);
    const bobs = registration({ computer: true }); broker.register(bobs, bob, other);
    const pending = broker.request({ computer_id: first.id, action: "computer_tools" }, alice.person, () => true);
    const replaced = expect(pending).rejects.toThrow(/access changed/);
    const second = registration({ computer: true }); broker.register(second, alice, other);
    await replaced;
    expect(broker.list(alice.person).map(entry => entry.id)).toEqual([second.id]);
    expect(broker.list(bob.person).map(entry => entry.id)).toEqual([bobs.id]);
    await expect(broker.poll(first.id, alice.session, secret)).rejects.toMatchObject({ status: 403 });
    broker.close();
  });
  it("one session cannot fill the registry for everyone else", () => {
    const broker = new SharedComputers(() => true);
    for (let index = 0; index < 50; index++) broker.register(registration(), alice, secret);
    expect(() => broker.register(registration(), bob, other)).not.toThrow();
    expect(broker.list(bob.person)).toHaveLength(1);
    broker.close();
  });
});

describe("a bot turn's principal fails closed (audit H1)", () => {
  const people: Record<string, string | undefined> = { "from-alice": "p_alice", "from-routine": undefined };
  const personOf = (id: string) => people[id];
  it("names the person whose own message started this exact turn", () => {
    expect(provenRequestPerson({ messageId: "from-alice", generations: new Set(["g1", "g2"]) }, "g2", personOf)).toBe("p_alice");
  });
  it("names nobody for another generation, a stopped or unproven request, or a line no person sent", () => {
    expect(provenRequestPerson({ messageId: "from-alice", generations: new Set(["g1"]) }, "g-later", personOf)).toBeNull();
    expect(provenRequestPerson({ messageId: "from-alice", generations: new Set(["g1"]), stopped: true }, "g1", personOf)).toBeNull();
    expect(provenRequestPerson({ generations: new Set(["g1"]) }, "g1", personOf)).toBeNull();
    expect(provenRequestPerson({ messageId: "from-routine", generations: new Set(["g1"]) }, "g1", personOf)).toBeNull();
    expect(provenRequestPerson(undefined, "g1", personOf)).toBeNull();
  });
});

describe("status for the next step's placement", () => {
  it("reports one person's lent computers, online or asleep, with scopes and no secrets", async () => {
    vi.useFakeTimers();
    let live = true;
    const broker = new SharedComputers(session => session !== alice.session || live);
    const docs = { id: randomUUID(), name: "Docs", write: true };
    const mac = registration({ computer: true, folders: [docs] }); broker.register(mac, alice, secret);
    broker.register(registration({ terminal: true }), bob, other);
    expect(broker.status(alice.person)).toEqual([{ id: mac.id, name: "Desktop", online: true, busy: false, lastSeenAt: expect.any(Number), scopes: { folders: [docs], terminal: false, screen: true } }]);
    expect(broker.status(null)).toEqual([]);
    expect(JSON.stringify(broker.status(alice.person))).not.toContain(secret);
    await vi.advanceTimersByTimeAsync(40_001);
    expect(broker.status(alice.person)).toMatchObject([{ id: mac.id, online: false }]);
    expect(broker.list(alice.person)).toEqual([]);
    live = false;
    expect(broker.status(alice.person)).toEqual([]);
    broker.close();
  });
});

describe("server-side scope check (audit M1)", () => {
  const readOnly = { id: randomUUID(), name: "Docs", write: false };
  const writable = { id: randomUUID(), name: "Drafts", write: true };
  const lent = registration({ folders: [readOnly, writable] });
  it("refuses shell, screen and writes a read-only grant never lent", () => {
    expect(sharedComputerScopeRefusal(lent, { action: "run_command" })).toMatch(/Terminal/);
    expect(sharedComputerScopeRefusal(lent, { action: "computer_call" })).toMatch(/screen/);
    expect(sharedComputerScopeRefusal(lent, { action: "computer_tools" })).toMatch(/screen/);
    expect(sharedComputerScopeRefusal(lent, { action: "write_file", folder_id: readOnly.id })).toMatch(/read-only/);
    expect(sharedComputerScopeRefusal(lent, { action: "read_file", folder_id: randomUUID() })).toMatch(/not been shared/);
    expect(sharedComputerScopeRefusal(lent, { action: "read_file", folder_id: readOnly.id })).toBeNull();
    expect(sharedComputerScopeRefusal(lent, { action: "write_file", folder_id: writable.id })).toBeNull();
  });
  it("never queues an out-of-scope operation for the desktop", async () => {
    const broker = new SharedComputers(() => true);
    broker.register(lent, alice, secret);
    await expect(broker.request({ computer_id: lent.id, action: "run_command", command: "id" }, alice.person, () => true)).rejects.toMatchObject({ status: 403 });
    await expect(broker.request({ computer_id: lent.id, action: "write_file", folder_id: readOnly.id, path: "x", content: "y" }, alice.person, () => true)).rejects.toThrow(/read-only/);
    await expect(nothingQueued(broker, lent.id)).resolves.toBeNull();
    broker.close();
  });
});

it("shared screen calls respect local turns, human takeover, lease expiry and release", async () => {
  vi.useFakeTimers();
  const resources = new TurnResources(); let held = false;
  const control = new SharedComputerControl(resources, () => held);
  const local = { threadId: "local", generation: "first" };
  resources.claim("computer:host", local);
  expect(() => control.acquire("remote")).toThrow(/in use locally/);
  resources.release(local); control.acquire("remote");
  expect(resources.claim("computer:host", local)).toBe(false);
  held = true; expect(() => control.acquire("remote")).toThrow(/held by a person/);
  held = false; control.acquire("remote");
  await vi.advanceTimersByTimeAsync(40_001);
  expect(resources.claim("computer:host", local)).toBe(true);
  resources.release(local); control.acquire("remote"); control.close();
  expect(resources.claim("computer:host", local)).toBe(true);
});

describe("telling a dog why an operation was refused", () => {
  const problem = (body: unknown) => {
    const parsed = sharedComputerOperation.safeParse(body);
    if (parsed.success) throw new Error("expected a refusal");
    return sharedComputerOperationProblem(body, parsed.error);
  };

  it("names the command limit and how to write a long file in parts", () => {
    const line = problem({ action: "run_command", command: "x".repeat(MAX_SHARED_COMMAND + 1) });
    expect(line).toContain(`at most ${MAX_SHARED_COMMAND} characters`);
    expect(line).toContain(`${MAX_SHARED_COMMAND + 1}`);
    expect(line).toContain("cat >> file");
  });

  it("names the fields that are wrong otherwise", () => {
    expect(problem({ action: "fly" })).toBe("Invalid shared computer operation: check action.");
    expect(problem({ action: "read_file", length: 0, extra: 1 })).toBe("Invalid shared computer operation: check length, body.");
  });

  it("accepts a command right at the limit", () => {
    expect(sharedComputerOperation.safeParse({ action: "run_command", command: "x".repeat(MAX_SHARED_COMMAND) }).success).toBe(true);
  });
});

describe("the Mac that may carry a Cloud home's web traffic", () => {
  const home = (scopes: Parameters<typeof registration>[0] = {}) => ({ ...registration({ folders: [{ id: randomUUID(), name: "Home", write: true }], terminal: true, computer: true, ...scopes }), home: true });
  const lender = { session: "mac-session", person: "cloud-home" };

  it("is the home grant of the home's own lender, proven by its session and secret", () => {
    const broker = new SharedComputers(() => true);
    const grant = home();
    broker.register(grant, lender, secret, sharedActionsHeader(`${SHARED_ACTIONS.join(",")},${EGRESS_ACTION}`));
    const found = broker.lender(grant.id, lender.session, secret, "cloud-home");
    expect(found).toMatchObject({ id: grant.id, name: "Desktop" });
    expect(found?.actions.has(EGRESS_ACTION)).toBe(true);
    expect(broker.lender(grant.id, lender.session, other, "cloud-home")).toBeNull();
    expect(broker.lender(grant.id, "another-session", secret, "cloud-home")).toBeNull();
    expect(broker.lender(grant.id, lender.session, secret, "p_alice")).toBeNull();
    expect(broker.lender(randomUUID(), lender.session, secret, "cloud-home")).toBeNull();
    broker.close();
  });

  it("is never a folder grant, an ended session or a disconnected Mac", () => {
    let live = true;
    const broker = new SharedComputers(() => live);
    const folders = registration({ folders: [{ id: randomUUID(), name: "Work", write: false }] });
    broker.register(folders, lender, secret);
    expect(broker.lender(folders.id, lender.session, secret, "cloud-home")).toBeNull();
    const grant = home();
    broker.register(grant, lender, secret);
    expect(broker.lender(grant.id, lender.session, secret, "cloud-home")).not.toBeNull();
    live = false;
    expect(broker.lender(grant.id, lender.session, secret, "cloud-home")).toBeNull();
    live = true;
    broker.disconnect(grant.id, lender.session, secret);
    expect(broker.lender(grant.id, lender.session, secret, "cloud-home")).toBeNull();
    broker.close();
  });

  it("stops being the lender once the Mac stops asking for work, as a Mac that sleeps does, and is again once it asks", () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const grant = home();
    broker.register(grant, lender, secret);
    vi.advanceTimersByTime(39_000);
    expect(broker.lender(grant.id, lender.session, secret, "cloud-home")).not.toBeNull();
    vi.advanceTimersByTime(2_000);
    expect(broker.lender(grant.id, lender.session, secret, "cloud-home")).toBeNull();
    void broker.poll(grant.id, lender.session, secret).catch(() => {});
    expect(broker.lender(grant.id, lender.session, secret, "cloud-home")).toMatchObject({ id: grant.id });
    broker.close();
  });

  it("knows which online Macs can carry it, and an older Mac without the action cannot", () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const newer = home();
    const older = { ...home(), name: "Old Mac" };
    broker.register(newer, lender, secret, sharedActionsHeader(`run_command,${EGRESS_ACTION}`));
    broker.register(older, { session: "old-session", person: "cloud-home" }, secret, sharedActionsHeader("run_command"));
    expect(broker.advertises("cloud-home", newer.id, EGRESS_ACTION)).toBe(true);
    expect(broker.advertises("cloud-home", older.id, EGRESS_ACTION)).toBe(false);
    expect(broker.advertises("p_alice", newer.id, EGRESS_ACTION)).toBe(false);
    expect(broker.advertises(null, newer.id, EGRESS_ACTION)).toBe(false);
    vi.advanceTimersByTime(41_000);
    expect(broker.advertises("cloud-home", newer.id, EGRESS_ACTION)).toBe(false);
    broker.close();
  });

  it("tells its listeners when a Mac connects, falls silent, asks again, updates or leaves, and not on an ordinary poll", async () => {
    vi.useFakeTimers();
    const broker = new SharedComputers(() => true);
    const told = vi.fn();
    broker.onPresence(told);
    const grant = home();
    broker.register(grant, lender, secret, sharedActionsHeader("run_command"));
    expect(told).toHaveBeenCalledTimes(1);
    const first = broker.poll(grant.id, lender.session, secret);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await first).toBeNull();
    expect(told, "a poll from a Mac already online changes nothing").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(told).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(told, "silent for the whole online window").toHaveBeenCalledTimes(2);
    expect(broker.list("cloud-home")).toEqual([]);
    const back = broker.poll(grant.id, lender.session, secret).catch(() => null);
    expect(told, "asking again after falling silent").toHaveBeenCalledTimes(3);
    broker.register(grant, lender, secret, sharedActionsHeader(`run_command,${EGRESS_ACTION}`));
    expect(told, "a newer desktop app").toHaveBeenCalledTimes(4);
    broker.disconnect(grant.id, lender.session, secret);
    await back;
    expect(told).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(told, "a Mac that left is not timed out again").toHaveBeenCalledTimes(5);
    broker.close();
  });

  it("answers the lender's waiting polls at once when the home has news for its Macs, and leaves other people's waiting", async () => {
    const broker = new SharedComputers(() => true);
    const grant = home();
    const someone = registration();
    broker.register(grant, lender, secret);
    broker.register(someone, alice, secret);
    let answered = false;
    let otherAnswered = false;
    const waiting = broker.poll(grant.id, lender.session, secret).then((job) => { answered = true; return job; });
    void broker.poll(someone.id, alice.session, secret).then(() => { otherAnswered = true; }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);
    broker.nudge("cloud-home");
    expect(await waiting).toBeNull();
    expect(otherAnswered).toBe(false);
    broker.nudge("cloud-home");
    expect(await broker.poll(grant.id, lender.session, secret)).toBeNull();
    let next = false;
    void broker.poll(grant.id, lender.session, secret).then(() => { next = true; }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(next, "news is told once, so the Mac's next poll waits again").toBe(false);
    broker.nudge(null);
    broker.close();
  });
});

describe("an identical command after a lost answer", () => {
  const command: SharedComputerOperation = { action: "run_command", command: "date >> log" };
  const held = { content: [{ type: "text", text: UNANSWERED_MAC_COMMAND_TEXT }], isError: true };
  const done = { content: [{ type: "text", text: JSON.stringify({ command_id: "c1", running: false, exitCode: 0, output: "" }) }] };
  let folder: string;
  const journals: ReturnType<typeof openUnansweredCommands>[] = [];
  beforeAll(() => { folder = mkdtempSync(join(tmpdir(), "laterdog-mac-unanswered-")); });
  afterAll(async () => {
    await Promise.all(journals.map((journal) => journal.settled()));
    rmSync(folder, { recursive: true, force: true });
  });

  const lent = () => {
    const broker = new SharedComputers(() => true);
    const mac = registration({ terminal: true });
    const connect = (grant: typeof mac = mac) => broker.register(grant, alice, secret, undefined, true);
    connect();
    const journal = openUnansweredCommands(join(folder, `${randomUUID()}.json`));
    journals.push(journal);
    const commands = journal.for("dog");
    const turn = { active: true, wanted: true };
    const run = (operation: SharedComputerOperation = command) =>
      onceOnMac(commands, mac.id, operation, () => turn.wanted, (handOver) => handOver(() => broker.request(operation, alice.person, () => turn.active)));
    const queued = () => vi.waitFor(() => expect(broker.status(alice.person)[0]?.busy).toBe(true));
    const delivered = async () => (await broker.poll(mac.id, "owner", secret))!;
    const taken = async () => {
      const job = await delivered();
      expect(broker.liveJob(mac.id, "owner", secret, job.id)).toBe(true);
      return job;
    };
    const answers = async (result: unknown) => broker.complete(mac.id, "owner", secret, (await taken()).id, result);
    const goesThrough = async (operation: SharedComputerOperation = command) => {
      const next = run(operation);
      await answers(done);
      await expect(next).resolves.toEqual(done);
    };
    const lostOnTheLine = async (operation: SharedComputerOperation = command) => {
      const lost = expect(run(operation)).rejects.toThrow("may have completed");
      await taken();
      broker.disconnect(mac.id, "owner", secret);
      await lost;
      connect();
    };
    return { broker, mac, connect, commands, turn, run, queued, delivered, taken, answers, goesThrough, lostOnTheLine };
  };

  it("keeps the hold for a resend whose turn has already stopped", async () => {
    const { broker, run, turn, goesThrough, lostOnTheLine } = lent();
    await lostOnTheLine();
    turn.wanted = false;
    await expect(run()).rejects.toThrow("The requesting turn ended");
    turn.wanted = true;
    await expect(run()).resolves.toEqual(held);
    await goesThrough();
    broker.close();
  });

  it("is held back once when the line dropped after the Mac took it, then goes through", async () => {
    const { broker, run, goesThrough, lostOnTheLine } = lent();
    await lostOnTheLine();
    await expect(run()).resolves.toEqual(held);
    expect(broker.status(alice.person)[0]?.busy).toBe(false);
    await goesThrough();
    await goesThrough();
    broker.close();
  });

  it("is held back once after a Mac that took it never answered in time", async () => {
    vi.useFakeTimers();
    const { broker, connect, run, taken, goesThrough } = lent();
    const lost = expect(run()).rejects.toThrow("Its outcome is unknown");
    await taken();
    await vi.advanceTimersByTimeAsync(45_000);
    await lost;
    connect();
    await expect(run()).resolves.toEqual(held);
    await goesThrough();
    broker.close();
  });

  it("is held back once when the answer arrived after the turn or the caller was gone", async () => {
    const { broker, mac, turn, run, taken, goesThrough } = lent();
    const ended = expect(run()).rejects.toThrow("turn ended");
    const job = await taken();
    turn.active = false;
    broker.complete(mac.id, "owner", secret, job.id, done);
    await ended;
    turn.active = true;
    await expect(run()).resolves.toEqual(held);
    const unheard = run();
    const next = await taken();
    turn.wanted = false;
    broker.complete(mac.id, "owner", secret, next.id, done);
    await expect(unheard).resolves.toEqual(done);
    turn.wanted = true;
    await expect(run()).resolves.toEqual(held);
    await goesThrough();
    broker.close();
  });

  it("is not held when the server refused it before the Mac saw it", async () => {
    const { broker, mac, connect, turn, run, goesThrough } = lent();
    broker.disconnect(mac.id, "owner", secret);
    await expect(run()).rejects.toThrow(/offline/);
    connect();
    await goesThrough();
    turn.active = false;
    await expect(run()).rejects.toThrow("turn ended");
    turn.active = true;
    await goesThrough();
    connect({ ...mac, terminal: false });
    await expect(run()).rejects.toThrow(/Terminal access/);
    connect();
    await goesThrough();
    const others = Array.from({ length: SHARED_JOBS_PER_COMPUTER }, () => expect(broker.request({ ...command, command: "true" }, alice.person, () => true)).rejects.toThrow());
    await expect(run()).rejects.toThrow(/busy/);
    broker.disconnect(mac.id, "owner", secret);
    await Promise.all(others);
    connect();
    await goesThrough();
    broker.close();
  });

  it("is not held when the Mac never took it", async () => {
    vi.useFakeTimers();
    const { broker, mac, connect, turn, run, queued, delivered, goesThrough } = lent();
    const unconfirmed = expect(run()).rejects.toThrow(NEVER_CONFIRMED);
    await delivered();
    await vi.advanceTimersByTimeAsync(45_000);
    await unconfirmed;
    connect();
    await goesThrough();
    const stopped = expect(run()).rejects.toThrow("turn ended");
    await queued();
    turn.active = false;
    const poll = broker.poll(mac.id, "owner", secret);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(poll).resolves.toBeNull();
    await stopped;
    turn.active = true;
    await goesThrough();
    const dropped = expect(run()).rejects.toThrow("disconnected");
    await queued();
    broker.disconnect(mac.id, "owner", secret);
    await dropped;
    connect();
    await goesThrough();
    broker.close();
  });

  it("is not held when the queue answered without handing it over", async () => {
    const { broker, mac, commands, goesThrough } = lent();
    const busy = { content: [{ type: "text", text: "busy" }], isError: true };
    await expect(onceOnMac(commands, mac.id, command, () => true, async () => busy)).resolves.toEqual(busy);
    await goesThrough();
    broker.close();
  });

  it("is not held after a long running command reported that it is still running", async () => {
    const { broker, run, answers, goesThrough } = lent();
    const running = { content: [{ type: "text", text: JSON.stringify({ command_id: "c9", running: true, output: "" }) }] };
    const first = run();
    await answers(running);
    await expect(first).resolves.toEqual(running);
    await goesThrough();
    broker.close();
  });

  it("is known by what the dog wrote, so a resend that captures into the vault is held", async () => {
    const { broker, run, goesThrough, lostOnTheLine } = lent();
    const items: VaultItems = { owner: true, by: "Rex", secret: () => null, names: () => [], save: () => ({ replaced: false }) };
    const prepared = () => {
      const made = prepareMacVault({ action: "run_command", command: "gh auth token", vault_capture: "gh_token" }, items);
      if (!made.ok) throw new Error(made.error);
      return { ...made.operation, shown: made.shown } as SharedComputerOperation;
    };
    const first = prepared();
    const again = prepared();
    expect(again.command).not.toBe(first.command);
    await lostOnTheLine(first);
    await expect(run(again)).resolves.toEqual(held);
    await goesThrough(prepared());
    broker.close();
  });

  it("is its own command in another folder, and apart from the same words sent to the cloud computer", async () => {
    const { broker, commands, run, goesThrough, lostOnTheLine } = lent();
    await lostOnTheLine({ ...command, cwd: "~/a" });
    await goesThrough({ ...command, cwd: "~/b" });
    await goesThrough();
    expect(commands.open("date >> log")).toHaveProperty("ticket");
    await expect(run({ ...command, cwd: "~/a" })).resolves.toEqual(held);
    broker.close();
  });
});
