import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { SCREEN_UNREAD } from "./settled-screen.ts";
import { cloudComputerRpc } from "../cloud-computer-tools.ts";
import type { TabWatch } from "./tab-keeper.ts";
import { boxScreenExec, readBoxPlaces, readBoxScreens, screensOnBox, setBoxScreen, setBoxWork, workOnBoxIn } from "./box-screen.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "laterdog-box-screen-")); scratch.push(dir); return dir; };

it("keeps every dog on its own computer until the owner switches one to the box", () => {
  const file = join(folder(), "laterdog", "box-screens.json");
  expect(screensOnBox(file, "dog-1")).toBe(false);
  setBoxScreen(file, "dog-1", true);
  expect(screensOnBox(file, "dog-1")).toBe(true);
  expect(screensOnBox(file, "dog-2")).toBe(false);
  setBoxScreen(file, "dog-1", false);
  expect([...readBoxScreens(file)]).toEqual([]);
  expect(screensOnBox(file, "../x")).toBe(false);
});

it("puts only a dog's browser on the box when it is switched there, and its commands and engine only when asked", () => {
  const file = join(folder(), "laterdog", "box-screens.json");
  setBoxScreen(file, "dog-1", true);
  expect(screensOnBox(file, "dog-1")).toBe(true);
  expect(workOnBoxIn(file, "dog-1")).toBe(false);
  setBoxWork(file, "dog-1", true);
  expect(workOnBoxIn(file, "dog-1")).toBe(true);
  setBoxWork(file, "dog-1", false);
  expect(screensOnBox(file, "dog-1")).toBe(true);
  expect(workOnBoxIn(file, "dog-1")).toBe(false);
  setBoxWork(file, "dog-2", true);
  setBoxScreen(file, "dog-2", false);
  expect(readBoxPlaces(file)).toEqual({ screens: new Set(["dog-1"]), work: new Set() });
});

it("keeps every dog already on the box there, browser, commands, engine and files, when its home still has the first box file", () => {
  const dir = folder();
  const file = join(dir, "box-screens.json");
  writeFileSync(file, `${JSON.stringify({ version: 1, dogs: ["old-a", "old-b"] })}\n`);
  expect(workOnBoxIn(file, "old-a")).toBe(true);
  expect(workOnBoxIn(file, "old-b")).toBe(true);
  setBoxScreen(file, "new-dog", true);
  expect(readBoxPlaces(file)).toEqual({ screens: new Set(["new-dog", "old-a", "old-b"]), work: new Set(["old-a", "old-b"]) });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 2, dogs: ["new-dog", "old-a", "old-b"], work: ["old-a", "old-b"] });
  expect([...readBoxScreens(file)].sort()).toEqual(["new-dog", "old-a", "old-b"]);
});

it("runs a screen command on the dog's own desktop in the box", async () => {
  const dir = folder();
  process.env.LATERDOG_COMPUTERS_API = "https://computers.example.test/v1";
  process.env.LATERDOG_COMPUTERS_KEY_FILE = join(dir, "key");
  writeFileSync(join(dir, "key"), "ldc_stand_in_key_for_tests_only_000000000000000");
  const seen: Array<{ url: string; body: unknown }> = [];
  const send = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true, exitCode: 0, stdout: "done", stderr: "" }), { status: 200 });
  }) as typeof fetch;
  const result = await boxScreenExec("dog-1", send)("scrot x", new AbortController().signal);
  expect(result).toEqual({ ok: true, exitCode: 0, stdout: "done", stderr: "" });
  expect(seen[0]?.url).toBe("https://computers.example.test/v1/box/desktops/dog-1/run");
  expect(seen[0]?.body).toMatchObject({ command: "scrot x" });
  const refused = await boxScreenExec("dog-1", (async () => new Response(JSON.stringify({ error: { message: "The personal box is starting" } }), { status: 503 })) as typeof fetch)("x", new AbortController().signal);
  expect(refused).toMatchObject({ ok: false, stderr: "The personal box is starting" });
  const unreachable = (code: string) => (async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }); }) as typeof fetch;
  expect(await boxScreenExec("dog-1", unreachable("ENOTFOUND"))("x", new AbortController().signal)).toMatchObject({ exitCode: null, refused: true });
  expect(await boxScreenExec("dog-1", unreachable("ECONNRESET"))("x", new AbortController().signal)).not.toHaveProperty("refused");
  delete process.env.LATERDOG_COMPUTERS_API;
  delete process.env.LATERDOG_COMPUTERS_KEY_FILE;
});

it("makes room for a dog's own step on a full box, and says the box is full when none can be made", async () => {
  const dir = folder();
  process.env.LATERDOG_COMPUTERS_API = "https://computers.example.test/v1";
  process.env.LATERDOG_COMPUTERS_KEY_FILE = join(dir, "key");
  writeFileSync(join(dir, "key"), "ldc_stand_in_key_for_tests_only_000000000000000");
  try {
    let full = true;
    let calls = 0;
    const send = (async () => {
      calls += 1;
      return full
        ? new Response(JSON.stringify({ error: { code: "box_full", message: "The box already shows 6 desktops." } }), { status: 429 })
        : new Response(JSON.stringify({ ok: true, exitCode: 0, stdout: "done", stderr: "" }), { status: 200 });
    }) as typeof fetch;
    const signal = new AbortController().signal;
    expect(await boxScreenExec("dog-1", send, { make: async () => { full = false; return true; } })("scrot x", signal)).toEqual({ ok: true, exitCode: 0, stdout: "done", stderr: "" });
    expect(calls).toBe(2);
    full = true;
    calls = 0;
    for (const room of [undefined, { make: async () => false }]) expect(await boxScreenExec("dog-1", send, room)("scrot x", signal)).toMatchObject({ ok: false, stderr: "The box already shows 6 desktops." });
    expect(calls).toBe(2);
    let asked = 0;
    expect(await boxScreenExec("dog-1", send, { make: async () => { asked += 1; return true; } })("scrot x", signal)).toMatchObject({ ok: false });
    expect(asked).toBe(4);
    calls = 0;
    const stop = new AbortController();
    expect(await boxScreenExec("dog-1", send, { make: async () => { stop.abort(); return true; } })("scrot x", stop.signal)).toMatchObject({ ok: false, refused: true });
    expect(calls).toBe(1);
  } finally {
    delete process.env.LATERDOG_COMPUTERS_API;
    delete process.env.LATERDOG_COMPUTERS_KEY_FILE;
  }
});

it("sends the screen tools and commands of a dog whose commands are on the box to its box desktop, never waking its own computer", async () => {
  const commands: string[] = [];
  const screen = async (command: string) => { commands.push(command); return { ok: true, exitCode: 0, stdout: "here", stderr: "" }; };
  let folderAsked = false;
  const deps = { cfg: {} as AppConfig, boxId: () => undefined, gate: async () => ({ held: true, blockedReason: "the dog's own computer did not start" }), screenGate: async () => ({ held: false }), assertActive: () => {}, signal: new AbortController().signal, screen, screenCommands: true, workingFolder: async () => { folderAsked = true; return { cwd: "/x", save: async () => {} }; } };
  const clicked = await cloudComputerRpc({ method: "tools/call", params: { name: "click", arguments: { x: 10, y: 20 } } }, deps);
  expect("isError" in clicked && clicked.isError).toBeFalsy();
  expect(commands[0]).toContain("xdotool");
  const ran = await cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "ls" } } }, deps);
  expect("isError" in ran && ran.isError).toBeFalsy();
  expect(commands).toHaveLength(2);
  expect(commands[1]).toContain("ls");
  expect(folderAsked).toBe(false);
});

it.each<[string, AppConfig, string[]]>([
  ["set to false", { features: { settledInputs: false } } as AppConfig, ["Page: Shop (https://shop.test/). Opened in your tab; take a screenshot to see it before acting."]],
  ["left unsaid", {} as AppConfig, ["Page: Shop (https://shop.test/). Opened in your tab.", SCREEN_UNREAD]],
])("keeps the tabs of a dog on the box as tidy as those of a dog with its own computer, with settled inputs %s", async (_case, cfg, said) => {
  const commands: string[] = [];
  const after = JSON.stringify([{ id: "MINE0001", type: "page", url: "https://shop.test/" }, { id: "OLDTAB01", type: "page", url: "https://old.test/" }]);
  const answer = JSON.stringify({ ok: true, text: "Page: Shop (https://shop.test/)", tab: "MINE0001", opened: false });
  const screen = async (command: string) => {
    commands.push(command);
    return { ok: true, exitCode: 0, stdout: command.includes("/json/close/") ? "[]" : `[]\n<<laterdog-tabs-before>>\n${answer}\n<<laterdog-tabs>>\n${after}`, stderr: "" };
  };
  const watched: string[] = [];
  const recorded: unknown[] = [];
  const tabs = (boxId: string, tool: string, onScreen: boolean): TabWatch => {
    watched.push(`${boxId} ${tool} ${onScreen ? "on the box" : "elsewhere"}`);
    return { choose: () => ({ target: "MINE0001", avoid: [] }), seen: (listing, opened) => { recorded.push(listing.after?.length, opened); return ["OLDTAB01"]; }, closed: (left) => { recorded.push(left); } };
  };
  const deps = { cfg, boxId: () => undefined, gate: async () => ({ held: false }), screenGate: async () => ({ held: false }), assertActive: () => {}, signal: new AbortController().signal, screen, screenCommands: true, tabs };
  const opened = await cloudComputerRpc({ method: "tools/call", params: { name: "open_url", arguments: { url: "https://shop.test/" } } }, deps);
  expect(opened).toEqual({ content: said.map((text) => ({ type: "text", text })) });
  expect(recorded).toEqual([2, { id: "MINE0001", keep: false }, []]);
  expect(commands).toHaveLength(2);
  expect(commands[1]).toContain("/json/close/OLDTAB01");
  await cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "ls" } } }, deps);
  expect(watched).toEqual(["personal-box open_url on the box", "personal-box exec on the box"]);
});

it("runs exec on the dog's own computer while only its browser is on the box", async () => {
  const commands: string[] = [];
  const screen = async (command: string) => { commands.push(command); return { ok: true, exitCode: 0, stdout: "here", stderr: "" }; };
  const deps = { cfg: {} as AppConfig, boxId: () => undefined, gate: async () => ({ held: true, blockedReason: "the dog's own computer did not start" }), screenGate: async () => ({ held: false }), assertActive: () => {}, signal: new AbortController().signal, screen };
  const clicked = await cloudComputerRpc({ method: "tools/call", params: { name: "click", arguments: { x: 10, y: 20 } } }, deps);
  expect("isError" in clicked && clicked.isError).toBeFalsy();
  expect(commands).toHaveLength(1);
  const ran = await cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "ls" } } }, deps);
  expect(ran).toMatchObject({ isError: true, content: [{ text: "the dog's own computer did not start" }] });
  expect(commands).toHaveLength(1);
});

it("keeps exec on the dog's own computer while the dog is not on the box", async () => {
  const deps = { cfg: {} as AppConfig, boxId: () => undefined, gate: async () => ({ held: true, blockedReason: "the dog's own computer did not start" }), assertActive: () => {}, signal: new AbortController().signal };
  const ran = await cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "ls" } } }, deps);
  expect(ran).toMatchObject({ isError: true, content: [{ text: "the dog's own computer did not start" }] });
});
