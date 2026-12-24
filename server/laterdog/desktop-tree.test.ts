import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cloudComputerRpc, type CloudComputerResult } from "../cloud-computer-tools.ts";
import type { AppConfig } from "../config.ts";
import { computerPrompt } from "../system-prompt.ts";
import {
  DESKTOP_COVERED_NOTE, DESKTOP_FIRST_PROMPT, DESKTOP_NO_STRUCTURE, DESKTOP_TOOLS, DESKTOP_TREE_MAX_CHARS, DESKTOP_TREE_MAX_NODES, DESKTOP_TREE_READER, desktopPoint, desktopTreeCommand,
  formatDesktopTree, parseDesktopTree, runDesktopTool, type DesktopNode, type DesktopObservation,
} from "./desktop-tree.ts";
import type { ExecResult, RemoteExec } from "./page-tools.ts";

const node = (over: Partial<DesktopNode> = {}): DesktopNode => ({ id: "0123abcd", depth: 1, role: "push button", name: "Home", states: [], bounds: [100, 50, 40, 20], ...over });
const observed = (over: Partial<DesktopObservation> = {}): DesktopObservation => ({
  screen: [1280, 800], app: "Thunar", others: [{ app: "xfce4-terminal", windows: ["Terminal"] }],
  nodes: [node({ depth: 0, role: "frame", name: "dog - File Manager", bounds: [0, 0, 640, 480] }), node()], truncated: false, hash: "f00d", ...over,
});
const wire = (over: Record<string, unknown> = {}) => `${JSON.stringify({ version: 1, ...observed(), ...over })}\n`;
const replying = (result: Partial<ExecResult>): { exec: RemoteExec; commands: string[] } => {
  const commands: string[] = [];
  return { commands, exec: async (command) => { commands.push(command); return { ok: true, exitCode: 0, stdout: "", stderr: "", ...result }; } };
};
const textOf = async (exec: RemoteExec, args: Record<string, unknown> = {}) => (await runDesktopTool(exec, "desktop_read", args, new AbortController().signal)).content[0]!.text;

describe("parsing what the reader says", () => {
  it("reads an observation, after any noise the apps printed", () => {
    expect(parseDesktopTree(`Gtk-WARNING: something\n${wire()}`).observation).toEqual(observed());
  });

  it("calls a missing, switched-off, stuck or broken reader unavailable", () => {
    for (const [stdout, words] of [
      ['{"error":"no-reader"}', "no desktop reader"],
      ['{"error":"off"}', "is off"],
      ['{"error":"timeout"}', "did not answer in time"],
      ['{"error":"constructor"}', "could not run"],
      ["Traceback (most recent call last):", "could not run"],
      ['{"version":2}', "could not run"],
      ["", "could not run"],
    ] as const) {
      expect(parseDesktopTree(stdout).unavailable, stdout).toContain(words);
    }
  });

  it("drops nodes it cannot trust and keeps the list, names and states bounded", () => {
    const many = Array.from({ length: DESKTOP_TREE_MAX_NODES + 50 }, () => node());
    const read = parseDesktopTree(wire({ nodes: many })).observation!;
    expect(read.nodes).toHaveLength(DESKTOP_TREE_MAX_NODES);
    expect(read.truncated).toBe(true);
    const odd = parseDesktopTree(wire({ nodes: [
      null, node({ id: "../etc" }), node({ bounds: [0, 0, 0, 5] }), { ...node(), bounds: [1, 2, 3] },
      node({ name: `a\nb${"x".repeat(500)}`, role: "", states: Array.from({ length: 30 }, () => "focused") }),
    ] })).observation!;
    expect(odd.nodes).toHaveLength(1);
    expect(odd.nodes[0]!.name).toMatch(/^a b/);
    expect(odd.nodes[0]!.name).toHaveLength(80);
    expect(odd.nodes[0]!.role).toBe("unknown");
    expect(odd.nodes[0]!.states.length).toBeLessThanOrEqual(7);
  });
});

describe("saying it to a model", () => {
  it("gives each control's centre in screenshot coordinates, which a click turns back into the screen point", () => {
    const point = desktopPoint(node(), [1280, 800])!;
    expect(point).toEqual({ x: 96, y: 48 });
    expect([Math.floor((point.x * 100) / 80), Math.floor((point.y * 100) / 80)]).toEqual([120, 60]);
    expect(desktopPoint(node(), [1280, 800], true)).toEqual({ x: 120, y: 60 });
    expect(desktopPoint(node(), [1024, 768])).toEqual({ x: 120, y: 60 });
    expect(desktopPoint(node({ bounds: [-100, 0, 20, 20] }), [1280, 800])).toBeNull();
    expect(desktopPoint(node({ bounds: [1270, 0, 40, 20] }), [1280, 800])).toBeNull();
  });

  it("lists role, name, state and point, then the other apps", () => {
    const text = formatDesktopTree(observed({ nodes: [
      node({ depth: 0, role: "frame", name: "Files", bounds: [0, 0, 640, 480] }), node({ states: ["focused", "disabled"] }),
    ] }));
    expect(text).toBe([
      "Thunar (each point is a control's centre in screenshot coordinates)",
      'frame "Files" 256,192',
      '  push button "Home" 96,48 [focused, disabled]',
      'Other open apps, readable with app: xfce4-terminal ("Terminal")',
    ].join("\n"));
  });

  it("gives no point for a control another window covers, and says why", () => {
    const read = parseDesktopTree(wire({ nodes: [
      node({ depth: 0, role: "frame", name: "Files", bounds: [0, 0, 640, 480] }), node({ covered: true }), node({ name: "Up", bounds: [200, 50, 40, 20] }),
    ] })).observation!;
    const lines = formatDesktopTree(read).split("\n");
    expect(lines).toContain('  push button "Home" [covered]');
    expect(lines).toContain('  push button "Up" 176,48');
    expect(lines).toContain(DESKTOP_COVERED_NOTE);
    expect(formatDesktopTree(observed())).not.toContain("covered");
  });

  it("says to take a screenshot when there is only a window, or nothing", () => {
    expect(formatDesktopTree(observed({ nodes: [], app: null, others: [] }))).toBe(DESKTOP_NO_STRUCTURE);
    expect(formatDesktopTree(observed({ nodes: [node({ depth: 0, role: "frame" })] }))).toContain(DESKTOP_NO_STRUCTURE);
  });

  it("stays within its size and says it was cut", () => {
    const nodes = Array.from({ length: DESKTOP_TREE_MAX_NODES }, (_, at) => node({ name: `${at} ${"long name ".repeat(7)}`.slice(0, 80) }));
    const text = formatDesktopTree(observed({ nodes }));
    expect(text.length).toBeLessThanOrEqual(DESKTOP_TREE_MAX_CHARS);
    expect(text).toContain("cut short");
  });
});

describe("the desktop_read tool", () => {
  it("runs the image's reader and formats its answer", async () => {
    const { exec, commands } = replying({ stdout: wire() });
    expect(await textOf(exec, { app: "Thunar'; rm -rf /" })).toContain('push button "Home" 96,48');
    expect(commands[0]).toContain(DESKTOP_TREE_READER);
    expect(commands[0]).not.toContain("rm -rf");
    expect(commands[0]).toContain('then /usr/bin/python3 -I "$f"');
    const passed = /python3 -I "\$f" '([A-Za-z0-9+/=]+)'/.exec(commands[0]!)![1]!;
    expect(JSON.parse(Buffer.from(passed, "base64").toString())).toEqual({ app: "Thunar'; rm -rf /" });
  });

  it("falls back to a screenshot on an old image, a failed run or nothing to read", async () => {
    const command = desktopTreeCommand().replace(DESKTOP_TREE_READER, "/nonexistent/laterdog/desktop-tree.py");
    expect(command).not.toContain(DESKTOP_TREE_READER);
    const old = spawnSync("bash", ["-c", command], { encoding: "utf8" });
    expect(parseDesktopTree(old.stdout).unavailable).toContain("no desktop reader");
    expect(await textOf(replying({ stdout: old.stdout }).exec)).toBe(`${DESKTOP_NO_STRUCTURE} (this computer's image has no desktop reader)`);
    expect(await textOf(replying({ ok: false, exitCode: 1, stderr: "The computer is asleep." }).exec)).toBe(`${DESKTOP_NO_STRUCTURE} (The computer is asleep.)`);
  });

  it("is one read-only tool, and refuses any other name", async () => {
    expect(DESKTOP_TOOLS.map((tool) => tool.name)).toEqual(["desktop_read"]);
    const { exec, commands } = replying({});
    expect((await runDesktopTool(exec, "desktop_click", {}, new AbortController().signal)).isError).toBe(true);
    expect(commands).toEqual([]);
  });
});

function computer(features: AppConfig["features"], { held = false, stdout = wire(), threadId = "desk-1" } = {}) {
  const sent: string[] = [];
  const rpc = async (method: string, params: Record<string, unknown> = {}) => await cloudComputerRpc({ method, params }, {
    cfg: { features } as AppConfig,
    boxId: () => "bx_23456789",
    signal: new AbortController().signal,
    gate: async () => held ? { held: true, blockedReason: "They have the controls." } : { held: false },
    assertActive: () => {},
    chat: { threadId, botId: "dog-1" },
    screen: async (command) => { sent.push(command); return { ok: true, exitCode: 0, stdout, stderr: "" }; },
  });
  const listed = async () => (await rpc("tools/list") as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
  const call = async (name: string, args: Record<string, unknown> = {}) => await rpc("tools/call", { name, arguments: args }) as CloudComputerResult;
  return { sent, listed, call };
}

describe("desktop_read in a conversation", () => {
  it.each<[string, AppConfig["features"]]>([["left unsaid", {}], ["set to false", { desktopTools: false }], ["set to anything but true", { desktopTools: "true" as unknown as boolean }]])(
    "is neither offered nor run with the switch %s", async (_name, features) => {
      const off = computer(features);
      expect(await off.listed()).not.toContain("desktop_read");
      const reply = await off.call("desktop_read");
      expect(reply).toEqual({ isError: true, content: [{ type: "text", text: "Unknown cloud computer tool. Use one of the advertised computer tools." }] });
      expect(off.sent).toEqual([]);
    });

  it("is offered beside the other tools and reads with one command once the switch is true", async () => {
    const on = computer({ desktopTools: true, clickWatch: false });
    const off = computer({ clickWatch: false });
    expect(await on.listed()).toEqual([...await off.listed(), "desktop_read"]);
    const reply = await on.call("desktop_read", { app: "Thunar" });
    expect(on.sent).toEqual([desktopTreeCommand("Thunar")]);
    expect(reply).toEqual({ content: [{ type: "text", text: formatDesktopTree(observed()) }] });
    expect((await on.call("desktop_read", { app: 5 })).isError).toBe(true);
    expect(on.sent).toHaveLength(1);
  });

  it("does not read while the person has the controls", async () => {
    const held = computer({ desktopTools: true }, { held: true });
    expect(await held.call("desktop_read")).toEqual({ isError: true, content: [{ type: "text", text: "They have the controls." }] });
    expect(held.sent).toEqual([]);
  });

  it("counts as the dog's look while the click guard is on, unless it showed nothing", async () => {
    const features = { desktopTools: true, clickGuard: true, settledInputs: false };
    const read = computer(features, { threadId: "desk-look" });
    await read.call("desktop_read");
    const kept = /python3 -I - keep ([0-9a-f]+) /.exec(read.sent[0]!)![1]!;
    expect(read.sent[0]).toContain(desktopTreeCommand());
    await read.call("click", { x: 96, y: 48 });
    expect(read.sent[1]).toMatch(new RegExp(`python3 -I - guard [0-9a-f]+ ${kept} "\\$ld_t" [0-9a-f]+ 96 48 `));

    const nothing = computer(features, { threadId: "desk-nothing", stdout: '{"error":"off"}\n' });
    expect((await nothing.call("desktop_read")).content).toEqual([{ type: "text", text: `${DESKTOP_NO_STRUCTURE} (desktop reading is off on this computer)` }]);
    await nothing.call("click", { x: 96, y: 48 });
    expect(nothing.sent[1]).not.toContain("laterdog-refused");
  });

  it("is named to a dog on a cloud computer only when it is there", () => {
    expect(computerPrompt("box", { desktopTools: true })).toContain(DESKTOP_FIRST_PROMPT);
    expect(computerPrompt("box", { desktopTools: false })).toBe(computerPrompt("box"));
    expect(computerPrompt("local", { desktopTools: true })).toBe(computerPrompt("local"));
  });
});

const READER = fileURLToPath(new URL("../../deploy/laterdog/computers/container/desktop-tree.py", import.meta.url));
const python = (spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout ?? "").trim();

const FAKES = String.raw`
import importlib.util, json, sys, time, types
sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location("tree", sys.argv[1])
tree = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tree)

ON = ("VISIBLE", "SHOWING", "SENSITIVE")

class Node:
    def __init__(self, role, name="", children=(), states=ON, bounds=(10, 10, 100, 20), description="", label=None, path=None, pid=7):
        self.role, self.name, self.kids, self.states, self.bounds, self.description, self.label, self.path, self.pid = role, name, list(children), set(states), bounds, description, label, path, pid
    def get_child_count(self): return len(self.kids)
    def get_child_at_index(self, index): return self.kids[index]
    def get_name(self): return self.name
    def get_description(self): return self.description
    def get_role_name(self): return self.role
    def get_process_id(self): return self.pid
    def get_state_set(self): return types.SimpleNamespace(contains=lambda state: state in self.states)
    def get_component_iface(self): return self if self.bounds else None
    def get_relation_set(self):
        if self.label is None: return []
        return [types.SimpleNamespace(get_relation_type=lambda: "labelled-by", get_n_targets=lambda: 1, get_target=lambda i: Node("label", self.label))]

def atspi(*apps):
    states = types.SimpleNamespace(**{name: name for name in ("VISIBLE", "SHOWING", "SENSITIVE", "ACTIVE", "FOCUSED", "CHECKED", "SELECTED", "EXPANDED", "PRESSED", "EDITABLE")})
    extents = lambda component, coord: types.SimpleNamespace(x=component.bounds[0], y=component.bounds[1], width=component.bounds[2], height=component.bounds[3])
    return types.SimpleNamespace(StateType=states, RelationType=types.SimpleNamespace(LABELLED_BY="labelled-by"), CoordType=types.SimpleNamespace(SCREEN="screen"),
                                 Component=types.SimpleNamespace(get_extents=extents), get_desktop=lambda index: Node("desktop frame", children=apps))

def window(name, *children, **over):
    return Node("frame", name, children, **dict({"states": ON + ("ACTIVE",)}, **over))

def shown(pid, bounds, title="", popup=False):
    return {"pid": pid, "title": title, "popup": popup, "frame": list(bounds), "client": list(bounds)}

def all_shown(apps):
    return [shown(app.pid, part.bounds, part.name) for app in apps for part in app.kids if part.bounds]

def read(*apps, wanted=None, pid=None, stack=None):
    return tree.observe(atspi(*apps), wanted, pid, [1280, 800], time.monotonic() + 30, all_shown(apps) if stack is None else stack)

def covered(answer):
    return {node["name"]: node.get("covered", False) for node in answer["nodes"]}

def button(name, bounds, **over):
    return Node("push button", name, bounds=bounds, **over)

whole, small = (0, 0, 1280, 800), (300, 250, 400, 200)
files = window("Files", button("Empty Trash", (400, 300, 96, 48)), button("Back", (20, 20, 40, 20)), states=ON, bounds=whole)
confirm = window("Confirm", button("Delete", (400, 300, 96, 48)), bounds=small)
manager_app = Node("application", "Thunar", [files, confirm], pid=5)
dialog = read(manager_app, pid=5, stack=[shown(5, whole, "Files"), shown(5, small, "Confirm")])

def thunar(*parts):
    return Node("application", "Thunar", [window("Home", button("Up", (400, 300, 96, 48)), *parts, states=ON, bounds=(100, 100, 700, 500))], pid=5)

terminal_app = Node("application", "xfce4-terminal", [window("Terminal", bounds=whole)], pid=9)
behind = read(thunar(), terminal_app, wanted="thunar", stack=[shown(5, (100, 100, 700, 500), "Home"), shown(9, whole, "Terminal")])
minimised = read(thunar(), wanted="thunar", stack=[shown(5, (900, 100, 300, 200), "Another of its windows")])
decorated = read(thunar(), pid=5, stack=[{"pid": 5, "title": "Home", "popup": False, "frame": [95, 74, 710, 531], "client": [100, 100, 700, 500]}])

opened = Node("menu", "View", [Node("menu item", "Reload", bounds=(120, 130, 200, 24))], bounds=(110, 104, 50, 20))
popup = read(thunar(opened, button("Under the menu", (150, 160, 40, 20))), pid=5,
             stack=[shown(5, (100, 100, 700, 500), "Home"), shown(5, (110, 124, 250, 120), popup=True)])
foreign = read(thunar(opened), pid=5, stack=[shown(5, (100, 100, 700, 500), "Home"), shown(8, (110, 124, 250, 120), popup=True)])

def twin(states):
    return window("Twin", button("In front" if "ACTIVE" in states else "At the back", (400, 300, 96, 48)), states=states, bounds=whole)

twins = read(Node("application", "Twins", [twin(ON), twin(ON + ("ACTIVE",))], pid=5), pid=5,
             stack=[shown(5, whole, "Twin"), shown(5, whole, "Twin")])

def maximised(title, control, states):
    return window(title, button(control, (400, 300, 96, 48)), states=states, bounds=whole)

def away(title):
    apps = Node("application", "Twins", [maximised("Notes", "Shown", ON + ("ACTIVE",)), maximised(title, "Minimised", ON)], pid=5)
    return covered(read(apps, pid=5, stack=[shown(5, whole, "Notes")]))

secret = "hunter2-do-not-read"
form = Node("application", "Login", [window("Sign in",
    Node("password text", secret, [Node("label", secret)], description=secret, label="Password"),
    Node("password text", secret, description=secret),
    Node("filler", "", [Node("push button", "", description="Submit the form", states=("VISIBLE", "SHOWING"))]),
    Node("menu", "File", [Node("menu item", "Quit", states=("VISIBLE", "SENSITIVE"))]),
    Node("filler", "", states=()),
    Node("document web", "A page", [Node("link", "inside the page")]),
    Node("table", "", [Node("table cell", "", [Node("icon", "")])]),
)])
other = Node("application", "xfce4-terminal", [window("Terminal", Node("terminal", "Terminal"), states=ON)], pid=9)
manager = Node("application", "xfwm4", [window("")], pid=3)

flood = Node("application", "Big", [window("Many", *[Node("table cell", "file %d " % i + "x" * 300) for i in range(5000)])])
deep = Node("push button", "bottom")
for level in range(200):
    deep = Node("filler", "", [deep])

def ids(answer): return {node["name"]: node["id"] for node in answer["nodes"]}
def stable(path_of):
    def app(*extra):
        return Node("application", "A", [window("w", *extra, Node("push button", "OK", path=path_of))])
    return [ids(read(app()))["OK"], ids(read(app(Node("label", "new"))))["OK"]]

print(json.dumps({
    "form": read(manager, form, other),
    "asked": read(form, other, wanted="term"),
    "front": read(form, other, pid=9)["app"],
    "unregistered": read(form, other, pid=1234),
    "flood": read(flood),
    "deep": read(Node("application", "Deep", [window("w", deep)])),
    "managerAlone": read(manager)["app"],
    "same": read(form, other)["hash"] == read(form, other)["hash"],
    "differs": read(form, other)["hash"] != read(other)["hash"],
    "dialog": covered(dialog),
    "behind": covered(behind),
    "minimised": covered(minimised),
    "decorated": covered(decorated),
    "popup": covered(popup),
    "foreign": covered(foreign),
    "twins": covered(twins),
    "otherTitle": away("Letters"),
    "sameTitle": away("Notes"),
    "byPath": stable("/org/a11y/atspi/accessible/42"),
    "byPlace": stable(None),
}))
tree.MARKER = "/nonexistent/marker"
tree.main(["tree"])
`;

describe.runIf(python)("the reader in the image", () => {
  const run = spawnSync(python, ["-c", FAKES, READER], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const [first, off] = (run.stdout ?? "").trim().split("\n");
  const answers = () => {
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(first!) as Record<string, any>;
  };
  const named = (answer: DesktopObservation) => answer.nodes.map((entry) => `${entry.role}:${entry.name}`);

  it("never reads what a password field holds, its own name or description included", () => {
    const { form } = answers();
    expect(JSON.stringify(form)).not.toContain("hunter2");
    expect(named(form)).toContain("password text:Password");
    expect(named(form)).toContain("password text:");
  });

  it("lists the showing controls of the app in front and only the titles of the rest", () => {
    const { form, asked, front, unregistered } = answers();
    expect(named(form)).toEqual(["frame:Sign in", "password text:Password", "password text:", "push button:Submit the form", "menu:File", "document web:A page", "table:"]);
    expect(form.nodes.find((entry: DesktopNode) => entry.role === "push button").states).toEqual(["disabled"]);
    expect(form.app).toBe("Login");
    expect(answers().managerAlone).toBe("xfwm4");
    expect(form.others).toEqual([{ app: "xfce4-terminal", windows: ["Terminal"] }]);
    expect(named(asked)).toEqual(["frame:Terminal", "terminal:Terminal"]);
    expect(front).toBe("xfce4-terminal");
    expect(unregistered.app).toBeNull();
    expect(unregistered.nodes).toEqual([]);
    expect(parseDesktopTree(JSON.stringify(form)).observation).toBeTruthy();
  });

  it("marks what a dialog of the same app covers", () => {
    expect(answers().dialog).toEqual({ Confirm: false, Delete: false, Files: true, "Empty Trash": true, Back: false });
  });

  it("marks everything of an app that is behind another window or not on screen", () => {
    const { behind, minimised, decorated } = answers();
    expect(behind).toEqual({ Home: true, Up: true });
    expect(minimised).toEqual({ Home: true, Up: true });
    expect(decorated).toEqual({ Home: false, Up: false });
  });

  it("does not take a window on screen for a minimised one of the same size", () => {
    const { otherTitle, sameTitle } = answers();
    expect(otherTitle).toEqual({ Notes: false, Shown: false, Letters: true, Minimised: true });
    expect(sameTitle).toMatchObject({ Shown: false, Minimised: true });
  });

  it("keeps an open menu's own items and marks what lies under it", () => {
    const { popup, foreign, twins } = answers();
    expect(popup).toMatchObject({ View: false, Reload: false, Up: false, "Under the menu": true });
    expect(foreign).toMatchObject({ Reload: true });
    expect(twins).toEqual({ Twin: true, "In front": false, "At the back": true });
  });

  it("stays bounded on a huge or very deep window", () => {
    const { flood, deep } = answers();
    expect(flood.nodes.length).toBeLessThanOrEqual(DESKTOP_TREE_MAX_NODES);
    expect(flood.truncated).toBe(true);
    expect(Math.max(...flood.nodes.map((entry: DesktopNode) => entry.name.length))).toBeLessThanOrEqual(80);
    expect(deep.truncated).toBe(true);
    expect(named(deep)).toEqual(["frame:w"]);
  });

  it("keeps ids through a re-read, and the hash moves with what was seen", () => {
    const { same, differs, byPath, byPlace } = answers();
    expect(same).toBe(true);
    expect(differs).toBe(true);
    expect(byPath[0]).toBe(byPath[1]);
    expect(byPlace[0]).toMatch(/^[0-9a-f]{8}$/);
  });

  it("does nothing on a computer where it was not switched on", () => {
    answers();
    expect(parseDesktopTree(off!).unavailable).toContain("is off");
  });
});
