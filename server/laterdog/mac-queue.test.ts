import { describe, expect, it } from "vitest";
import type { SharedComputerOperation } from "../shared-computers.ts";
import { createMacQueue, macCommandKind, macReconnectWaitMs, MAC_AWAY_WAIT_MS, MAC_PEEK_AFTER_MS, MAC_RECONNECT_WAIT_MS } from "./mac-queue.ts";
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
    expect(macCommandKind("~/laterdog-wt/heavy.sh pnpm -C /tmp/x verify")).not.toBe("portable");
    expect(macCommandKind("nice -n 15 npx vitest run")).not.toBe("portable");
    expect(macCommandKind("pnpm --filter server typecheck")).toBe("portable");
    expect(macCommandKind("cd phone && npx eas update --branch main")).toBe("heavy");
    expect(macCommandKind("xcodebuild -scheme App test")).toBe("heavy");
    expect(macCommandKind("pnpm dist:mac")).toBe("heavy");
    expect(macCommandKind("git status && git log -1")).toBe("light");
    expect(macCommandKind("echo 'make sure it works'")).toBe("light");
    expect(macCommandKind("cd repo && make")).not.toBe("portable");
    expect(macCommandKind("/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild build")).toBe("heavy");
  });

  it("sends away only work it can positively name as movable", () => {
    for (const command of [
      "pnpm install --frozen-lockfile && pnpm build", "python3 -m pytest -q", "pnpm exec vitest run tests",
      "cargo test --workspace", "go test ./...", "blender -b shot.blend -a",
      "pnpm install --frozen-lockfile && pnpm build 2>&1 | tail -20",
    ]) expect(macCommandKind(command), command).toBe("portable");
    for (const command of [
      "source ~/.nvm/nvm.sh && nvm use && npm ci",
      "CI=1 cargo test",
      "git status && pnpm run test:unit -- --reporter=dot",
      "ffmpeg -i in.mov -vf scale=1280:-2 out.mp4",
      "echo starting && pnpm test",
      "echo starting > /dev/null && echo oops >&2 && pnpm test < input.txt > out.log 2>&1",
      "blender -b shot.blend -P render_frames.py",
      'git commit -m "fix vitest flake"',
      'grep -r "pnpm test" ~/code',
      "cat jest.config.js",
      "ls node_modules/.bin/tsc",
      "pnpm train 12",
      "pnpm gate --remote",
      "pnpm release when-quiet",
      "pnpm build && git push",
      "pnpm test && gh pr create",
      "pnpm build && open dist/index.html",
      "pnpm test && ./deploy.sh",
      "GH_TOKEN=abc pnpm test",
      "export NPM_TOKEN=abc && pnpm install",
      "npm install -g eas-cli",
      "pnpm add left-pad",
      "ffmpeg -f avfoundation -i 1 out.mp4",
      "ffmpeg -i in.mov -c:v h264_videotoolbox out.mp4",
      "ffmpeg -i in.mov",
      "blender --version",
      "echo $(pnpm test)",
      'bash -c "pnpm test"',
      "python3 - <<'EOF'\nimport os\nos.system('pnpm test')\nEOF",
      "E2E_URL=http://localhost:3000 npx playwright test",
      "npx playwright test --headed",
      "docker build --push .",
      "pnpm build | pbcopy",
      "pnpm test; security find-identity",
      "eslint --fix src",
      "pnpm lint --fix",
      "npx vitest run -u",
      "jest --watch",
      "pnpm build:desktop",
      "pnpm build:publish",
      "pnpm run check:sign-in",
      "cd ~/code/phone/ios && pnpm test",
      "pnpm test | xargs rm",
      "for f in *.mov; do ffmpeg -i $f $f.mp4; done",
      "find . -name '*.mov' -exec ffmpeg -i {} out.mp4 ;",
      "npm ci --//registry.npmjs.org/:_authToken=abc",
      "pnpm test --token abc",
      "pnpm install --otp=123456",
      "docker build --secret id=npm,src=.npmrc .",
      "ffmpeg -i in.mp4 -f flv rtmp://live.example/app/streamkey",
      "echo alias >> ~/.zshrc && pnpm test",
      "printf x > config.json && pnpm build",
      "> notes.txt && pnpm test",
      "pnpm test $'\\'' && open x #'",
    ]) expect(macCommandKind(command), command).not.toBe("portable");
  });

  it("never redirects a command that depends on its working folder", async () => {
    expect(macCommandKind("pnpm test", "/Users/member/Library/project")).not.toBe("portable");
    const queue = createMacQueue({ log: quiet });
    const sent: SharedComputerOperation[] = [];
    const operation = op({ command: "pnpm test", cwd: "/Users/member/Library/project" });
    const result = await queue.run({ chat: "a", dog: "Desk" }, operation, async received => { sent.push(received); return report({ output: "tested" }); });
    expect(read(result)).toEqual({ output: "tested" });
    expect(sent).toEqual([operation]);
  });

  it.each([
    "AWS_PROFILE=sample pnpm test", "KUBECONFIG=sample pnpm test", "DATABASE_URL=sample pnpm test", "STRIPE_SK=sample pnpm test",
    "docker build --output=type=registry .", "npm run build -- --deploy", "pnpm build -p always",
    "git show HEAD:file > file && pnpm test", "pnpm test | tee -a ~/.zshrc", "npm install --location=global",
    "ffmpeg -i in.mov -c:a aac_at out.mp4", "pnpm test test_keychain.test.ts",
  ])("keeps the strict Mac-only case here: %s", command => {
    expect(macCommandKind(command)).not.toBe("portable");
  });

  it("counts renders as long work by the program run, not by a mention", () => {
    expect(macCommandKind("cd ~/film && /Applications/Blender.app/Contents/MacOS/Blender -b shot.blend -a")).toBe("portable");
    expect(macCommandKind('cd ~/film && "/Applications/Blender.app/Contents/MacOS/Blender" -b shot.blend -a')).not.toBe("portable");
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

  it("never sends away a command it cannot name as movable work, however busy the Mac is", async () => {
    const records: Omit<MacWorkEntry, "at">[] = [];
    const queue = createMacQueue({ log: quiet, record: (entry) => records.push(entry) });
    let id = 0;
    const send = async () => report({ running: true, command_id: `b${++id}`, load_per_core: 9 });
    const ask = async (command: string, extra: Partial<SharedComputerOperation> = {}) => read(await queue.run({ chat: "a", dog: "Desk" }, op({ command, ...extra }), send));
    for (const command of ["du -sh ~", "du -sh ~/Library", "find ~ -name x"]) await ask(command);
    for (const command of ["git push origin main", "gh pr create", "security find-generic-password -s x", "open report.pdf", "say done", "pbpaste", "ssh host uptime", "python3 sync.py"]) {
      expect(await ask(command), command).toMatchObject({ running: true });
    }
    expect(await ask("pnpm test", { shown: { command: "pnpm test", notes: [] } })).toMatchObject({ running: true });
    expect(records.filter((entry) => entry.sentAway)).toEqual([]);
    expect(records.at(-1)).toMatchObject({ program: "pnpm", load: 9, computer: MAC });
  });

});
