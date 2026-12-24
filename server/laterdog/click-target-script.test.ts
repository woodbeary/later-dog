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

const CLOSED_WINDOW = String.raw`
import ctypes, importlib.util, os, sys

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)
handlers = [None]

class Call:
    def __init__(self, run):
        self.run = run
    def __call__(self, *arguments):
        return self.run(*arguments)

def refused_by_the_server(*arguments):
    if handlers[-1] is None:
        os._exit(1)
    return 0

class Library:
    def __init__(self):
        for name in ("XOpenDisplay", "XDefaultScreen", "XRootWindow"):
            setattr(self, name, Call(lambda *arguments: 1))
        self.XSetErrorHandler = Call(handlers.append)
        self.XTranslateCoordinates = Call(refused_by_the_server)
        self.XGetGeometry = Call(refused_by_the_server)

ctypes.CDLL = lambda name: Library()
print(click.covers(7, 10, 10), handlers[-1])
`;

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
FRONT = {"id": None}
COVERS = {"yes": False, "asked": []}
click.front = lambda: FRONT["id"]

def covers(window, across, down):
    COVERS["asked"].append([window, across, down])
    if COVERS["yes"] is None:
        raise OSError("gone")
    return COVERS["yes"]

click.covers = covers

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
    click.keep(kept, "front")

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
    "as big as a digit": seen(PAGE, painted(PAGE, 310, 290, 20, 20, 255)),
    "wider than a digit": seen(PAGE, painted(PAGE, 310, 290, 21, 20, 255)),
    "taller than a digit": seen(PAGE, painted(PAGE, 310, 290, 20, 21, 255)),
    "another label": seen(PAGE, button(BLANK, 288, 284, seed=2)),
    "moved down": seen(PAGE, button(BLANK, 288, 324)),
    "moved up": seen(PAGE, button(BLANK, 288, 164)),
    "moved the whole reach": seen(PAGE, button(BLANK, 288, 484)),
    "moved past the reach": seen(PAGE, button(BLANK, 288, 485)),
    "covered": seen(PAGE, painted(PAGE, 200, 200, 300, 200, 90)),
    "nearer of two": seen(PAGE, button(button(BLANK, 288, 348), 288, 188)),
    "a blank target is not searched for": seen(BLANK, painted(BLANK, 300, 288, 30, 24)),
    "a single rule is not searched for": seen(painted(BLANK, 0, 299, WIDE, 1), painted(BLANK, 0, 340, WIDE, 1)),
    "top left corner": seen(button(BLANK, 0, 0), button(BLANK, 0, 40), 0, 0),
    "bottom right corner": seen(button(BLANK, 576, 568), button(BLANK, 576, 568), 639, 599),
}

busy = painted(PAGE, 300, 290, 16, 16, 99)
look(PAGE, busy)
cases["restless"] = judge(painted(PAGE, 300, 290, 16, 16, 150))
cases["changed beside something restless"] = judge(painted(painted(PAGE, 300, 290, 16, 16, 150), 338, 286, 14, 28, 40))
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
cases["name"] = os.path.basename(click.kept_path()) == "laterdog-click-%d" % os.getuid()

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
click.x_screen = x_screen

def clock(frame, x, y, wide, high):
    look(painted(frame, x, y, wide, high, 120))
    return judge(painted(frame, x, y, wide, high, 250), x + wide // 2, y + high // 2)

cases["clock: one digit anywhere"] = clock(PAGE, 320, 300, 7, 10)
cases["clock: rolls over in the top bar"] = clock(BLANK, 560, 8, 40, 10)
cases["clock: rolls over in the bottom bar"] = clock(BLANK, 560, 582, 40, 10)
cases["clock: as wide as the rule allows"] = clock(BLANK, 560, 8, 48, 16)
cases["clock: too wide for the bar"] = clock(BLANK, 560, 8, 49, 10)
cases["clock: too tall for the bar"] = clock(BLANK, 560, 8, 40, 17)
cases["clock: the same text away from the bars"] = clock(BLANK, 300, 300, 40, 10)

def raised(front, over, now=PAGE):
    FRONT["id"] = "41"
    look(PAGE)
    FRONT["id"], COVERS["yes"], COVERS["asked"] = front, over, []
    return {**judge(now), "asked": COVERS["asked"]}

cases["window: came to the front over the point"] = raised("42", True)
cases["window: came to the front elsewhere"] = raised("42", False)
cases["window: the same one as before"] = raised("41", True)
cases["window: cannot be asked about"] = raised("42", None, button(BLANK, 288, 284, seed=2))

FRONT["id"] = "41"

def keys(now, size=SIZE):
    screen["size"], screen["frames"] = size, [now]
    return click.check("aa")

look(PAGE)
cases["keys: untouched"] = keys(PAGE)
cases["keys: a caret blinks"] = keys(painted(PAGE, 320, 290, 2, 20, 255))
cases["keys: a clock ticks"] = keys(painted(PAGE, 590, 8, 40, 10, 250))
cases["keys: a dialog appears"] = keys(painted(PAGE, 150, 200, 300, 180, 90))
cases["keys: resized"] = keys(bytes(WIDE * 4 * 500), size=(WIDE, 500, WIDE * 4))
FRONT["id"] = "42"
cases["keys: another window is in front"] = keys(PAGE)
FRONT["id"] = None
cases["keys: no window to compare"] = keys(PAGE)
FRONT["id"] = "41"
look(PAGE, painted(PAGE, 0, 100, 300, 300, 33))
cases["keys: an animation that was already moving"] = keys(painted(PAGE, 0, 100, 300, 300, 77))
cases["keys: a dialog beside that animation"] = keys(painted(painted(PAGE, 0, 100, 300, 300, 77), 340, 100, 280, 300, 90))

def exit_code(arguments):
    import io
    held, sys.stdout = sys.stdout, io.StringIO()
    try:
        return click.main(arguments)
    finally:
        sys.stdout = held

def guarded(before, now, point=("320", "300"), during=None):
    look(before)
    screen["frames"] = [now]
    if during:
        click.x_screen = during
    import io
    held, sys.stdout = sys.stdout, io.StringIO()
    try:
        code = click.main(["guard", "bb", "aa", "", "m3", *point])
        said = sys.stdout.getvalue()
    finally:
        sys.stdout = held
        click.x_screen = x_screen
    with open(click.kept_path(), "rb") as source:
        kept = json.loads(source.readline())["picture"]
    return {"code": code, "verdict": json.loads(said.split("@@ ", 1)[1])["verdict"], "kept": kept}

OTHER = button(BLANK, 288, 284, seed=2)
DIALOG = painted(PAGE, 150, 200, 300, 180, 90)
cases["guard: the target changed"] = guarded(PAGE, OTHER)
cases["guard: the target is the same"] = guarded(PAGE, PAGE)
cases["guard: a caret blinks"] = guarded(PAGE, painted(PAGE, 320, 290, 2, 20, 255))
cases["guard: a clock ticks"] = guarded(PAGE, painted(PAGE, 320, 290, 7, 10, 255))
look(PAGE, painted(PAGE, 300, 290, 16, 16, 99))
screen["frames"] = [painted(PAGE, 300, 290, 16, 16, 150)]
cases["guard: an animation"] = {"code": exit_code(["guard", "bb", "aa", "", "m4", "320", "300"])}
cases["guard: a dialog before typing"] = guarded(PAGE, DIALOG, point=())
cases["guard: a clock before typing"] = guarded(PAGE, painted(PAGE, 590, 8, 40, 10, 250), point=())
cases["guard: the screen cannot be read"] = guarded(PAGE, OTHER, during=broken)

def one_grab():
    served = {"count": 0}
    def x_screen_once():
        served["count"] += 1
        if served["count"] > 1:
            raise OSError("gone")
        return SIZE, lambda: OTHER
    return x_screen_once

cases["guard: refused though the new picture cannot be kept"] = guarded(PAGE, OTHER, during=one_grab())
for name in os.listdir(FOLDER):
    os.remove(os.path.join(FOLDER, name))
screen["frames"] = [OTHER]
cases["guard: nothing kept"] = {"code": exit_code(["guard", "bb", "aa", "", "m5", "320", "300"])}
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

const HANGS_GUARDED = String.raw`
import importlib.util, sys, time

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)

click.FOLDER = sys.argv[2]
click.LIMIT = 0.3
click.front = lambda: None
size = (640, 600, 2560)
click.x_screen = lambda: (size, lambda: bytes(640 * 600 * 4))
click.keep("aa")
changed = bytes([9]) * (640 * 600 * 4)
if sys.argv[3] == "while judging":
    click.x_screen = lambda: time.sleep(30)
else:
    click.x_screen = lambda: (size, lambda: changed)
    click.keep = lambda *picture: time.sleep(30)
sys.exit(click.main(["guard", "bb", "aa", "", "m1", "1", "1"]))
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
    writeFileSync(join(root, "closed.py"), CLOSED_WINDOW);
    writeFileSync(join(root, "hangs.py"), HANGS);
    writeFileSync(join(root, "hangs-guarded.py"), HANGS_GUARDED);
    cases = JSON.parse((await run(python, ["-I", join(root, "cases.py"), join(root, "click.py"), join(root, "shm")], { timeout: 60_000 })).stdout);
  }, 90_000);
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const verdicts = (...names: string[]) => names.map((name) => [name, cases[name]!.verdict, cases[name]!.shiftY]);

  it("takes an untouched target for the same, and a blinking caret for a caret", () => {
    expect(cases.same).toEqual({ verdict: "same", share: 0, shiftY: null });
    expect(cases["changed elsewhere"]).toEqual({ verdict: "same", share: 0, shiftY: null });
    expect(cases.caret).toEqual({ verdict: "caret", share: 0.0195, shiftY: null });
    expect(cases["wider than a caret"]!.verdict).toBe("tick");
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

  it("keeps one file for its user, readable by its owner only", () => {
    expect(cases.files).toHaveLength(1);
    expect(cases.mode).toBe(0o600);
    expect(cases.name).toBe(true);
  });

  it("prints one marked line, with the time the check added, also when the screen cannot be read", () => {
    expect(cases.line).toMatch(/^@@laterdog-click m1@@ \{"verdict":"same","share":0\.0,"shiftY":null,"ms":\d+\}\n$/);
    expect(cases["line without a screen"]).toMatch(/^@@laterdog-click m2@@ \{"verdict":"no-look","share":null,"shiftY":null,"ms":\d+\}\n$/);
  });

  it("takes a clock or a counter tick under the click for a tick, and only a bar clock that is bigger", () => {
    expect(verdicts("as big as a digit", "wider than a digit", "taller than a digit").map(([, verdict]) => verdict)).toEqual(["tick", "changed", "changed"]);
    expect(verdicts("clock: one digit anywhere", "clock: rolls over in the top bar", "clock: rolls over in the bottom bar", "clock: as wide as the rule allows").map(([, verdict]) => verdict))
      .toEqual(["tick", "tick", "tick", "tick"]);
    expect(verdicts("clock: too wide for the bar", "clock: too tall for the bar", "clock: the same text away from the bars").map(([, verdict]) => verdict))
      .toEqual(["changed", "changed", "changed"]);
  });

  it("judges the whole screen for keys, leaving out carets, clocks and what was already moving", () => {
    const seen = (name: string) => cases[`keys: ${name}`] as unknown as { verdict: string; share: number | null; window: boolean };
    expect(seen("untouched")).toEqual({ verdict: "same", share: 0, window: false });
    expect(seen("a caret blinks")).toMatchObject({ verdict: "caret", window: false });
    expect(seen("a clock ticks")).toMatchObject({ verdict: "small", window: false });
    expect(seen("a clock ticks").share).toBeLessThan(0.05);
    expect(seen("a dialog appears")).toMatchObject({ verdict: "changed", window: false });
    expect(seen("another window is in front")).toEqual({ verdict: "changed", share: 0, window: true });
    expect(seen("no window to compare")).toMatchObject({ verdict: "same", window: false });
    expect(seen("an animation that was already moving")).toMatchObject({ verdict: "restless", window: false });
    expect(seen("a dialog beside that animation")).toMatchObject({ verdict: "changed", window: false });
    expect(seen("resized")).toEqual({ verdict: "no-look", share: null, window: false });
  });

  it("refuses with its own exit code only when the target changed, and keeps the screen it refused on", () => {
    expect(cases["guard: the target changed"]).toEqual({ code: 3, verdict: "changed", kept: "bb" });
    expect(cases["guard: a dialog before typing"]).toEqual({ code: 3, verdict: "changed", kept: "bb" });
    expect(cases["guard: refused though the new picture cannot be kept"]).toEqual({ code: 3, verdict: "changed", kept: "aa" });
    for (const [name, verdict] of [["the target is the same", "same"], ["a caret blinks", "caret"], ["a clock ticks", "tick"]]) {
      expect([name, cases[`guard: ${name}`]]).toEqual([name, { code: 0, verdict, kept: "aa" }]);
    }
    expect(cases["guard: a clock before typing"]).toEqual({ code: 0, verdict: "small", kept: "aa" });
    expect(cases["guard: an animation"]).toEqual({ code: 0 });
  });

  it("calls the point changed when another window came to the front over it, however it looks", () => {
    expect(cases["window: came to the front over the point"]).toEqual({ verdict: "changed", share: 0, shiftY: null, window: true, asked: [[42, 320, 300]] });
    expect(cases["window: came to the front elsewhere"]).toEqual({ verdict: "same", share: 0, shiftY: null, asked: [[42, 320, 300]] });
    expect(cases["window: the same one as before"]).toEqual({ verdict: "same", share: 0, shiftY: null, asked: [] });
    expect(cases["window: cannot be asked about"]).toMatchObject({ verdict: "changed", shiftY: null });
    expect(cases["window: cannot be asked about"]).not.toHaveProperty("window");
  });

  it("survives the window in front closing while it is being placed", async () => {
    expect(await run(python, ["-I", join(root, "closed.py"), join(root, "click.py")])).toEqual({ stdout: "False None\n", stderr: "" });
  });

  it("lets the input through when it cannot judge", () => {
    expect(cases["guard: the screen cannot be read"]).toEqual({ code: 0, verdict: "no-look", kept: "aa" });
    expect(cases["guard: nothing kept"]).toEqual({ code: 0 });
  });

  it("lets the input through when judging hangs, and still refuses when only keeping the new screen hangs", async () => {
    const ran = (when: string) => run(python, ["-I", join(root, "hangs-guarded.py"), join(root, "click.py"), join(root, "shm"), when], { timeout: 20_000 })
      .then(() => 0, (error: { code: number }) => error.code);
    expect(await ran("while judging")).toBe(0);
    expect(await ran("while keeping")).toBe(3);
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
