import { describe, expect, it } from "vitest";
import type { SharedComputerOperation } from "../shared-computers.ts";
import { createMacQueue, macCommandKind, macReconnectWaitMs, MAC_AWAY_WAIT_MS, MAC_BUSY_NOTICE_MS, MAC_BUSY_SEEN_MS, MAC_LOAD_FRESH_MS, MAC_PEEK_AFTER_MS, MAC_RECONNECT_WAIT_MS } from "./mac-queue.ts";
import type { MacWorkEntry } from "./mac-work.ts";

const MAC = "5b0f2c4e-7d1a-4e3b-9c8d-2a1b3c4d5e6f";
const op = (fields: Partial<SharedComputerOperation>): SharedComputerOperation => ({ computer_id: MAC, action: "run_command", ...fields } as SharedComputerOperation);
const report = (fields: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(fields) }] });
const read = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>;
const quiet = () => {};

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

describe("which Mac commands need the Mac", () => {
  it("sends builds, tests and checks elsewhere and keeps macOS work on the Mac", () => {
    expect(macCommandKind("cd ~/code/dog && pnpm test server/foo.test.ts")).toBe("portable");
    expect(macCommandKind("~/laterdog-wt/heavy.sh pnpm -C /tmp/x verify")).toBe("portable");
    expect(macCommandKind("nice -n 15 npx vitest run")).toBe("portable");
    expect(macCommandKind("pnpm --filter server typecheck")).toBe("portable");
    expect(macCommandKind("cd phone && npx eas update --branch main")).toBe("heavy");
    expect(macCommandKind("xcodebuild -scheme App test")).toBe("heavy");
    expect(macCommandKind("pnpm dist:mac")).toBe("heavy");
    expect(macCommandKind("git status && git log -1")).toBe("light");
    expect(macCommandKind("echo 'make sure it works'")).toBe("light");
    expect(macCommandKind("cd repo && make")).toBe("portable");
    expect(macCommandKind("cd ~/code/dog && pnpm train 12")).toBe("portable");
    expect(macCommandKind("/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild build")).toBe("heavy");
  });

  it("counts renders as long work by the program run, not by a mention", () => {
    expect(macCommandKind('cd ~/film && "/Applications/Blender.app/Contents/MacOS/Blender" -b shot.blend -a')).toBe("portable");
    expect(macCommandKind("ffmpeg -i in.mov out.mp4")).toBe("portable");
    expect(macCommandKind("ls ~/blender && cat ffmpeg.log")).toBe("light");
  });
});

describe("the Mac queue", () => {
  it("answers a portable build with where to run it, and runs it here when the dog sends it again", async () => {
    const queue = createMacQueue({ log: quiet });
    const sent: string[] = [];
    const send = async (operation: SharedComputerOperation) => { sent.push(operation.command!); return report({ running: false, output: "ok" }); };
    const first = await queue.run({ chat: "c1", dog: "Drawer" }, op({ command: "pnpm test" }), send);
    expect(read(first)).toMatchObject({ ran: false, needs_mac: false });
    expect(sent).toEqual([]);
    const second = await queue.run({ chat: "c1", dog: "Drawer" }, op({ command: "pnpm test" }), send);
    expect(read(second)).toMatchObject({ output: "ok" });
    expect(sent).toEqual(["pnpm test"]);
    const third = await queue.run({ chat: "c1", dog: "Drawer" }, op({ command: "pnpm test" }), send);
    expect(read(third)).toMatchObject({ output: "ok" });
    const other = await queue.run({ chat: "c2", dog: "Speed" }, op({ command: "pnpm test" }), send);
    expect(read(other)).toMatchObject({ ran: false });
  });

  it("runs portable builds on a Mac that is the only computer, without asking twice", async () => {
    const queue = createMacQueue({ log: quiet, redirectPortable: false });
    const result = await queue.run({ chat: "c1", dog: "Drawer" }, op({ command: "pnpm test" }), async () => report({ running: false }));
    expect(read(result)).toEqual({ running: false });
  });

  it("serves waiting chats in turn, so one dog's burst does not starve another", async () => {
    const queue = createMacQueue({ log: quiet, inFlight: 1, slotWaitMs: 5_000 });
    const order: string[] = [];
    const hold = gate();
    const send = (name: string, wait?: Promise<void>) => async () => { order.push(name); await wait; return report({ ok: true }); };
    const first = queue.run({ chat: "a", dog: "A" }, op({ action: "list_files" }), send("a1", hold.opened));
    await Promise.resolve();
    const rest = [
      queue.run({ chat: "a", dog: "A" }, op({ action: "list_files" }), send("a2")),
      queue.run({ chat: "a", dog: "A" }, op({ action: "list_files" }), send("a3")),
      queue.run({ chat: "b", dog: "B" }, op({ action: "list_files" }), send("b1")),
    ];
    expect(queue.view()[0]).toMatchObject({ waiting: 3, running: [{ dog: "A", action: "list_files" }] });
    hold.open();
    await Promise.all([first, ...rest]);
    expect(order.indexOf("b1")).toBeLessThan(order.indexOf("a3"));
  });

  it("answers busy with who holds the Mac instead of waiting forever", async () => {
    const queue = createMacQueue({ log: quiet, inFlight: 1, slotWaitMs: 30 });
    const hold = gate();
    const first = queue.run({ chat: "a", dog: "Desk" }, op({ action: "read_file" }), async () => { await hold.opened; return report({ ok: true }); });
    await Promise.resolve();
    let ran = false;
    const second = await queue.run({ chat: "b", dog: "Speed" }, op({ action: "read_file" }), async () => { ran = true; return report({}); });
    expect(ran).toBe(false);
    expect(read(second)).toMatchObject({ busy: true, ran: false });
    expect(String(read(second).reason)).toContain("Desk (read_file");
    hold.open();
    await first;
  });

  it("refuses at once when the backlog is full, naming the reason", async () => {
    const queue = createMacQueue({ log: quiet, inFlight: 1, backlog: 2, backlogPerChat: 1, slotWaitMs: 5_000 });
    const hold = gate();
    const slow = async () => { await hold.opened; return report({}); };
    const running = queue.run({ chat: "a", dog: "A" }, op({ action: "list_files" }), slow);
    await Promise.resolve();
    const waitingA = queue.run({ chat: "a", dog: "A" }, op({ action: "list_files" }), slow);
    const mineFull = await queue.run({ chat: "a", dog: "A" }, op({ action: "list_files" }), slow);
    expect(String(read(mineFull).reason)).toContain("this chat already has 1 Mac actions waiting");
    const waitingB = queue.run({ chat: "b", dog: "B" }, op({ action: "list_files" }), slow);
    const full = await queue.run({ chat: "c", dog: "C" }, op({ action: "list_files" }), slow);
    expect(String(read(full).reason)).toContain("2 Mac actions are already waiting");
    hold.open();
    await Promise.all([running, waitingA, waitingB]);
  });

  it("lets long Mac commands run two at a time, keeps a place in line, and frees the slot when the command ends", async () => {
    let clock = 1_000_000;
    const queue = createMacQueue({ log: quiet, heavyAtOnce: 1, heavyWaitMs: 20, now: () => clock });
    const build = "cd phone && npx eas update --branch main";
    const started = await queue.run({ chat: "a", dog: "Speed" }, op({ command: build }), async () => report({ running: true, command_id: "cmd-1" }));
    expect(read(started)).toMatchObject({ running: true });
    clock += 3 * 60_000;
    const blocked = await queue.run({ chat: "b", dog: "Drawer" }, op({ command: "xcodebuild test" }), async () => report({ running: false }));
    expect(read(blocked)).toMatchObject({ busy: true, place_in_line: 1, line_length: 1 });
    expect(String(read(blocked).reason)).toContain("Speed's \"cd phone && npx eas update --branch main\" for 3 min");
    expect(queue.view()[0]).toMatchObject({ heavy: [{ dog: "Speed" }], line: [{ dog: "Drawer" }] });
    const light = await queue.run({ chat: "c", dog: "Desk" }, op({ command: "git status" }), async () => report({ running: false, output: "clean" }));
    expect(read(light)).toMatchObject({ output: "clean" });
    const jumped = await queue.run({ chat: "c", dog: "Desk" }, op({ command: "xcodebuild build" }), async () => report({ running: false }));
    expect(read(jumped)).toMatchObject({ busy: true, place_in_line: 2 });
    await queue.run({ chat: "a", dog: "Speed" }, op({ action: "command_output", command_id: "cmd-1" }), async () => report({ running: false, exit_code: 0 }));
    const third = await queue.run({ chat: "c", dog: "Desk" }, op({ command: "xcodebuild build" }), async () => report({ running: false }));
    expect(read(third)).toMatchObject({ busy: true, place_in_line: 2 });
    const next = await queue.run({ chat: "b", dog: "Drawer" }, op({ command: "xcodebuild test" }), async () => report({ running: false, ok: 1 }));
    expect(read(next)).toMatchObject({ ok: 1 });
    expect(queue.view()[0]?.typicalHeavyMinutes).toBe(3);
  });

  it("releases a long command's slot when it is stopped or fails to start", async () => {
    const queue = createMacQueue({ log: quiet, heavyAtOnce: 1, heavyWaitMs: 20 });
    await queue.run({ chat: "a", dog: "A" }, op({ command: "xcodebuild" }), async () => report({ running: true, command_id: "c1" }));
    await queue.run({ chat: "a", dog: "A" }, op({ action: "command_stop", command_id: "c1" }), async () => report({ stopped: true }));
    await expect(queue.run({ chat: "b", dog: "B" }, op({ command: "xcodebuild" }), async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    const after = await queue.run({ chat: "c", dog: "C" }, op({ command: "xcodebuild" }), async () => report({ running: false, done: true }));
    expect(read(after)).toMatchObject({ done: true });
  });

  it("frees a long command's slot once it has ended on the Mac even when its dog never checks", async () => {
    let clock = 5_000_000;
    const queue = createMacQueue({ log: quiet, heavyAtOnce: 1, heavyWaitMs: 20, now: () => clock });
    const peeked: SharedComputerOperation[] = [];
    let ended = false;
    const peek = async (operation: SharedComputerOperation) => { peeked.push(operation); return report({ command_id: "c9", running: !ended }); };
    await queue.run({ chat: "a", dog: "Drawer" }, op({ command: "xcodebuild test" }), async () => report({ running: true, command_id: "c9" }), peek);
    clock += 5_000;
    expect(read(await queue.run({ chat: "b", dog: "Desk" }, op({ command: "xcodebuild build" }), async () => report({ running: false })))).toMatchObject({ busy: true });
    expect(peeked).toEqual([]);
    clock += MAC_PEEK_AFTER_MS;
    expect(read(await queue.run({ chat: "b", dog: "Desk" }, op({ command: "xcodebuild build" }), async () => report({ running: false })))).toMatchObject({ busy: true });
    expect(peeked).toEqual([{ computer_id: MAC, action: "command_output", command_id: "c9", wait_seconds: 0 }]);
    ended = true;
    clock += MAC_PEEK_AFTER_MS;
    expect(read(await queue.run({ chat: "b", dog: "Desk" }, op({ command: "xcodebuild build" }), async () => report({ running: false, built: true })))).toMatchObject({ built: true });
  });

  it("waits longer for a Mac that was connected minutes ago, so a dropped link reconnects instead of failing the job", () => {
    const now = 10_000_000;
    expect(macReconnectWaitMs([{ lastSeenAt: now - 60_000 }], now)).toBe(MAC_RECONNECT_WAIT_MS);
    expect(macReconnectWaitMs([{ lastSeenAt: now - 3 * 60 * 60_000 }], now)).toBe(MAC_AWAY_WAIT_MS);
    expect(MAC_RECONNECT_WAIT_MS).toBeGreaterThan(60_000);
  });

  it("tells a chat once that a loaded Mac is busy, and runs what needs the Mac or is sent again", async () => {
    let clock = 9_000_000;
    const records: Omit<MacWorkEntry, "at">[] = [];
    const queue = createMacQueue({ log: quiet, now: () => clock, record: (entry) => records.push(entry) });
    let id = 0;
    const send = async () => report({ running: false, command_id: `b${++id}`, load_per_core: 3.2 });
    const ask = (chat: string, command: string) => queue.run({ chat, dog: "Desk" }, op({ command }), send);
    expect(read(await ask("a", "grep -r x ~/code"))).toMatchObject({ load_per_core: 3.2 });
    const told = read(await ask("a", "python3 crunch.py"));
    expect(told).toMatchObject({ ran: false, needs_mac: false });
    expect(String(told.note)).toContain("about 3 times more work");
    expect(read(await ask("a", "python3 crunch.py"))).toMatchObject({ running: false });
    expect(read(await ask("a", "python3 other.py"))).toMatchObject({ running: false });
    expect(read(await ask("b", "osascript -e 'beep'"))).toMatchObject({ running: false });
    clock += MAC_LOAD_FRESH_MS;
    expect(read(await ask("c", "python3 later.py"))).toMatchObject({ running: false });
    clock += MAC_BUSY_NOTICE_MS;
    await ask("a", "ls");
    expect(read(await ask("a", "python3 again.py"))).toMatchObject({ ran: false });
    expect(records.filter((entry) => entry.sentAway === "mac-busy").map((entry) => entry.program)).toEqual(["python3", "python3"]);
    expect(records.filter((entry) => entry.anyway)).toEqual([expect.objectContaining({ program: "python3", load: 3.2 })]);
  });

  it("calls a Mac busy when several commands are still running on it, until they end or go unseen", async () => {
    let clock = 3_000_000;
    const records: Omit<MacWorkEntry, "at">[] = [];
    const queue = createMacQueue({ log: quiet, now: () => clock, record: (entry) => records.push(entry) });
    for (const id of ["r1", "r2", "r3"]) {
      await queue.run({ chat: id, dog: "Speed" }, op({ command: `./scan-${id}.sh` }), async () => report({ running: true, command_id: id }));
    }
    expect(records).toEqual([1, 2, 3].map((n) => ({ dog: "Speed", program: `scan-r${n}.sh`, long: true })));
    const told = read(await queue.run({ chat: "d", dog: "Desk" }, op({ command: "du -sh ~" }), async () => report({ running: false, command_id: "r4" })));
    expect(String(told.note)).toContain("3 long commands already running");
    await queue.run({ chat: "r1", dog: "Speed" }, op({ action: "command_output", command_id: "r1" }), async () => report({ running: false, command_id: "r1" }));
    expect(read(await queue.run({ chat: "e", dog: "Desk" }, op({ command: "du -sh ~" }), async () => report({ running: false, command_id: "r5" })))).toMatchObject({ running: false });
    await queue.run({ chat: "r1", dog: "Speed" }, op({ command: "./scan-more.sh" }), async () => report({ running: true, command_id: "r6" }));
    clock += MAC_BUSY_SEEN_MS;
    expect(read(await queue.run({ chat: "f", dog: "Desk" }, op({ command: "du -sh ~" }), async () => report({ running: false, command_id: "r7" })))).toMatchObject({ running: false });
  });

  it("never calls a Mac busy when it is the only computer", async () => {
    const queue = createMacQueue({ log: quiet, redirectPortable: false });
    const send = async () => report({ running: false, command_id: "x", load_per_core: 9 });
    await queue.run({ chat: "a", dog: "A" }, op({ command: "ls" }), send);
    expect(read(await queue.run({ chat: "a", dog: "A" }, op({ command: "python3 x.py" }), send))).toMatchObject({ running: false });
  });
});
