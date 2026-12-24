import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isolatedRemoteCommand } from "../boat.ts";
import { cloudComputerRpc, type CloudComputerResult } from "../cloud-computer-tools.ts";
import type { AppConfig } from "../config.ts";
import { CONTROL_REFUSAL_PLAIN } from "../control-client.ts";
import { CLICK_TARGET_KIND, KEY_TARGET_KIND } from "./click-target.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import type { ExecResult } from "./page-tools.ts";

const lookup = (words: string) => (spawnSync("sh", ["-c", words], { encoding: "utf8" }).stdout ?? "").trim();
const python = process.platform === "win32" ? "" : lookup("python3 -c 'import sys; print(sys.executable)'");
const base64 = process.platform === "win32" ? "" : lookup("command -v base64");

const HARNESS = String.raw`import os
import sys

state = os.environ["STATE"]
space = {"__name__": "injected"}
exec(compile(sys.stdin.read(), "click", "exec"), space)

def there(name):
    return os.path.join(state, name)

def x_screen():
    if os.path.exists(there("screen-broken")):
        raise OSError("no display")
    served = [0]
    def grab():
        served[0] += 1
        name = "frame-moving" if served[0] > 1 and os.path.exists(there("frame-moving")) else "frame"
        with open(there(name), "rb") as source:
            return source.read()
    return (640, 600, 2560), grab

def covers(window, across, down):
    with open(there("covering"), encoding="utf-8") as source:
        return source.read().split() == [str(window)]

space.update(x_screen=x_screen, covers=covers, FOLDER=state, KEEP_GAP=0)
sys.exit(space["main"](sys.argv[1:]))
`;

const STUBS = (): Record<string, string> => ({
  xdotool: `printf '%s\\n' "$*" >> "$STATE/xdotool.log"
case "$1" in
  getdisplaygeometry) echo "640 600" ;;
  getactivewindow) cat "$STATE/window" 2>/dev/null ;;
  getmouselocation) printf 'X=0\\nY=0\\n' ;;
esac
exit 0`,
  xclip: `cat >> "$STATE/xclip.log"`,
  scrot: `for last; do :; done
{ printf '\\377\\330'; head -c 118 /dev/zero; } > "$last"`,
  base64: `if [ "$1" = "-w0" ]; then exec '${python}' -c 'import base64,sys; sys.stdout.write(base64.b64encode(open(sys.argv[1],"rb").read()).decode())' "$2"; fi
exec '${base64}' "$@"`,
  python3: `if [ "$1" = "-I" ] && [ "$2" = "-" ]; then
  shift 2
  [ -e "$STATE/python-broken" ] && exit 1
  exec '${python}' -I "$STATE/harness.py" "$@"
fi
if [ "$1" = "-I" ] && [ "\${2##*/}" = "watch.py" ]; then
  : > "$3/ready"
  while [ ! -e "$3/go" ] && [ ! -e "$3/stop" ]; do sleep 0.02; done
  printf '{"state":"changed","ms":10}' > "$3/verdict"
  : > "$3/picture"
  : > "$3/done"
  exit 0
fi
exec '${python}' "$@"`,
});

type Rect = [x: number, y: number, wide: number, high: number, value: number];

function frame(...rects: Rect[]): Buffer {
  const out = Buffer.alloc(640 * 600 * 4);
  for (let row = 0; row < 32; row += 1) {
    for (let column = 0; column < 64; column += 1) out.fill((row * 7 + column * 3 + 11) % 251, ((284 + row) * 640 + 288 + column) * 4, ((284 + row) * 640 + 288 + column) * 4 + 3);
  }
  for (const [x, y, wide, high, value] of rects) {
    for (let line = y; line < y + high; line += 1) out.fill(value, (line * 640 + x) * 4, (line * 640 + x + wide) * 4);
  }
  return out;
}

const PAGE = frame();
const COVERED: Rect = [288, 284, 64, 32, 90];
const DIALOG: Rect = [150, 100, 340, 260, 140];
const at = { x: 320, y: 300 };

describe.skipIf(!python || !base64)("an input sent after the screen changed", () => {
  let root = "";
  let data = "";
  let threads = 0;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "click-guard-"));
    data = join(root, "data");
    mkdirSync(data);
    mkdirSync(join(root, "bin"));
    for (const [name, body] of Object.entries(STUBS())) {
      writeFileSync(join(root, "bin", name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(root, "bin", name), 0o755);
    }
    bindDiagnostics(data);
  });

  afterAll(async () => {
    await flushDiagnostics(data);
    bindDiagnostics(null);
    rmSync(root, { recursive: true, force: true });
  });

  function computer(features: AppConfig["features"] = { clickGuard: true, settledInputs: false }, shared?: string, chat: { threadId?: string; botId?: string } = {}) {
    const { threadId = `guard-${++threads}`, botId = "dog-1" } = chat;
    const state = shared ?? join(root, threadId);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "harness.py"), HARNESS);
    const put = (name: string, body: Buffer | string) => writeFileSync(join(state, name), body);
    const read = (name: string) => existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8") : "";
    const show = (...rects: Rect[]) => put("frame", frame(...rects));
    put("frame", PAGE);
    put("window", "41\n");
    const person = { epoch: "0", held: false, takesOverDuringNext: false };
    const commands: string[] = [];

    const screen = (command: string) => new Promise<ExecResult>((resolve) => {
      commands.push(command);
      const env = { PATH: `${join(root, "bin")}:/usr/bin:/bin`, STATE: state, DISPLAY: ":7", HOME: state, TMPDIR: root };
      execFile("bash", ["-c", command], { env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (person.takesOverDuringNext) Object.assign(person, { held: true, takesOverDuringNext: false });
        resolve({ ok: !error, exitCode: error ? Number(error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });

    const call = async (name: string, args: Record<string, unknown> = {}) => await cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
      cfg: { features } as AppConfig,
      boxId: () => "bx_23456789",
      signal: new AbortController().signal,
      gate: async () => ({ held: person.held }),
      assertActive: () => {},
      screen,
      controlEpoch: () => person.epoch,
      chat: { threadId, botId },
    }) as CloudComputerResult;

    const sent = () => read("xdotool.log").split("\n").filter((line) => /^(click|mousemove|mousedown|mouseup|key|type)\b/.test(line));
    const pasted = () => read("xclip.log");
    const lines = async () => {
      await flushDiagnostics(data);
      const entries = await readDiagnostics(data, { since: 0, limit: 500 });
      return entries.filter((entry) => entry.threadId === threadId && (entry.kind === CLICK_TARGET_KIND || entry.kind === KEY_TARGET_KIND))
        .map((entry): Record<string, unknown> => ({ kind: entry.kind, ...entry.fields }))
        .reverse();
    };
    return { call, show, put, sent, pasted, person, commands, lines, state };
  }

  const words = (result: CloudComputerResult) => result.content.map((part) => part.type === "text" ? part.text : `<${part.type}>`);

  it.each<[string, string, Record<string, unknown>]>([
    ["4000 letters typed", "type_text", { text: "a".repeat(4000) }],
    ["4000 wide characters typed", "type_text", { text: "\u6f22".repeat(4000) }],
    ["4000 emoji typed", "type_text", { text: "\u{1f436}".repeat(4000) }],
    ["a click", "click", at],
  ])("checks %s with the screen settling and stays inside what the box takes, with room to spare", async (_name, tool, args) => {
    const route = readFileSync(new URL("../../deploy/laterdog/computers/container/box-agent.mjs", import.meta.url), "utf8");
    const boxTakes = Number(/body\.command\.length > ([0-9_]+)/.exec(route)![1]!.replaceAll("_", ""));
    const on = computer({ clickGuard: true });
    await on.call("screenshot");
    expect((await on.call(tool, args)).isError).toBeFalsy();
    expect(Math.max(...on.commands.map((command) => command.length))).toBeLessThan(boxTakes - 4_000);
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict: "same", guard: "passed" })]);
  });

  it("sends no input at all when what is under the click changed, and answers with the screen as it is now", async () => {
    const on = computer();
    expect((await on.call("screenshot")).isError).toBeFalsy();
    on.show(COVERED);
    const reply = await on.call("click", at);
    expect(on.sent()).toEqual([]);
    expect(reply.isError).toBe(true);
    expect(words(reply)).toEqual(["Not sent: what is at that point changed since you last looked, so the click was not made. This is the screen now; check it before you try again.", "<image>"]);
    expect(await on.lines()).toEqual([expect.objectContaining({ kind: CLICK_TARGET_KIND, verdict: "changed", guard: "refused", inputs: 0 })]);
  });

  it("takes the refusal's picture as the look, so the same click goes through next", async () => {
    const on = computer();
    await on.call("screenshot");
    on.show(COVERED);
    await on.call("click", at);
    const reply = await on.call("click", at);
    expect(reply.isError).toBe(false);
    expect(on.sent()).toEqual(["mousemove --sync 320 300", "click --repeat 1 --delay 100 1"]);
    expect((await on.lines()).map((line) => [line.verdict, line.guard])).toEqual([["changed", "refused"], ["same", "passed"]]);
  });

  it.each<[string, Rect[], string]>([
    ["nothing changed", [], "same"],
    ["a caret blinks under the click", [[320, 290, 2, 20, 255]], "caret"],
    ["a clock or counter ticks under the click", [[318, 294, 7, 10, 255]], "tick"],
    ["something changed elsewhere", [[0, 0, 200, 100, 255]], "same"],
  ])("sends the click when %s", async (_name, rects, verdict) => {
    const on = computer();
    await on.call("screenshot");
    on.show(...rects);
    expect((await on.call("click", at)).isError).toBe(false);
    expect(on.sent()).toContain("click --repeat 1 --delay 100 1");
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict, guard: "passed" })]);
  });

  it("sends nothing when another window came to the front over the point, though the pixels there are the same", async () => {
    const on = computer();
    await on.call("screenshot");
    on.put("window", "42\n");
    on.put("covering", "42");
    const reply = await on.call("click", at);
    expect(on.sent()).toEqual([]);
    expect(words(reply)[0]).toContain("another window is in front than when you last looked, so the click was not made");
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict: "changed", window: true, share: 0, guard: "refused" })]);
  });

  it("sends the click when the window that came to the front is somewhere else", async () => {
    const on = computer();
    await on.call("screenshot");
    on.put("window", "42\n");
    on.put("covering", "");
    expect((await on.call("click", at)).isError).toBe(false);
    expect(on.sent()).toContain("click --repeat 1 --delay 100 1");
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict: "same", guard: "passed" })]);
  });

  it("sends the click over an animation that was already moving when the dog looked", async () => {
    const on = computer();
    on.put("frame-moving", frame([304, 288, 32, 24, 60]));
    await on.call("screenshot");
    rmSync(join(on.state, "frame-moving"));
    on.show([304, 288, 32, 24, 200]);
    expect((await on.call("click", at)).isError).toBe(false);
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict: "restless", guard: "passed" })]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["type_text", { text: "pay" }, "nothing was typed"],
    ["key_press", { key: "Return" }, "the key was not pressed"],
  ])("sends nothing for %s when the screen changed or another window came forward", async (name, args, notDone) => {
    const changed = computer();
    await changed.call("screenshot");
    changed.show(DIALOG);
    const reply = await changed.call(name, args);
    expect([changed.sent(), changed.pasted()]).toEqual([[], ""]);
    expect(words(reply)[0]).toBe(`Not sent: the screen changed since you last looked, so ${notDone}. This is the screen now; check it before you try again.`);
    expect(await changed.lines()).toEqual([expect.objectContaining({ kind: KEY_TARGET_KIND, tool: name, verdict: "changed", window: false, guard: "refused" })]);

    const moved = computer();
    await moved.call("screenshot");
    moved.put("window", "42\n");
    expect(words(await moved.call(name, args))[0]).toBe(`Not sent: another window is in front than when you last looked, so ${notDone}. This is the screen now; check it before you try again.`);
    expect([moved.sent(), moved.pasted()]).toEqual([[], ""]);
  });

  it("types while only a clock ticked", async () => {
    const on = computer();
    await on.call("screenshot");
    on.show([590, 8, 40, 10, 255]);
    expect((await on.call("type_text", { text: "pay" })).isError).toBe(false);
    expect(on.pasted()).toBe("pay");
    expect(on.sent()).toEqual(["key --clearmodifiers ctrl+v"]);
    expect(await on.lines()).toEqual([expect.objectContaining({ kind: KEY_TARGET_KIND, verdict: "small", guard: "passed" })]);
  });

  it("does not hold the dog's own change against its next input, unless a person used the computer since", async () => {
    const on = computer();
    await on.call("screenshot");
    await on.call("click", at);
    on.show(DIALOG, COVERED);
    expect((await on.call("key_press", { key: "Return" })).isError).toBe(false);
    on.person.epoch = "1";
    expect((await on.call("key_press", { key: "Return" })).isError).toBe(true);
    expect(on.sent().filter((line) => line.startsWith("key "))).toHaveLength(1);
    expect((await on.lines()).map((line) => line.guard)).toEqual(["passed", "own-input", "refused"]);
  });

  it("gives up refusing after two in a row, so a screen that never stops changing cannot block the dog", async () => {
    const on = computer();
    await on.call("screenshot");
    const answers: boolean[] = [];
    for (const value of [90, 130, 170]) {
      on.show([288, 284, 64, 32, value]);
      answers.push((await on.call("click", at)).isError === true);
    }
    expect(answers).toEqual([true, true, false]);
    expect(on.sent().filter((line) => line.startsWith("click "))).toHaveLength(1);
    expect((await on.lines()).map((line) => line.guard)).toEqual(["refused", "refused", "repeat"]);
  });

  it("counts refusals afresh once a person has used the computer", async () => {
    const on = computer();
    await on.call("screenshot");
    for (const value of [90, 130]) {
      on.show([288, 284, 64, 32, value]);
      expect((await on.call("click", at)).isError).toBe(true);
    }
    on.person.epoch = "1";
    on.show([288, 284, 64, 32, 170]);
    expect((await on.call("click", at)).isError).toBe(true);
    expect(on.sent()).toEqual([]);
    expect((await on.lines()).map((line) => line.guard)).toEqual(["refused", "refused", "refused"]);
  });

  it("still compares after a person took control while the settled picture was being taken", async () => {
    const on = computer({ clickGuard: true });
    await on.call("screenshot");
    on.person.takesOverDuringNext = true;
    expect(words(await on.call("click", at)).join(" ")).toContain("A person then took control");
    Object.assign(on.person, { held: false, epoch: "1" });
    on.show(DIALOG, COVERED);
    expect((await on.call("key_press", { key: "Return" })).isError).toBe(true);
    expect(on.sent().filter((line) => line.startsWith("key "))).toEqual([]);
  });

  it("still compares after other conversations on the computer looked, and holds four pictures at most", async () => {
    const first = computer();
    await first.call("screenshot");
    for (let others = 0; others < 3; others += 1) await computer(undefined, first.state).call("screenshot");
    first.show(COVERED);
    expect((await first.call("click", at)).isError).toBe(true);
    expect(first.sent()).toEqual([]);
    for (let others = 0; others < 3; others += 1) await computer(undefined, first.state).call("screenshot");
    expect(readdirSync(first.state).filter((name) => name.startsWith("laterdog-click-"))).toHaveLength(4);
  });

  it("asks which window is in front only with the guard or the key watch on", async () => {
    const asked = async (features: AppConfig["features"]) => {
      const on = computer(features);
      await on.call("screenshot");
      await on.call("click", at);
      await on.call("type_text", { text: "pay" });
      expect(readdirSync(on.state).filter((name) => name.startsWith("laterdog-click-"))).toHaveLength(1);
      return readFileSync(join(on.state, "xdotool.log"), "utf8").includes("getactivewindow");
    };
    expect(await asked({ settledInputs: false })).toBe(false);
    expect(await asked({ settledInputs: false, keyWatch: true })).toBe(true);
  });

  it.each(["python-broken", "screen-broken"])("sends the input when the check cannot run: %s", async (broken) => {
    const on = computer();
    await on.call("screenshot");
    on.show(DIALOG, COVERED);
    on.put(broken, "");
    expect((await on.call("click", at)).isError).toBe(false);
    expect(on.sent()).toContain("click --repeat 1 --delay 100 1");
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict: "no-look", guard: "passed" })]);
  });

  it("sends the input when the kept picture is gone", async () => {
    const on = computer();
    await on.call("screenshot");
    rmSync(join(on.state, `laterdog-click-${process.getuid!()}`));
    on.show(DIALOG, COVERED);
    expect((await on.call("click", at)).isError).toBe(false);
    expect(on.sent()).toContain("click --repeat 1 --delay 100 1");
    expect(await on.lines()).toEqual([expect.objectContaining({ verdict: "no-look", guard: "passed" })]);
  });

  it("shows no screen while a person has the controls, and does not count it as seen", async () => {
    const on = computer();
    await on.call("screenshot");
    on.show(COVERED);
    on.person.takesOverDuringNext = true;
    expect(await on.call("click", at)).toEqual({ isError: true, content: [{ type: "text", text: CONTROL_REFUSAL_PLAIN }] });
    Object.assign(on.person, { held: false, epoch: "1" });
    expect(words(await on.call("click", at))).toEqual([expect.stringContaining("so the click was not made"), "<image>"]);
    expect(on.sent()).toEqual([]);
  });

  it("keeps each dog's picture apart when two in one chat use a computer of the same name", async () => {
    const chat = { threadId: "two-dogs" };
    const first = computer(undefined, undefined, { ...chat, botId: "dog-1" });
    const second = computer(undefined, join(root, "second-screen"), { ...chat, botId: "dog-2" });
    await first.call("screenshot");
    await second.call("screenshot");
    first.show(COVERED);
    expect((await first.call("click", at)).isError).toBe(true);
    expect(first.sent()).toEqual([]);
  });

  it("stops a run at the refused step", async () => {
    const on = computer();
    await on.call("screenshot");
    on.show(COVERED);
    const reply = await on.call("run_actions", { steps: [{ action: "click", ...at }, { action: "key", key: "Return" }] });
    expect(on.sent()).toEqual([]);
    expect(reply.isError).toBe(true);
    expect(words(reply).join(" ")).toContain("so the click was not made");
  });

  it("refuses the same way with the settled picture wrapped around the input", async () => {
    const on = computer({ clickGuard: true });
    await on.call("screenshot");
    on.show(COVERED);
    expect((await on.call("click", at)).isError).toBe(true);
    expect(on.sent()).toEqual([]);
    on.show(COVERED);
    expect((await on.call("click", at)).isError).toBeFalsy();
    expect(on.sent()).toContain("click --repeat 1 --delay 100 1");
  });

  it.each<[string, unknown]>([["left unsaid", undefined], ["set to false", false], ["set to anything but true", "true"]])("sends the input and only writes it down with the guard %s", async (_name, clickGuard) => {
    const on = computer({ settledInputs: false, keyWatch: true, ...(clickGuard === undefined ? {} : { clickGuard: clickGuard as boolean }) });
    await on.call("screenshot");
    on.show(DIALOG, COVERED);
    expect((await on.call("click", at)).isError).toBe(false);
    await on.call("screenshot");
    on.show();
    expect((await on.call("type_text", { text: "pay" })).isError).toBe(false);
    expect(on.sent()).toEqual(["mousemove --sync 320 300", "click --repeat 1 --delay 100 1", "key --clearmodifiers ctrl+v"]);
    const lines = await on.lines();
    expect(lines.map((line) => [line.kind, line.verdict])).toEqual([[CLICK_TARGET_KIND, "changed"], [KEY_TARGET_KIND, "changed"]]);
    expect(lines.every((line) => !("guard" in line))).toBe(true);
  });

  it("keeps a guarded click with its settled picture within what a computer accepts", async () => {
    const on = computer({ clickGuard: true });
    await on.call("screenshot");
    await on.call("click", { ...at, button: "right", count: 3 });
    const longest = isolatedRemoteCommand(on.commands.at(-1)!);
    expect(longest).toContain("laterdog-refused");
    expect(longest).toContain("watch.py");
    expect(longest.length).toBeLessThan(100_000);
  });
});
