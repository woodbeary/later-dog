import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { desktopPoint, desktopTreeCommand, formatDesktopTree, parseDesktopTree, runDesktopTool } from "../../../../server/laterdog/desktop-tree.ts";
import { pictureSize, pointerTo, scaled, SCREENSHOT_COMMAND } from "../../../../server/laterdog/screen-scale.ts";

const IMAGE = process.env.IMAGE ?? "laterdog-desktop-proof";
const SECRET = "correct-horse-proof-secret";
const DOG = {
  HOME: "/home/dog", USER: "dog", LOGNAME: "dog", SHELL: "/bin/bash", LANG: "C.UTF-8", TZ: "UTC", DISPLAY: ":0",
  XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", NO_AT_BRIDGE: "1",
};
const PASSWORD_WINDOW = `import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
window = Gtk.Window(title="Sign in")
grid = Gtk.Grid()
label = Gtk.Label(label="Password")
entry = Gtk.Entry(visibility=False)
label.set_mnemonic_widget(entry)
grid.attach(label, 0, 0, 1, 1)
grid.attach(entry, 1, 0, 1, 1)
grid.attach(Gtk.Button(label="Continue"), 1, 1, 1, 1)
row = Gtk.Box()
grow = Gtk.Button(label="Add a row")
def added(clicked):
    extra = Gtk.Button(label="Added first")
    row.pack_start(extra, False, False, 0)
    row.reorder_child(extra, 0)
    extra.show()
grow.connect("clicked", added)
row.pack_start(grow, False, False, 0)
grid.attach(row, 1, 2, 1, 1)
entry.connect("changed", lambda changed: open("/tmp/typed", "w").write(changed.get_text()))
window.add(grid)
window.show_all()
entry.grab_focus()
Gtk.main()
`;

const docker = (args, options = {}) => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });
const quote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
const isolated = (command) => `exec env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" PATH=/usr/local/bin:/usr/bin:/bin DISPLAY="$DISPLAY" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" /bin/bash -c ${quote(command)}`;
const asDog = (name, command) => docker(["exec", "-u", "1000:1000", "-w", "/home/dog", ...Object.entries(DOG).flatMap(([key, value]) => ["-e", `${key}=${value}`]), name, "bash", "-lc", command]);
const asRoot = (name, command) => docker(["exec", name, "bash", "-c", command], { stdio: ["ignore", "pipe", "inherit"] });
const execIn = (name) => async (command) => {
  try {
    return { ok: true, exitCode: 0, stdout: asDog(name, isolated(command)), stderr: "" };
  } catch (error) {
    return { ok: false, exitCode: error.status ?? null, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
};
const start = (name, command) => asDog(name, isolated(`setsid -f ${command} >/dev/null 2>&1 </dev/null`));
const running = (name, pattern) => asRoot(name, `pgrep -af ${quote(`[${pattern[0]}]${pattern.slice(1)}`)} || true`).trim();

async function until(words, check, seconds = 40) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try {
      const found = await check();
      if (found) return found;
    } catch (error) {
      if (Date.now() > end) throw error;
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${words}`);
    await pause(500);
  }
}

async function boot(name, env) {
  docker(["rm", "-f", name], { stdio: "ignore" });
  docker(["run", "-d", "--name", name, ...env.flatMap((entry) => ["-e", entry]), IMAGE]);
  await until("the desktop", () => asDog(name, "xdotool search --class xfce4-panel | head -1; xdotool search --class xfdesktop | head -1").trim().split("\n").length === 2);
  await pause(2000);
}

const read = async (name, app) => {
  const started = Date.now();
  const raw = await execIn(name)(desktopTreeCommand(app));
  const answer = parseDesktopTree(raw.stdout);
  return { ...answer, ms: Date.now() - started, raw: raw.stdout };
};

const find = (answer, role, label) => answer.observation?.nodes.find((entry) => entry.role === role && entry.name === label);

async function click(name, answer, entry) {
  assert.ok(!entry.covered, `${entry.role} ${entry.name} is marked covered`);
  const point = desktopPoint(entry, answer.observation.screen);
  assert.ok(point, `no point for ${entry.role} ${entry.name}`);
  console.log(`click ${entry.role} "${entry.name}" at the reported ${point.x},${point.y}`);
  asDog(name, isolated(scaled(`${pointerTo(point.x, point.y)} && xdotool click 1`)));
  await pause(1500);
}

async function report(name, title, app) {
  const answer = await read(name, app);
  assert.ok(answer.observation, answer.unavailable);
  const text = formatDesktopTree(answer.observation);
  console.log(`\n--- ${title}: ${answer.observation.nodes.length} nodes, ${text.length} characters (about ${Math.ceil(text.length / 4)} tokens), ${answer.ms} ms ---\n${text}`);
  return answer;
}

if (!process.env.IMAGE) docker(["build", "-t", IMAGE, fileURLToPath(new URL("../container", import.meta.url))], { stdio: "inherit" });

await boot("ld-on", ["LATERDOG_DESKTOP_TREE=true"]);
const busWords = running("ld-on", "at-spi");
console.log(`switch on, accessibility processes:\n${busWords}`);
assert.match(busWords, /at-spi-bus-launcher/);

asDog("ld-on", "touch /home/dog/proof-notes.txt");
start("ld-on", "thunar /home/dog");
await until("the file manager", async () => find(await read("ld-on"), "menu", "File"));
await pause(1500);
const files = await report("ld-on", "file manager");
for (const label of ["File", "Edit", "View", "Go", "Help"]) assert.ok(find(files, "menu", label), `file manager menu ${label}`);
const system = files.observation.nodes.find((entry) => entry.name === "File System" && entry.role !== "frame");
assert.ok(system, "the sidebar names File System");
const titleBefore = asDog("ld-on", "xdotool getactivewindow getwindowname").trim();
await click("ld-on", files, system);
const titleAfter = asDog("ld-on", "xdotool getactivewindow getwindowname").trim();
console.log(`window title: ${JSON.stringify(titleBefore)} -> ${JSON.stringify(titleAfter)}`);
assert.notEqual(titleAfter, titleBefore);
const again = await read("ld-on");
assert.notEqual(again.observation.hash, files.observation.hash);
const [first, second] = [await read("ld-on"), await read("ld-on")];
assert.deepEqual(second.observation.nodes.map((entry) => entry.id), first.observation.nodes.map((entry) => entry.id));
console.log(`same ids on a re-read, same hash: ${first.observation.hash === second.observation.hash}`);

await click("ld-on", again, find(again, "button", "Home"));
const icons = await read("ld-on");
assert.ok(!icons.raw.includes("proof-notes.txt"), "the icon view is expected not to name its files");
asDog("ld-on", "xdotool key ctrl+2");
await pause(1500);
const listed = await report("ld-on", "file manager in list view");
assert.ok(listed.observation.nodes.some((entry) => entry.name === "proof-notes.txt"), "the list view names its files");

start("ld-on", "xfce4-terminal --maximize");
await until("the terminal", async () => (await read("ld-on")).observation?.nodes.some((entry) => entry.role === "terminal"));
await pause(1500);
const terminal = await report("ld-on", "terminal");
for (const label of ["File", "Edit", "View", "Terminal", "Tabs", "Help"]) assert.ok(find(terminal, "menu", label), `terminal menu ${label}`);
await click("ld-on", terminal, find(terminal, "menu", "Help"));
const menu = await report("ld-on", "terminal with Help open");
const about = menu.observation.nodes.find((entry) => entry.role.endsWith("menu item") && entry.name === "About");
assert.ok(about, "Help opened");
await click("ld-on", menu, about);
const close = await until("the About window", async () => {
  const answer = await read("ld-on");
  return find(answer, "button", "Close") && answer;
});
await pause(1000);
const dialog = await report("ld-on", "the terminal under its About window");
assert.ok(dialog.observation.nodes.find((entry) => entry.role === "terminal").covered, "the terminal under the dialog has no point");
assert.ok(!find(dialog, "button", "Close").covered, "the dialog's own button keeps its point");
await click("ld-on", dialog, find(dialog, "button", "Close") ?? find(close, "button", "Close"));
const cleared = await read("ld-on");
assert.ok(!cleared.observation.nodes.find((entry) => entry.role === "terminal").covered, "the terminal has its point again");

const shot = asDog("ld-on", isolated(SCREENSHOT_COMMAND)).trim();
const [wide, high] = pictureSize(shot).split("x").map(Number);
console.log(`\nscreenshot ${wide}x${high}: about ${Math.round((wide * high) / 750)} tokens (width x height / 750)`);

const behind = await report("ld-on", "the file manager behind the terminal", "thunar");
assert.ok(behind.observation.nodes.length > 0 && behind.observation.nodes.every((entry) => entry.covered), "nothing behind the terminal has a point");
const tool = await runDesktopTool(execIn("ld-on"), "desktop_read", {}, new AbortController().signal);
assert.match(tool.content[0].text, /Terminal/);

asRoot("ld-on", "apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends gir1.2-gtk-3.0 >/dev/null");
docker(["exec", "-i", "-u", "1000:1000", "ld-on", "bash", "-c", "cat > /tmp/sign-in.py"], { input: PASSWORD_WINDOW });
start("ld-on", "python3 /tmp/sign-in.py");
await until("the sign-in window", async () => (await read("ld-on")).observation?.nodes.some((entry) => entry.role === "password text"));
asDog("ld-on", `xdotool type --delay 20 ${SECRET}`);
await pause(1000);
const signIn = await report("ld-on", "a password field with text in it");
assert.ok(find(signIn, "button", "Continue"));
assert.equal(asDog("ld-on", "cat /tmp/typed"), SECRET, "the field holds the password");
assert.ok(!signIn.raw.includes(SECRET) && !signIn.raw.includes("correct-horse"), "the password text must not be read");
console.log("the typed password is not in the reader's answer");

const kept = find(signIn, "button", "Continue").id;
await click("ld-on", signIn, find(signIn, "button", "Add a row"));
const grown = await read("ld-on");
assert.ok(find(grown, "button", "Added first"), "a control was added ahead of the others");
assert.equal(find(grown, "button", "Add a row").id, find(signIn, "button", "Add a row").id, "the pushed control keeps its id");
assert.equal(find(grown, "button", "Continue").id, kept, "another control keeps its id");
console.log("ids held when a control was added ahead of another");

await boot("ld-off", []);
start("ld-off", "thunar /home/dog");
start("ld-off", "xfce4-terminal");
await pause(5000);
const off = await read("ld-off");
console.log(`\nswitch off: ${off.unavailable}; accessibility processes: ${running("ld-off", "at-spi") || "none"}`);
assert.match(off.unavailable, /is off/);
assert.equal(running("ld-off", "at-spi"), "");
assert.match(asDog("ld-off", "tr '\\0' '\\n' < /proc/$(pgrep -x xfce4-panel | head -1)/environ"), /^NO_AT_BRIDGE=1$/m);
assert.equal(asDog("ld-off", "printf %s \"$NO_AT_BRIDGE\""), "1");
assert.equal(asDog("ld-on", "printf %s \"${NO_AT_BRIDGE:-unset}\""), "unset");
console.log("PROOF: PASS");
