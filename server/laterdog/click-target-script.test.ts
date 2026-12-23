import { execFile, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLICK_TARGET_SCRIPT } from "./click-target-script.ts";
import { clickCheck, keptShot } from "./click-target.ts";

const run = promisify(execFile);
const python = (spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout ?? "").trim();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(118)]).toString("base64");

const SCENARIOS = String.raw`
import importlib.util, json, os, sys, time

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)

FOLDER = sys.argv[2]
click.FOLDER = FOLDER
click.KEEP_GAP = 0
os.environ["DISPLAY"] = ":7.0"

WIDE, HIGH = 640, 600
SIZE = (WIDE, HIGH, WIDE * 4)
BLANK = bytes(WIDE * 4 * HIGH)
screen = {"size": SIZE, "frames": [BLANK]}

def x_screen():
    def grab():
        frames = screen["frames"]
        return frames.pop(0) if len(frames) > 1 else frames[0]
    return screen["size"], grab

click.x_screen = x_screen

def painted(frame, x, y, wide, high, value=200, size=SIZE):
    out = bytearray(frame)
    for line in range(y, y + high):
        out[line * size[2] + x * 4:line * size[2] + (x + wide) * 4] = bytes([value, value, value, 0]) * wide
    return bytes(out)

def button(frame, x, y, seed=1, size=SIZE):
    out = bytearray(frame)
    for row in range(32):
        for column in range(64):
            value = (row * 7 + column * 3 * seed + seed * 11) % 251
            out[(y + row) * size[2] + (x + column) * 4:(y + row) * size[2] + (x + column + 1) * 4] = bytes([value, value, value, 0])
    return bytes(out)

def look(*frames, size=SIZE, kept="aa"):
    screen["size"], screen["frames"] = size, list(frames)
    click.keep(kept)

def judge(now, x=320, y=300, size=SIZE, kept="aa"):
    screen["size"], screen["frames"] = size, [now]
    return click.check(kept, x, y)

def seen(before, now, x=320, y=300):
    look(before)
    return judge(now, x, y)

PAGE = button(BLANK, 288, 284)
cases = {
    "same": seen(PAGE, PAGE),
    "changed elsewhere": seen(PAGE, painted(PAGE, 0, 0, 100, 100)),
    "caret": seen(PAGE, painted(PAGE, 320, 290, 2, 20, 255)),
    "wider than a caret": seen(PAGE, painted(PAGE, 320, 290, 4, 20, 255)),
    "another label": seen(PAGE, button(BLANK, 288, 284, seed=2)),
    "moved down": seen(PAGE, button(BLANK, 288, 324)),
    "moved up": seen(PAGE, button(BLANK, 288, 164)),
    "moved the whole reach": seen(PAGE, button(BLANK, 288, 484)),
    "moved past the reach": seen(PAGE, button(BLANK, 288, 485)),
    "covered": seen(PAGE, painted(PAGE, 200, 200, 300, 200, 90)),
    "nearer of two": seen(PAGE, button(button(BLANK, 288, 348), 288, 188)),
    "a blank target is not searched for": seen(BLANK, painted(BLANK, 300, 290, 20, 10)),
    "a single rule is not searched for": seen(painted(BLANK, 0, 299, WIDE, 1), painted(BLANK, 0, 340, WIDE, 1)),
    "top left corner": seen(button(BLANK, 0, 0), button(BLANK, 0, 40), 0, 0),
    "bottom right corner": seen(button(BLANK, 576, 568), button(BLANK, 576, 568), 639, 599),
}

busy = painted(PAGE, 300, 290, 16, 16, 99)
look(PAGE, busy)
cases["restless"] = judge(painted(PAGE, 300, 290, 16, 16, 150))
cases["changed beside something restless"] = judge(painted(painted(PAGE, 300, 290, 16, 16, 150), 345, 295, 6, 12, 40))
cases["restless but not now"] = judge(PAGE)
look(PAGE, painted(PAGE, 320, 290, 2, 20, 255))
cases["a blink between grabs hides nothing"] = judge(button(BLANK, 288, 284, seed=2))
look(PAGE, button(BLANK, 288, 284, seed=3))
cases["the first grab is the one kept"] = judge(PAGE)

look(PAGE)
cases["another picture's id"] = judge(PAGE, kept="bb")
cases["resized"] = judge(bytes(WIDE * 4 * 500), size=(WIDE, 500, WIDE * 4))
cases["outside the screen"] = judge(PAGE, 640, 10)
os.environ["DISPLAY"] = ":8"
cases["another display"] = judge(PAGE)
os.environ["DISPLAY"] = ":7.0"
cases["files"] = sorted(os.listdir(FOLDER))
cases["mode"] = os.stat(click.kept_path()).st_mode & 0o777
cases["name"] = os.path.basename(click.kept_path()) == "laterdog-click-%d-_7_0" % os.getuid()

BIG = (1920, 1080, 7680)
black = bytes(1920 * 4 * 1080)
look(button(black, 928, 523, size=BIG), size=BIG)
cases["scaled"] = judge(button(black, 928, 563, size=BIG), 509, 286, size=BIG)
os.remove(click.kept_path())
cases["nothing kept"] = judge(PAGE)

def printed(arguments):
    import io
    held, sys.stdout = sys.stdout, io.StringIO()
    try:
        click.main(arguments)
        return sys.stdout.getvalue()
    finally:
        sys.stdout = held

look(PAGE)
screen["frames"] = [PAGE]
cases["line"] = printed(["check", "aa", "320", "300", str(time.time_ns()), "m1"])
def broken():
    raise OSError("no display")
click.x_screen = broken
cases["line without a screen"] = printed(["check", "aa", "320", "300", "", "m2"])
print(json.dumps(cases))
`;

const HANGS = String.raw`
import importlib.util, sys, time

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)

click.FOLDER = sys.argv[2]
click.LIMIT = 0.3
click.x_screen = lambda: ((4, 4, 16), lambda: bytes(64))
click.keep("aa")
click.x_screen = lambda: time.sleep(30)
click.main(["check", "aa", "1", "1", "", "m1"])
`;

type Found = { verdict: string; share: number | null; shiftY: number | null };

describe.skipIf(!python)("how a click's target is judged against the kept picture", () => {
  let cases: Record<string, Found> & { files: unknown; mode: unknown; name: unknown; line: unknown; "line without a screen": unknown };
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "click-target-script-"));
    mkdirSync(join(root, "shm"));
    writeFileSync(join(root, "click.py"), CLICK_TARGET_SCRIPT);
    writeFileSync(join(root, "cases.py"), SCENARIOS);
    writeFileSync(join(root, "hangs.py"), HANGS);
    cases = JSON.parse((await run(python, ["-I", join(root, "cases.py"), join(root, "click.py"), join(root, "shm")], { timeout: 60_000 })).stdout);
  }, 90_000);
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const verdicts = (...names: string[]) => names.map((name) => [name, cases[name]!.verdict, cases[name]!.shiftY]);

  it("takes an untouched target for the same, and a blinking caret for a caret", () => {
    expect(cases.same).toEqual({ verdict: "same", share: 0, shiftY: null });
    expect(cases["changed elsewhere"]).toEqual({ verdict: "same", share: 0, shiftY: null });
    expect(cases.caret).toEqual({ verdict: "caret", share: 0.0195, shiftY: null });
    expect(cases["wider than a caret"]!.verdict).toBe("changed");
    expect(cases["another label"]!.verdict).toBe("changed");
    expect(cases["another label"]!.share).toBeGreaterThan(0.9);
  });

  it("finds a target that moved up or down, within 200 pixels, nearest first", () => {
    expect(verdicts("moved down", "moved up", "moved the whole reach", "moved past the reach", "covered", "nearer of two")).toEqual([
      ["moved down", "changed", 40], ["moved up", "changed", -120], ["moved the whole reach", "changed", 200],
      ["moved past the reach", "changed", null], ["covered", "changed", null], ["nearer of two", "changed", 64],
    ]);
  });

  it("does not call a blank patch or a lone rule found somewhere else", () => {
    expect(verdicts("a blank target is not searched for", "a single rule is not searched for")).toEqual([
      ["a blank target is not searched for", "changed", null], ["a single rule is not searched for", "changed", null],
    ]);
  });

  it("sets apart what was already moving when the picture was taken", () => {
    expect(verdicts("restless", "changed beside something restless", "restless but not now", "a blink between grabs hides nothing", "the first grab is the one kept")).toEqual([
      ["restless", "restless", null], ["changed beside something restless", "changed", null], ["restless but not now", "same", null],
      ["a blink between grabs hides nothing", "changed", null], ["the first grab is the one kept", "same", null],
    ]);
  });

  it("clips the patch at the screen's edges and reads a scaled picture's point on the raw screen", () => {
    expect(verdicts("top left corner", "bottom right corner", "scaled")).toEqual([
      ["top left corner", "changed", 40], ["bottom right corner", "same", null], ["scaled", "changed", 40],
    ]);
  });

  it("says there was no look when there is nothing to compare with", () => {
    for (const name of ["another picture's id", "resized", "outside the screen", "another display", "nothing kept"]) {
      expect([name, cases[name]]).toEqual([name, { verdict: "no-look", share: null, shiftY: null }]);
    }
  });

  it("keeps one file for a display, readable by its owner only", () => {
    expect(cases.files).toHaveLength(1);
    expect(cases.mode).toBe(0o600);
    expect(cases.name).toBe(true);
  });

  it("prints one marked line, with the time the check added, also when the screen cannot be read", () => {
    expect(cases.line).toMatch(/^@@laterdog-click m1@@ \{"verdict":"same","share":0\.0,"shiftY":null,"ms":\d+\}\n$/);
    expect(cases["line without a screen"]).toMatch(/^@@laterdog-click m2@@ \{"verdict":"no-look","share":null,"shiftY":null,"ms":\d+\}\n$/);
  });

  it("gives up on a screen that does not answer, saying nothing", async () => {
    const started = Date.now();
    const out = await run(python, ["-I", join(root, "hangs.py"), join(root, "click.py"), join(root, "shm")], { timeout: 20_000 });
    expect(out).toEqual({ stdout: "", stderr: "" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe.skipIf(!python)("the check and the kept picture inside the shell command", { timeout: 60_000 }, () => {
  let root: string;

  const stub = (folder: string, name: string, script: string) => {
    writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(folder, name), 0o755);
  };

  beforeAll(() => { root = mkdtempSync(join(tmpdir(), "click-target-shell-")); });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  async function shell(command: string, stubs: Record<string, string> = {}) {
    const bin = mkdtempSync(join(root, "bin-"));
    for (const [name, script] of Object.entries(stubs)) stub(bin, name, script);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DISPLAY: ":4242" };
    return run("bash", ["-c", command], { env, timeout: 30_000 })
      .then((done) => ({ code: 0, stdout: done.stdout, stderr: done.stderr }), (error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  }

  const click = `${clickCheck("a1b2c3", 10, 20, "d4e5f6")}\nprintf clicked; echo oops >&2; exit 3`;

  it("adds its marked line ahead of the click's own output and touches nothing else", async () => {
    const out = await shell(click);
    expect(out).toMatchObject({ code: 3, stderr: "oops\n" });
    expect(out.stdout).toMatch(/^@@laterdog-click d4e5f6@@ \{"verdict":"no-look","share":null,"shiftY":null,"ms":\d+\}\nclicked$/);
  });

  it.each([["fails", "echo broken >&2; exit 1"], ["is not there", "exec /nonexistent/python3"]])("runs the click exactly as without it when python %s", async (_case, script) => {
    expect(await shell(click, { python3: script })).toEqual({ code: 3, stdout: "clicked", stderr: "oops\n" });
  });

  const picture = (scrot: string) => ({
    xdotool: 'echo "1024 768"',
    scrot,
    base64: `if [ "$1" = "-d" ]; then exec /usr/bin/base64 --decode; fi\n/usr/bin/base64 < "$2" | tr -d '\\n'`,
  });
  const takes = `for last; do :; done; printf %s '${JPEG}' | /usr/bin/base64 --decode > "$last"`;

  it("sends the picture and its status as before, whatever becomes of the raw screen", async () => {
    expect(await shell(keptShot("a1b2c3"), picture(takes))).toEqual({ code: 0, stdout: JPEG, stderr: "" });
    expect(await shell(keptShot("a1b2c3"), { ...picture(takes), python3: "echo broken >&2; exit 1" })).toEqual({ code: 0, stdout: JPEG, stderr: "" });
    expect(await shell(keptShot("a1b2c3"), picture("echo no screen >&2; exit 4"))).toEqual({ code: 4, stdout: "", stderr: "no screen\n" });
  });

  it("waits for the raw screen to be kept before the command ends", async () => {
    const marker = join(root, "kept");
    const out = await shell(`${keptShot("a1b2c3")}\n[ -e '${marker}' ] && printf ' kept'`, { ...picture(takes), python3: `sleep 0.3; : > '${marker}'` });
    expect(out).toEqual({ code: 0, stdout: `${JPEG} kept`, stderr: "" });
  });
});
