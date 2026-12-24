import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLOUD_COMPUTER_TOOLS, cloudComputerRpc, type CloudComputerResult } from "../cloud-computer-tools.ts";
import { ComputerControl } from "../computer-control.ts";
import type { AppConfig } from "../config.ts";
import { computerPrompt, SETTLED_INPUTS_PROMPT } from "../system-prompt.ts";
import { TABS_BEFORE_MARKER, TABS_MARKER, type Target } from "./cloud-tabs.ts";
import type { ExecResult } from "./page-tools.ts";
import { createScreenChecks, type ScreenTurn } from "./screen-checks.ts";
import { INPUT_MAY_HAVE_HAPPENED, UNANSWERED_INPUT_TEXT } from "./screen-input.ts";
import { SCREENSHOT_COMMAND } from "./screen-scale.ts";
import { secureFillCommand, type SecureFormDesk } from "./secure-form.ts";
import { controlEpoch, modelSight, SCREEN_UNREAD, watchPlan, type Sight, type Verdict } from "./settled-screen.ts";
import { lookedAtImage } from "./turn-images.ts";
import { openUnansweredCommands } from "./unanswered-commands.ts";

const cfg = { features: { settledInputs: true } } as AppConfig;
const jpeg = (fill: number) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(118, fill)]).toString("base64");
const PICTURE = jpeg(0);
const ran = (stdout = ""): ExecResult => ({ ok: true, exitCode: 0, stdout, stderr: "" });
const LOST: ExecResult = { ok: false, exitCode: null, stdout: "", stderr: "The personal box did not answer." };
const box = { x: 10, y: 20, width: 30, height: 40 };
const changed: Verdict = { state: "changed", ms: 1650, box };
const same: Verdict = { state: "same", ms: 1620 };
const small: Verdict = { state: "small", ms: 410, box };
const moving: Verdict = { state: "moving", ms: 4020 };
const INPUT_HELD = "The input ran. A person then took control and has it now, so the screen was not read. Do not repeat it; wait for them to hand control back, then take a screenshot.";
const READING_HELD = "A person then took control and has it now, so the screen was not read. Do not repeat what already ran; wait for them to hand control back, then take a screenshot.";
const INPUT_USED = "The input ran. A person used the computer meanwhile and is not holding it now, so the screen was not read. Do not repeat it; take a screenshot now.";
const READING_USED = "A person used the computer meanwhile and is not holding it now, so the screen was not read. Do not repeat what already ran; take a screenshot now.";

const planOf = (command: string) => /watch\.py" "\$ld_w" (slow|quick) (changed|typed|always) ([01]) ([01]) /.exec(command)?.slice(1) ?? null;

interface Reply {
  verdict?: Verdict | null;
  output?: string;
  picture?: string | null;
}

function computerSays(command: string, { verdict = changed, output = "", picture }: Reply = {}): ExecResult {
  const mark = /@@laterdog-screen ([0-9a-f]+)@@/.exec(command)?.[1];
  if (!mark) return ran(command === SCREENSHOT_COMMAND ? PICTURE : output);
  const [, rule, pictures] = planOf(command)!;
  const wanted = rule === "always" ? picture ?? PICTURE : pictures === "1" && (verdict?.state === "changed" || verdict?.state === "moving") ? picture ?? PICTURE : picture ?? null;
  return ran(`${output}\n@@laterdog-screen ${mark}@@\n${verdict ? JSON.stringify(verdict) : ""}\n${picture === null ? "" : wanted ? `${wanted}\n` : ""}@@laterdog-screen-end ${mark}@@\n`);
}

const desk: SecureFormDesk = {
  open: () => ({ formId: "form-1" }),
  field: () => ({ ok: true, id: "password", host: "shop.example.test", label: "Password", value: "fixture-only-4417", secret: true }),
  typed: () => ({ last: true }),
  result: () => ({ ok: true, text: "noted" }),
};

type Deps = Parameters<typeof cloudComputerRpc>[1];

function computer(overrides: Partial<Deps> = {}) {
  const sent: string[] = [];
  const used: unknown[][] = [];
  const replies: Array<Reply | ExecResult> = [];
  const during: Array<(command: string) => void> = [];
  const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "settled-screen-")), "unanswered.json")).for("dog-1");
  const state = { held: false, broken: false, sight: "sees" as Sight };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
      cfg,
      boxId: () => "bx_23456789",
      signal: new AbortController().signal,
      gate: async () => {
        if (state.broken) throw new Error("the control state could not be read");
        return { held: state.held };
      },
      assertActive: () => {},
      commands,
      secureForms: desk,
      sight: () => state.sight,
      used: (...report) => { used.push(report); },
      screen: async (command) => {
        sent.push(command);
        during.shift()?.(command);
        const reply = replies.shift();
        return reply && "ok" in reply ? reply : computerSays(command, reply);
      },
      ...overrides,
    });
    if (!("content" in result)) throw new Error("no content");
    return result;
  };
  return { call, sent, used, replies, during, state };
}

const texts = (result: CloudComputerResult) => result.content.flatMap((part) => part.type === "text" ? [part.text] : []);
const images = (result: CloudComputerResult) => result.content.flatMap((part) => part.type === "image" ? [part.data] : []);
const click = { x: 10, y: 20 };

describe("what an input answers once the screen was watched", () => {
  it("keeps today's first part and adds the seconds waited, a warning and the picture", async () => {
    const { call, sent, used } = computer();
    const result = await call("click", click);
    expect(result).toEqual({ isError: false, content: [
      { type: "text", text: JSON.stringify(ran()) },
      { type: "text", text: "The screen 1.6 s after this. The page may still be working, so look again before you repeat this." },
      { type: "image", mimeType: "image/jpeg", data: PICTURE },
    ] });
    expect(planOf(sent[0]!)).toEqual(["slow", "changed", "1", "0"]);
    expect(sent).toHaveLength(1);
    expect(used).toEqual([["click", true, "picture"]]);
  });

  it.each([
    ["click", click, ["slow", "changed", "1", "0"]],
    ["drag", { x: 1, y: 2, to_x: 3, to_y: 4 }, ["slow", "changed", "1", "0"]],
    ["move", { x: 1, y: 2 }, ["quick", "changed", "1", "0"]],
    ["scroll", { x: 1, y: 2, direction: "down" }, ["quick", "changed", "1", "0"]],
    ["type_text", { text: "pay" }, ["quick", "typed", "1", "0"]],
    ["key_press", { key: "Tab" }, ["quick", "typed", "1", "0"]],
    ["key_press", { key: "Return" }, ["slow", "changed", "1", "0"]],
    ["key_press", { key: "ctrl+KP_Enter" }, ["slow", "changed", "1", "0"]],
    ["key_press", { key: "Enter" }, ["slow", "changed", "1", "0"]],
    ["key_press", { key: "ctrl+enter" }, ["slow", "changed", "1", "0"]],
    ["run_actions", { steps: [{ action: "key", key: "Enter" }], reading: "screenshot" }, null],
  ])("%s %o is watched as %o", async (name, args, plan) => {
    const { call, sent } = computer();
    await call(name, args);
    expect(plan ? planOf(sent[0]!) : planOf(sent.at(-1)!)![0]).toEqual(plan ?? "slow");
  });

  it("says the size of the picture that comes with an input or an opened page", async () => {
    const framed = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 2, 128, 4, 0, 3]), Buffer.alloc(120)]).toString("base64");
    const { call, replies } = computer();
    replies.push({ picture: framed }, { output: JSON.stringify({ ok: true, text: "Shop" }), picture: framed });
    for (const result of [await call("click", click), await call("open_url", { url: "http://shop.example.test/" })]) {
      expect(result.content.slice(-2)).toEqual([{ type: "image", mimeType: "image/jpeg", data: framed }, { type: "text", text: "The picture is 1024x640 pixels." }]);
    }
  });

  it.each<[string, Reply, string[], number]>([
    ["nothing changed", { verdict: same }, ["Nothing changed on screen in 1.6 s. The page may still be working, so look again before you repeat this."], 0],
    ["nothing changed outside what was moving", { verdict: { ...same, stirring: true } }, ["Nothing changed in 1.6 s apart from an area that was already moving. The page may still be working, so look again before you repeat this."], 0],
    ["a small change", { verdict: small }, ["Only a small part changed in 0.4 s: x=10 y=20 width=30 height=40. Zoom there if you need to read it. The page may still be working, so look again before you repeat this."], 0],
    ["a screen still changing", { verdict: moving }, ["The screen was still changing after 4.0 s; this is it now. It may still be working, so look again before you repeat anything."], 1],
    ["a page still loading", { verdict: { ...moving, loading: true } }, ["The page was still loading after 4.0 s; this is it now. It may still be working, so look again before you repeat anything."], 1],
    ["a change beside a moving area", { verdict: { ...changed, still: box } }, ["The screen 1.6 s after this. The area at x=10 y=20 width=30 height=40 is still moving. The page may still be working, so look again before you repeat this."], 1],
    ["no verdict", { verdict: null }, [SCREEN_UNREAD], 0],
    ["a picture that never came", { verdict: changed, picture: null }, [SCREEN_UNREAD], 0],
  ])("says %s", async (_case, reply, words, pictures) => {
    const { call, replies } = computer();
    replies.push(reply);
    const result = await call("click", click);
    expect(texts(result)).toEqual([JSON.stringify(ran()), ...words]);
    expect(images(result)).toHaveLength(pictures);
    expect(result.isError).toBe(false);
  });

  it("says the screen could not be read when the computer sent no verdict at all", async () => {
    const { call, replies } = computer();
    replies.push(ran("typed"));
    expect(texts(await call("click", click))).toEqual([JSON.stringify(ran("typed")), SCREEN_UNREAD]);
  });

  it("asks a model that cannot see for words that stand alone", async () => {
    const { call, sent, state, replies } = computer();
    state.sight = "blind";
    replies.push({ verdict: changed }, { verdict: moving }, { verdict: small });
    const first = await call("click", click);
    const second = await call("scroll", { x: 1, y: 2, direction: "down" });
    const third = await call("type_text", { text: "pay" });
    expect(planOf(sent[0]!)![2]).toBe("0");
    expect([first, second, third].flatMap(images)).toEqual([]);
    expect(texts(first)[1]).toBe("The screen changed within 1.6 s, at x=10 y=20 width=30 height=40. The page may still be working, so look again before you repeat this.");
    expect(texts(second)[1]).toBe("The screen was still changing after 4.0 s. It may still be working, so look again before you repeat anything.");
    expect(texts(third)[1]).toBe("Only a small part changed in 0.4 s: x=10 y=20 width=30 height=40.");
  });

  it("adds nothing to an input that failed or was never answered", async () => {
    const { call, replies } = computer();
    const failed: ExecResult = { ok: false, exitCode: 1, stdout: "", stderr: "no such window" };
    replies.push(failed, LOST);
    expect(await call("click", click)).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify(failed) }] });
    expect(await call("key_press", { key: "Return" })).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify(LOST) }, { type: "text", text: INPUT_MAY_HAVE_HAPPENED }] });
  });
});

describe("the watcher's lines never reach the parsers", () => {
  it("leaves the tab listing and the command's own output as they were", async () => {
    const seen: unknown[] = [];
    const target: Target = { id: "ABCDEF0123456789", url: "http://shop.example.test/" };
    const listed = `${JSON.stringify([{ ...target, type: "page" }])}\n${TABS_BEFORE_MARKER}\nclicked\n${TABS_MARKER}\n${JSON.stringify([{ ...target, type: "page" }])}`;
    const { call, replies } = computer({ tabs: () => ({ choose: () => ({ avoid: [] }), seen: (listing) => { seen.push(listing); return []; }, closed: () => {} }) });
    replies.push({ output: listed });
    const result = await call("click", click);
    expect(texts(result)[0]).toBe(JSON.stringify(ran("clicked")));
    expect(seen).toEqual([{ before: [target], after: [target] }]);
    expect(JSON.stringify(result)).not.toContain("laterdog-screen");
  });

  it("reads an opened page's answer and no longer asks for a screenshot", async () => {
    const { call, replies } = computer();
    replies.push({ output: JSON.stringify({ ok: true, text: "Shop" }) }, { output: JSON.stringify({ ok: false, error: "The page did not load." }) });
    const opened = await call("open_url", { url: "http://shop.example.test/" });
    expect(texts(opened)).toEqual(["Shop. Opened in your tab.", "The screen 1.6 s after this. The page may still be working, so look again before you repeat this."]);
    expect(images(opened)).toHaveLength(1);
    expect(await call("open_url", { url: "http://shop.example.test/" })).toEqual({ isError: true, content: [{ type: "text", text: "The page did not load." }] });
  });

  it.each<[string, Reply, Sight, number]>([
    ["a picture", {}, "sees", 1],
    ["a verdict with nothing changed", { verdict: same }, "sees", 0],
    ["a verdict for a model that cannot see", {}, "blind", 0],
  ])("does not also say to inspect the screen when a browser still starting answers with %s", async (_case, reply, sight, pictures) => {
    const { call, replies, state } = computer();
    state.sight = sight;
    replies.push(reply);
    const result = await call("open_url", { url: "http://shop.example.test/" });
    expect(texts(result)).toHaveLength(2);
    expect(texts(result)[0]).toBe("Browser launch requested. Page loading is not confirmed.");
    expect(images(result)).toHaveLength(pictures);
  });

  it("is only there for inputs", async () => {
    const { call, sent } = computer();
    await call("exec", { command: "ls" });
    await call("screenshot");
    await call("zoom", { x: 0, y: 0, width: 100, height: 100 });
    await call("get_screen_size");
    expect(sent.filter((command) => command.includes("laterdog-screen"))).toEqual([]);
  });
});

describe("a person taking control while the screen is watched", () => {
  it("says the input ran and not to repeat it, with no picture and no box", async () => {
    const { call, during, state } = computer();
    during.push(() => { state.held = true; });
    const result = await call("click", click);
    expect(result).toEqual({ isError: false, content: [{ type: "text", text: JSON.stringify(ran()) }, { type: "text", text: INPUT_HELD }] });
  });

  it.each([["the gate"], ["the gate of a dog's own screen"]])("never says an input that ran was not performed, whatever %s gives as its reason", async (which) => {
    const reason = "This call was NOT performed.";
    const held = { now: false };
    const gate = async () => held.now ? { held: true, blockedReason: reason } : { held: false };
    const { call, during } = computer(which === "the gate" ? { gate } : { screenGate: gate });
    during.push(() => { held.now = true; });
    expect(texts(await call("click", click))).toEqual([JSON.stringify(ran()), INPUT_HELD]);
  });

  it("does not say to inspect a browser still starting that a person has since taken", async () => {
    const { call, during, state } = computer();
    during.push(() => { state.held = true; });
    expect(texts(await call("open_url", { url: "http://shop.example.test/" }))).toEqual(["Browser launch requested. Page loading is not confirmed.", INPUT_HELD]);
  });

  it("says an opened page ran before the person took control", async () => {
    const { call, during, state, replies } = computer();
    replies.push({ output: JSON.stringify({ ok: true, text: "Shop" }) });
    during.push(() => { state.held = true; });
    expect(texts(await call("open_url", { url: "http://shop.example.test/" }))).toEqual(["Shop. Opened in your tab.", INPUT_HELD]);
  });

  it("says the Enter of a secure fill went through before the person took control", async () => {
    const { call, during, state, replies } = computer();
    replies.push({ output: "FIELD=held\n" });
    during.push(() => { state.held = true; });
    const result = await call("fill_secure_field", { form_id: "form-1", field_id: "password", x: 10, y: 200, submit: true });
    expect(texts(result).at(-1)).toBe(INPUT_HELD);
    expect(texts(result)).toHaveLength(2);
    expect(images(result)).toEqual([]);
  });

  it("keeps the command's answer and withholds the screen when control cannot be checked afterwards", async () => {
    const { call, during, state } = computer();
    during.push(() => { state.broken = true; });
    expect(await call("click", click)).toEqual({ isError: false, content: [{ type: "text", text: JSON.stringify(ran()) }, { type: "text", text: SCREEN_UNREAD }] });
  });

  it.each(["own", "shared team"])("notices a take and hand back of the %s computer inside the wait", async (which) => {
    const control = new ComputerControl();
    const shared = which === "own" ? "dog-1" : "team-computer:crew";
    const { call, during, used } = computer({ controlEpoch: () => controlEpoch(control, "dog-1", which === "own" ? "dog-1" : "team-computer:crew") });
    during.push(() => { control.take(shared); control.release(shared); });
    const taken = await call("click", click);
    expect(control.snapshot(shared).held).toBe(false);
    expect(texts(taken)[1]).toBe(INPUT_USED);
    expect(images(taken)).toEqual([]);
    expect(used).toEqual([["click", true, "words"]]);
    expect(images(await call("click", click))).toHaveLength(1);
  });

  it("says a person used the computer, not to wait for a hand back, when they only pressed on the dog's own screen", async () => {
    const control = new ComputerControl();
    let presses = 0;
    const { call, during } = computer({ controlEpoch: () => controlEpoch(control, "dog-1", "dog-1", presses) });
    during.push(() => { presses += 1; });
    expect(texts(await call("click", click))).toEqual([JSON.stringify(ran()), INPUT_USED]);
  });

  it("says a person has the computer now when they took it during the watch and kept it", async () => {
    const control = new ComputerControl();
    const { call, during } = computer({ gate: async () => ({ held: control.snapshot("dog-1").held }), controlEpoch: () => controlEpoch(control, "dog-1", "dog-1") });
    during.push(() => { control.take("dog-1"); });
    expect(texts(await call("click", click))).toEqual([JSON.stringify(ran()), INPUT_HELD]);
  });

  it("counts a lease taken and released, and a person's press on a dog's own screen", () => {
    const control = new ComputerControl();
    const at = controlEpoch(control, "dog-1", "team-computer:crew");
    control.acquireLease("team-computer:crew", "lease-lease-lease-lease");
    control.releaseLease("team-computer:crew", "lease-lease-lease-lease");
    expect(controlEpoch(control, "dog-1", "team-computer:crew")).not.toBe(at);
    expect(control.handovers("team-computer:crew")).toBe(2);
    control.requestHelp("dog-1", "a code");
    control.dismissHelp("dog-1");
    expect(control.handovers("dog-1")).toBe(0);
    expect(controlEpoch(control, "dog-1", "dog-1", 1)).not.toBe(controlEpoch(control, "dog-1", "dog-1", 0));
  });
});

describe("a run that ends with a screenshot", () => {
  const steps = [{ action: "click", x: 10, y: 20 }, { action: "type", text: "pay" }];

  it("watches only the reading at the end, which always has one picture", async () => {
    const { call, sent, used } = computer();
    const result = await call("run_actions", { steps, reading: "screenshot" });
    expect(sent.map((command) => command.includes("laterdog-screen"))).toEqual([false, false, true]);
    expect(planOf(sent[2]!)).toEqual(["slow", "always", "1", "0"]);
    expect(sent[2]).toContain("\n(\ntrue\n)\n");
    expect(result).toEqual({ content: [
      { type: "text", text: "Done, 2 steps: click 10,20; type 3 characters." },
      { type: "image", mimeType: "image/jpeg", data: PICTURE },
      { type: "text", text: "Read after waiting 1.6 s. The page may still be working, so look again before you repeat this." },
    ] });
    expect(used.at(-2)).toEqual(["screenshot", true, "picture"]);
  });

  it("reads once for a model that cannot see", async () => {
    const { call, sent, state } = computer();
    state.sight = "blind";
    const result = await call("run_actions", { steps, reading: "screenshot" });
    expect(sent).toHaveLength(3);
    expect(planOf(sent[2]!)).toEqual(["slow", "always", "1", "0"]);
    expect(images(result)).toEqual([PICTURE]);
  });

  it("waits less when no step sends anything", async () => {
    const { call, sent } = computer();
    await call("run_actions", { steps: [{ action: "type", text: "pay" }], reading: "screenshot" });
    expect(planOf(sent[1]!)![0]).toBe("quick");
  });

  it("falls back to today's screenshot when the screen could not be watched", async () => {
    const { call, sent, replies, used } = computer();
    replies.push(ran(), ran(), ran());
    const result = await call("run_actions", { steps, reading: "screenshot" });
    expect(sent.at(-1)).toBe(SCREENSHOT_COMMAND);
    expect(images(result)).toEqual([PICTURE]);
    expect(used.at(-2)).toEqual(["screenshot", true]);
  });

  it("gives no picture when a person took control during the reading", async () => {
    const { call, during, state } = computer();
    during.push(() => {}, () => {}, () => { state.held = true; });
    const result = await call("run_actions", { steps, reading: "screenshot" });
    expect(images(result)).toEqual([]);
    expect(texts(result)).toEqual(["Done, 2 steps: click 10,20; type 3 characters.", READING_HELD]);
  });

  it("asks for a screenshot now when a person used the computer during the reading and no longer holds it", async () => {
    const control = new ComputerControl();
    const { call, during } = computer({ controlEpoch: () => controlEpoch(control, "dog-1", "dog-1") });
    during.push(() => {}, () => {}, () => { control.take("dog-1"); control.release("dog-1"); });
    const result = await call("run_actions", { steps, reading: "screenshot" });
    expect(images(result)).toEqual([]);
    expect(texts(result)).toEqual(["Done, 2 steps: click 10,20; type 3 characters.", READING_USED]);
  });
});

describe("filling a secure field", () => {
  const fill = { form_id: "form-1", field_id: "password", x: 10, y: 200 };
  const expected = (submit: boolean) => secureFillCommand({ host: "shop.example.test", x: 10, y: 200, value: "fixture-only-4417", submit, fullSize: false, label: "Password", secret: true });

  it("shows the screen after a submit that landed", async () => {
    const { call, sent, replies, used } = computer();
    replies.push({ output: "FIELD=held\n" });
    const result = await call("fill_secure_field", { ...fill, submit: true });
    expect(sent[0]).toContain(expected(true));
    expect(texts(result)[0]).toBe("Typed Password into the page on shop.example.test and pressed Enter. The value was not given to you: do not read it off the page or repeat it. Every field in this form is now typed. When you know what the site did, tell later.dog with secure_form_result.");
    expect(texts(result)[1]).toContain("The screen 1.6 s after this.");
    expect(images(result)).toEqual([PICTURE]);
    expect(used).toEqual([["fill_secure_field", true, "picture"]]);
  });

  it("adds no request to take a look when more fields are left to type", async () => {
    const { call, replies } = computer({ secureForms: { ...desk, typed: () => ({ last: false }) } });
    replies.push({ output: "FIELD=held\n", verdict: same });
    expect(texts(await call("fill_secure_field", { ...fill, submit: true }))).toEqual([
      "Typed Password into the page on shop.example.test and pressed Enter. The value was not given to you: do not read it off the page or repeat it.",
      "Nothing changed on screen in 1.6 s. The page may still be working, so look again before you repeat this.",
    ]);
  });

  it.each([["FIELD=mismatch\n"], ["FIELD=held\nENTER=withheld\n"], ["FIELD=chosen-type\n"], [""]])("shows nothing after %o", async (output) => {
    const { call, replies } = computer();
    replies.push({ output });
    const result = await call("fill_secure_field", { ...fill, submit: true });
    expect(result.content).toHaveLength(1);
  });

  it("leaves a fill without a submit exactly as it was", async () => {
    const { call, sent, replies } = computer();
    replies.push(ran("FIELD=held\n"));
    const result = await call("fill_secure_field", fill);
    expect(sent).toEqual([expected(false)]);
    expect(result.content).toHaveLength(1);
  });
});

describe("an input that was never answered stays held until the dog has really seen the screen", () => {
  const lose = async () => {
    const made = computer();
    made.replies.push(LOST);
    await made.call("click", click);
    return made;
  };
  const refused = { isError: true, content: [{ type: "text", text: UNANSWERED_INPUT_TEXT }] };

  it.each<[string, string, Record<string, unknown>, Reply, Sight]>([
    ["a small typed change", "key_press", { key: "Tab" }, { verdict: small }, "sees"],
    ["nothing changed", "scroll", { x: 1, y: 2, direction: "down" }, { verdict: same }, "sees"],
    ["a screen still moving", "scroll", { x: 1, y: 2, direction: "down" }, { verdict: moving }, "sees"],
    ["an unread screen", "scroll", { x: 1, y: 2, direction: "down" }, { verdict: null }, "sees"],
    ["a picture for a model that cannot see", "scroll", { x: 1, y: 2, direction: "down" }, {}, "blind"],
    ["a picture for a model not known to see", "scroll", { x: 1, y: 2, direction: "down" }, {}, "unsure"],
  ])("still refuses the same click after %s", async (_case, name, args, reply, sight) => {
    const { call, replies, state, sent } = await lose();
    state.sight = sight;
    replies.push(reply);
    await call(name, args);
    expect(await call("click", click)).toEqual(refused);
    expect(sent).toHaveLength(2);
  });

  it("lets it through once a settled picture reached a model that sees", async () => {
    const { call, sent } = await lose();
    await call("scroll", { x: 1, y: 2, direction: "down" });
    expect((await call("click", click)).isError).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it("lets it through once a run's closing picture reached a model that sees", async () => {
    const { call, sent } = await lose();
    await call("run_actions", { steps: [{ action: "type", text: "pay" }], reading: "screenshot" });
    expect((await call("click", click)).isError).toBe(false);
    expect(sent).toHaveLength(4);
  });
});

describe("what a turn is counted as having seen", () => {
  it("counts a picture as seen and words apart", () => {
    const ended: ScreenTurn[] = [];
    const checks = createScreenChecks((turn) => ended.push(turn));
    checks.used("t1", "dog-1", "click", true, "picture");
    checks.used("t1", "dog-1", "type_text", true, "words");
    checks.used("t1", "dog-1", "key_press", true, "words");
    checks.used("t1", "dog-1", "scroll", true, "words");
    checks.used("t2", "dog-1", "click", true, "words");
    checks.used("t2", "dog-1", "open_url", true, "picture");
    checks.ended("t1");
    checks.ended("t2");
    expect(ended).toEqual([
      { botId: "dog-1", inputs: 3, unseen: 2, observed: 1, told: 3 },
      { botId: "dog-1", inputs: 1, unseen: 0, observed: 1, told: 1 },
    ]);
  });
});

describe("a picture that came with an input", () => {
  it("is looked at by the dog, not posted into the chat, for every tool that can return one", () => {
    const sample = { x: 1, y: 1, key: "Return", text: "a" };
    const pictured = CLOUD_COMPUTER_TOOLS.map((tool) => tool.name)
      .filter((name) => watchPlan(name, sample) !== null || ["screenshot", "zoom", "run_actions", "fill_secure_field"].includes(name));
    expect(pictured).toEqual(expect.arrayContaining(["click", "move", "drag", "type_text", "key_press", "scroll", "open_url"]));
    const rows = pictured.map((name) => ({ kind: "activity", tool: { name, itemId: name } })) as unknown as Parameters<typeof lookedAtImage>[0];
    expect(pictured.filter((name) => !lookedAtImage(rows, name, true))).toEqual([]);
    expect(pictured.filter((name) => !lookedAtImage(rows, name))).toEqual(["move"]);
  });
});

describe("what the dog is told and which models count", () => {
  it("adds one sentence for a computer that answers with the screen, and nothing otherwise", () => {
    expect(computerPrompt("box", { settledInputs: false })).toBe(computerPrompt("box"));
    expect(computerPrompt("box")).not.toContain(SETTLED_INPUTS_PROMPT);
    expect(computerPrompt("box", { settledInputs: true }).replace(SETTLED_INPUTS_PROMPT, "")).toBe(computerPrompt("box"));
    expect(computerPrompt("local", { settledInputs: true })).toBe(computerPrompt("local"));
  });

  it.each<[string | undefined, string | undefined, Sight]>([
    ["claudeAgent", "claude-sonnet-5-5", "sees"],
    ["codex", "gpt-5.5", "sees"],
    ["codex", "gpt-oss-120b", "blind"],
    ["laterdogAi", "gpt-oss-120b", "blind"],
    ["openai-compat", "openai/gpt-oss-120b", "blind"],
    ["cerebras", "llama-3.3-70b", "blind"],
    ["laterdogAi", "kimi-k2.6", "unsure"],
    ["claudeAgent", "glm-5.3", "unsure"],
    [undefined, undefined, "unsure"],
  ])("%s with %s %s", (driver, model, sight) => {
    expect(modelSight(driver, model)).toBe(sight);
  });
});
