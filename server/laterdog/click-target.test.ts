import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cloudComputerRpc, type CloudComputerResult } from "../cloud-computer-tools.ts";
import type { AppConfig } from "../config.ts";
import { clickCheck, clickWatch, keptShot, keyCheck } from "./click-target.ts";
import { TABS_BEFORE_MARKER, TABS_MARKER, withTabListing } from "./cloud-tabs.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { keyPressCommand } from "./key-names.ts";
import type { ExecResult } from "./page-tools.ts";
import { pointerTo, scaled, SCREENSHOT_COMMAND, zoomCommand } from "./screen-scale.ts";
import type { SecureFormDesk } from "./secure-form.ts";
import { watchScreen } from "./settled-screen.ts";

const ran = (stdout = ""): ExecResult => ({ ok: true, exitCode: 0, stdout, stderr: "" });
const PICTURE = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(118)]).toString("base64");
const CLICK = scaled(`${pointerTo(10, 20)} && xdotool click --repeat 1 --delay 100 1`);
const FOUND = { verdict: "same", share: 0, shiftY: null, ms: 41 };
const NO_LOOK = { verdict: "no-look", share: null, shiftY: null, ageS: null, inputs: null, ms: null };
const at = { x: 10, y: 20 };

const desk: SecureFormDesk = {
  open: () => ({ formId: "form-1" }),
  field: () => ({ ok: true, id: "password", host: "shop.example.test", label: "Password", value: "fixture-only-4417", secret: true }),
  typed: () => ({ last: true }),
  result: () => ({ ok: true, text: "noted" }),
};

const checkOf = (command: string) => {
  const found = /python3 -I - check ([0-9a-f]+) (\d+) (\d+) "\$ld_t" ([0-9a-f]+)/.exec(command);
  return found ? { id: found[1]!, x: Number(found[2]), y: Number(found[3]), mark: found[4]! } : null;
};
const keepOf = (command: string) => /python3 -I - keep ([0-9a-f]+) /.exec(command)?.[1] ?? null;
const keysOf = (command: string) => {
  const found = /python3 -I - keys ([0-9a-f]+) "\$ld_t" ([0-9a-f]+)/.exec(command);
  return found ? { id: found[1]!, mark: found[2]! } : null;
};
const screenMarkOf = (command: string) => /@@laterdog-screen ([0-9a-f]+)@@/.exec(command)?.[1] ?? null;

interface Reply {
  found?: object | null;
  output?: string;
  state?: "changed" | "same";
  ok?: boolean;
}

function computerSays(command: string, { found = FOUND, output = "", state = "changed", ok = true }: Reply = {}): ExecResult {
  const check = checkOf(command);
  const marked = check && found ? `@@laterdog-click ${check.mark}@@ ${JSON.stringify(found)}\n` : "";
  if (!ok) return { ok: false, exitCode: 1, stdout: marked + output, stderr: "outside" };
  const mark = screenMarkOf(command);
  if (mark) {
    const always = / always [01] [01] /.test(command);
    const picture = always || state === "changed" ? `${PICTURE}\n` : "";
    return ran(`${marked}${output}\n@@laterdog-screen ${mark}@@\n${JSON.stringify({ state, ms: 1600 })}\n${picture}@@laterdog-screen-end ${mark}@@\n`);
  }
  if (command.includes(SCREENSHOT_COMMAND)) return ran(marked + PICTURE);
  return ran(marked + output);
}

let data = "";
let threads = 0;

beforeAll(() => {
  data = mkdtempSync(join(tmpdir(), "click-target-"));
  bindDiagnostics(data);
});

afterAll(async () => {
  await flushDiagnostics(data);
  bindDiagnostics(null);
  rmSync(data, { recursive: true, force: true });
});

type Deps = Parameters<typeof cloudComputerRpc>[1];

function computer(features: AppConfig["features"] = { clickWatch: true, settledInputs: false }, overrides: Partial<Deps> = {}, threadId = `thread-${++threads}`) {
  const sent: string[] = [];
  const replies: Array<Reply | ExecResult> = [];
  const during: Array<() => void> = [];
  const state = { epoch: "0", held: false };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
      cfg: { features } as AppConfig,
      boxId: () => "bx_23456789",
      signal: new AbortController().signal,
      gate: async () => ({ held: state.held }),
      assertActive: () => {},
      secureForms: desk,
      sight: () => "sees",
      controlEpoch: () => state.epoch,
      chat: { threadId, botId: "dog-1" },
      screen: async (command) => {
        sent.push(command);
        during.shift()?.();
        const reply = replies.shift();
        return reply && "exitCode" in reply ? reply : computerSays(command, reply);
      },
      ...overrides,
    });
    if (!("content" in result)) throw new Error("no content");
    return result as CloudComputerResult;
  };
  const journal = async () => {
    await flushDiagnostics(data);
    const entries = await readDiagnostics(data, { since: 0, limit: 500, kind: "computer.click-target", threadId });
    return entries.reverse();
  };
  const lines = async () => (await journal()).map((entry) => entry.fields);
  return { call, sent, replies, during, state, journal, lines, threadId };
}

const flow: Array<[string, Record<string, unknown>]> = [
  ["screenshot", {}],
  ["click", at],
  ["zoom", { x: 1, y: 2, width: 40, height: 30 }],
  ["type_text", { text: "pay" }],
  ["key_press", { key: "Return" }],
  ["scroll", { ...at, direction: "down" }],
  ["move", at],
  ["run_actions", { steps: [{ action: "click", ...at }], reading: "screenshot" }],
  ["fill_secure_field", { form_id: "form-1", field_id: "password", x: 10, y: 200, submit: true }],
];

const unmarked = (command: string) => command.replace(/@@laterdog-screen(-end)? [0-9a-f]+@@/g, "@@screen$1@@").replace(/[0-9a-f]{12}/g, "mark");

describe("with click watch off", () => {
  it.each<[string, boolean]>([["left as they are", false], ["watched for a settled screen", true]])("sends the same commands and answers with inputs %s", async (_case, settledInputs) => {
    const plain = computer({ settledInputs, clickWatch: false }, { chat: undefined });
    const answers: CloudComputerResult[] = [];
    for (const [name, args] of flow) answers.push(await plain.call(name, args));
    const off = computer({ settledInputs, clickWatch: false });
    const again: CloudComputerResult[] = [];
    for (const [name, args] of flow) again.push(await off.call(name, args));
    expect(off.sent.map(unmarked)).toEqual(plain.sent.map(unmarked));
    expect(again).toEqual(answers);
    expect(await off.journal()).toEqual([]);
    expect(plain.sent.some((command) => command.includes("python3 -I - "))).toBe(false);
  });
});

describe("with click watch on", () => {
  it("keeps the raw screen with the picture the dog is sent, and answers as before", async () => {
    const on = computer();
    const off = computer({ clickWatch: false, settledInputs: false });
    const result = await on.call("screenshot");
    expect(result).toEqual(await off.call("screenshot"));
    const id = keepOf(on.sent[0]!)!;
    expect(on.sent).toEqual([keptShot(id)]);
    expect(on.sent[0]).toContain(`(\n${SCREENSHOT_COMMAND}\n)`);
    expect(await on.journal()).toEqual([]);
  });

  it("judges a click on the click's own command, before the pointer moves, and takes the line out of the reply", async () => {
    const on = computer();
    const off = computer({ clickWatch: false, settledInputs: false });
    await on.call("screenshot");
    const result = await on.call("click", at);
    expect(result).toEqual(await off.call("click", at));
    const id = keepOf(on.sent[0]!)!;
    const check = checkOf(on.sent[1]!)!;
    expect(check).toMatchObject({ id, x: 10, y: 20 });
    expect(on.sent[1]).toBe(`${clickCheck(id, 10, 20, check.mark)}\n${CLICK}`);
    expect(await on.journal()).toEqual([{
      at: expect.any(String), source: "home", kind: "computer.click-target", threadId: on.threadId, botId: "dog-1",
      fields: { verdict: "same", share: 0, shiftY: null, ageS: expect.any(Number), inputs: 0, ms: 41 },
    }]);
  });

  it.each([
    [{ verdict: "changed", share: 0.42, shiftY: -40, ms: 55 }],
    [{ verdict: "restless", share: 0.1, shiftY: null, ms: 55 }],
    [{ verdict: "caret", share: 0.02, shiftY: null, ms: 55 }],
    [{ verdict: "no-look", share: null, shiftY: null, ms: 9 }],
  ])("journals what the computer found: %o", async (found) => {
    const on = computer();
    await on.call("screenshot");
    on.replies.push({ found });
    await on.call("click", at);
    expect(await on.lines()).toEqual([{ ...found, ageS: expect.any(Number), inputs: 0 }]);
  });

  it.each<[string, AppConfig["features"]]>([
    ["no switch saved", { settledInputs: false }],
    ["only the click watch on", { clickWatch: true, settledInputs: false }],
    ["the key watch set to anything but true", { keyWatch: "true" as unknown as boolean, settledInputs: false }],
    ["the key watch on under a click watch that is off", { keyWatch: true, clickWatch: false, settledInputs: false }],
  ])("sends typing and key presses as they are, and writes nothing down, with %s", async (_case, features) => {
    const on = computer(features);
    const off = computer({ clickWatch: false, settledInputs: false });
    for (const each of [on, off]) {
      await each.call("screenshot");
      await each.call("type_text", { text: "pay" });
      await each.call("screenshot");
      await each.call("key_press", { key: "Tab" });
    }
    expect([on.sent[1], on.sent[3]]).toEqual([off.sent[1], off.sent[3]]);
    expect(on.sent.some((command) => / front | guard /.test(command))).toBe(false);
    await flushDiagnostics(data);
    expect((await readDiagnostics(data, { since: 0, limit: 500, threadId: on.threadId })).map((entry) => entry.kind)).toEqual([]);
  });

  it("checks only the first key after a look when the key watch is on", async () => {
    const on = computer({ keyWatch: true, settledInputs: false });
    await on.call("screenshot");
    await on.call("run_actions", { steps: [{ action: "key", key: "Tab" }, { action: "key", key: "Tab" }, { action: "type", text: "pay" }], reading: "screenshot" });
    expect(on.sent.filter((command) => keysOf(command))).toEqual([on.sent[1]]);
    expect(on.sent[0]).toBe(keptShot(keepOf(on.sent[0]!)!, "front"));
    await flushDiagnostics(data);
    const written = await readDiagnostics(data, { since: 0, limit: 500, kind: "computer.key-target", threadId: on.threadId });
    expect(written.map((entry) => entry.fields?.inputs)).toEqual([0]);
  });

  it("counts what was sent since the picture", async () => {
    const on = computer({ clickWatch: true, keyWatch: true, settledInputs: false });
    await on.call("screenshot");
    await on.call("type_text", { text: "pay" });
    await on.call("key_press", { key: "Tab" });
    await on.call("scroll", { ...at, direction: "down" });
    await on.call("zoom", { x: 1, y: 2, width: 40, height: 30 });
    await on.call("get_screen_size");
    await on.call("click", at);
    await on.call("click", { ...at, button: "right" });
    expect((await on.lines()).map((fields) => fields!.inputs)).toEqual([3, 4]);
    const typed = keysOf(on.sent[1]!)!;
    expect(on.sent[1]).toBe(`${keyCheck(typed.id, typed.mark)}\nprintf %s '${Buffer.from("pay").toString("base64")}' | base64 -d | xclip -selection clipboard && xdotool key --clearmodifiers ctrl+v`);
    expect(on.sent[2]).toBe(keyPressCommand("Tab"));
    expect(on.sent[4]).toBe(zoomCommand({ x: 1, y: 2, width: 40, height: 30 }));
  });

  it("says there was no look, and sends the click untouched, before any picture", async () => {
    const on = computer();
    await on.call("zoom", { x: 1, y: 2, width: 40, height: 30 });
    on.sent.length = 0;
    await on.call("click", at);
    expect(on.sent).toEqual([CLICK]);
    expect(await on.lines()).toEqual([NO_LOOK]);
  });

  it("takes a failed screenshot for no look", async () => {
    const on = computer();
    on.replies.push({ ok: false, exitCode: 1, stdout: "", stderr: "no display" });
    expect((await on.call("screenshot")).isError).toBe(true);
    await on.call("click", at);
    expect(await on.lines()).toEqual([NO_LOOK]);
  });

  it("says there was no look once a person has used the computer since the picture", async () => {
    const on = computer();
    await on.call("screenshot");
    on.state.epoch = "1";
    await on.call("click", at);
    expect(on.sent[1]).toBe(CLICK);
    expect(await on.lines()).toEqual([{ ...NO_LOOK, ageS: expect.any(Number), inputs: 0 }]);
  });

  it("keeps each conversation and each computer to its own look", async () => {
    const first = computer(undefined, {}, "shared-chat");
    await first.call("screenshot");
    const other = computer();
    await other.call("click", at);
    expect(other.sent).toEqual([CLICK]);
    const click = async (where: string) => {
      const seen = clickWatch({ threadId: "shared-chat", botId: "dog-1" }, where, () => "0")("click", at);
      const commands: string[] = [];
      await seen.through(async (command) => { commands.push(command); return computerSays(command); })(CLICK, new AbortController().signal);
      seen.done({ content: [] });
      return commands[0]!;
    };
    expect(await click("cmp_abcdefghij23")).toBe(CLICK);
    expect(checkOf(await click("box-screen"))!.id).toBe(keepOf(first.sent[0]!));
  });

  it("says there was no look when the check said nothing, and leaves the reply as it was", async () => {
    const on = computer();
    await on.call("screenshot");
    on.replies.push({ found: null });
    const result = await on.call("click", at);
    expect(result).toEqual({ isError: false, content: [{ type: "text", text: JSON.stringify(ran()) }] });
    expect(await on.lines()).toEqual([{ ...NO_LOOK, ageS: expect.any(Number), inputs: 0 }]);
  });

  it.each([
    [{ verdict: "moved", share: 0, shiftY: null, ms: 1 }],
    [{ verdict: "same", share: "the page title", shiftY: null, ms: 1 }],
    [{ verdict: "changed", share: 0.2, shiftY: 1.5, ms: 1 }],
    [{ verdict: "same", share: 0, shiftY: null, ms: "soon" }],
  ])("keeps only numbers and known words out of the line %o", async (found) => {
    const on = computer();
    await on.call("screenshot");
    on.replies.push({ found });
    const result = await on.call("click", at);
    expect(result).toEqual({ isError: false, content: [{ type: "text", text: JSON.stringify(ran()) }] });
    expect(await on.lines()).toEqual([{ ...NO_LOOK, ageS: expect.any(Number), inputs: 0 }]);
  });

  it("writes nothing for a click that did not run", async () => {
    const on = computer();
    await on.call("screenshot");
    on.replies.push({ ok: false, found: FOUND });
    const result = await on.call("click", at);
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, exitCode: 1, stdout: "", stderr: "outside" }) }] });
    expect(await on.lines()).toEqual([]);
  });

  it("keeps the line out of a reply that also lists tabs", async () => {
    const on = computer(undefined, { tabs: () => ({ choose: () => ({ avoid: [] }), seen: () => [], closed: () => {} }) });
    await on.call("screenshot");
    on.replies.push({ output: `[]\n${TABS_BEFORE_MARKER}\n\n${TABS_MARKER}\n[]` });
    const result = await on.call("click", at);
    expect(result).toEqual({ isError: false, content: [{ type: "text", text: JSON.stringify(ran()) }] });
    const check = checkOf(on.sent[1]!)!;
    expect(on.sent[1]).toBe(`${clickCheck(check.id, 10, 20, check.mark)}\n${withTabListing(CLICK)}`);
    expect(await on.lines()).toHaveLength(1);
  });

  it("judges the clicks of a run and takes the run's closing picture as the look", async () => {
    const on = computer();
    await on.call("screenshot");
    const run = await on.call("run_actions", { steps: [{ action: "click", ...at }], reading: "screenshot" });
    expect(run.content.filter((part) => part.type === "image")).toHaveLength(1);
    await on.call("click", at);
    const [first, closing] = [keepOf(on.sent[0]!), keepOf(on.sent[2]!)];
    expect(checkOf(on.sent[1]!)!.id).toBe(first);
    expect(closing).not.toBe(first);
    expect(checkOf(on.sent[3]!)!.id).toBe(closing);
    expect((await on.lines()).map((fields) => fields!.inputs)).toEqual([0, 0]);
  });
});

describe.each<[string, AppConfig["features"]]>([
  ["set on", { clickWatch: true, settledInputs: true }],
  ["left unsaid", {}],
])("with click watch and settled inputs both %s", (_case, both) => {
  const quiet = { state: "same" as const };

  it("keeps the raw screen with the settled picture, inside the same command", async () => {
    const on = computer(both);
    await on.call("screenshot");
    await on.call("click", at);
    await on.call("click", at);
    const command = on.sent[1]!;
    const check = checkOf(command)!;
    const kept = keepOf(command)!;
    const mark = screenMarkOf(command)!;
    expect(check.id).toBe(keepOf(on.sent[0]!));
    expect(command).toBe(`${clickCheck(check.id, 10, 20, check.mark)}\n${watchScreen(CLICK, { floor: "slow", rule: "changed" }, true, mark).replace(`( ${SCREENSHOT_COMMAND} )`, () => `( ${keptShot(kept)} )`)}`);
    expect(checkOf(on.sent[2]!)!.id).toBe(kept);
    expect((await on.lines()).map((fields) => fields!.inputs)).toEqual([0, 0]);
  });

  it("answers as it does without click watch", async () => {
    const on = computer(both);
    const off = computer({ settledInputs: true, clickWatch: false });
    for (const [name, args] of flow) expect(await on.call(name, args)).toEqual(await off.call(name, args));
    expect((await on.lines()).map((fields) => fields!.verdict)).toEqual(["same", "same"]);
  });

  it("keeps the older look when a reply carried no picture", async () => {
    const on = computer(both);
    await on.call("screenshot");
    on.replies.push(quiet);
    await on.call("click", at);
    on.replies.push(quiet);
    await on.call("click", at);
    expect(checkOf(on.sent[2]!)!.id).toBe(keepOf(on.sent[0]!));
    expect((await on.lines()).map((fields) => fields!.inputs)).toEqual([0, 1]);
  });

  it("does not take a picture the dog was never shown for a look", async () => {
    const on = computer(both);
    await on.call("screenshot");
    on.during.push(() => { on.state.held = true; });
    await on.call("click", at);
    on.state.held = false;
    await on.call("click", at);
    expect(checkOf(on.sent[2]!)!.id).toBe(keepOf(on.sent[0]!));
  });

  it("takes the picture a submitted secure field answers with as the look", async () => {
    const on = computer(both);
    on.replies.push({ output: "FIELD=held\n" });
    const filled = await on.call("fill_secure_field", { form_id: "form-1", field_id: "password", x: 10, y: 200, submit: true });
    expect(filled.content.filter((part) => part.type === "image")).toHaveLength(1);
    await on.call("click", at);
    expect(checkOf(on.sent[1]!)!.id).toBe(keepOf(on.sent[0]!));
    expect(await on.lines()).toHaveLength(1);
  });
});
