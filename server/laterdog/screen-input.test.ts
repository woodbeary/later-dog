import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { cloudComputerRpc } from "../cloud-computer-tools.ts";
import { INPUT_MAY_HAVE_HAPPENED, screenInputs, UNANSWERED_INPUT_TEXT } from "./screen-input.ts";
import type { ExecResult } from "./page-tools.ts";
import { openUnansweredCommands, SCREEN_HOLD_MS } from "./unanswered-commands.ts";

const cfg = { box: { token: "synthetic-box-key" } } as AppConfig;
const LOST: ExecResult = { ok: false, exitCode: null, stdout: "", stderr: "The personal box did not answer." };
const REFUSED: ExecResult = { ...LOST, refused: true };
const RAN: ExecResult = { ok: true, exitCode: 0, stdout: "", stderr: "" };

const PICTURE: ExecResult = { ...RAN, stdout: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(118)]).toString("base64") };

function desk(file = join(mkdtempSync(join(tmpdir(), "screen-input-")), "unanswered-commands.json"), settings: AppConfig = cfg) {
  const clock = { at: 1_000_000, computer: "bx_23456789" };
  const store = openUnansweredCommands(file, { now: () => clock.at });
  const commands = store.for("dog-1");
  const answers: ExecResult[] = [];
  const sent: string[] = [];
  const during: Array<() => void> = [];
  const call = async (name: string, args: Record<string, unknown> = {}, signal = new AbortController().signal) => {
    const result = await cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
      cfg: settings, boxId: () => clock.computer, signal, gate: async () => ({ held: false }), assertActive: () => {}, commands,
      screen: async (command) => {
        sent.push(command);
        during.shift()?.();
        return answers.shift() ?? RAN;
      },
    });
    if (!("content" in result)) throw new Error("no content");
    return { isError: result.isError === true, text: result.content.map((part) => "text" in part ? part.text : "").join("\n") };
  };
  return { call, answers, sent, during, clock, file, settled: () => store.settled() };
}

describe("screen input whose answer never came", () => {
  it.each([
    ["click", { x: 10, y: 20 }],
    ["drag", { x: 1, y: 2, to_x: 3, to_y: 4 }],
    ["type_text", { text: "pay" }],
    ["key_press", { key: "Return" }],
  ])("%s says it may have happened, then is held back once", async (name, args) => {
    const { call, answers, sent } = desk();
    answers.push(LOST);
    const lost = await call(name, args);
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain(INPUT_MAY_HAVE_HAPPENED);
    expect(sent).toHaveLength(1);
    expect(await call(name, args)).toEqual({ isError: true, text: UNANSWERED_INPUT_TEXT });
    expect(sent).toHaveLength(1);
    expect((await call(name, args)).isError).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("holds back only the same action", async () => {
    const { call, answers, sent } = desk();
    answers.push(LOST);
    await call("click", { x: 10, y: 20 });
    expect((await call("click", { x: 11, y: 20 })).isError).toBe(false);
    expect((await call("key_press", { key: "Return" })).isError).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it("holds nothing back after an answer, or a refusal before the computer got it", async () => {
    const { call, answers, sent } = desk();
    answers.push(RAN, REFUSED);
    for (let turn = 0; turn < 3; turn += 1) await call("click", { x: 10, y: 20 });
    expect(sent).toHaveLength(3);
  });

  it("does not hold back looking or pointing", async () => {
    const { call, answers, sent } = desk();
    answers.push(LOST, LOST, LOST, LOST);
    await call("move", { x: 1, y: 1 });
    await call("move", { x: 1, y: 1 });
    await call("scroll", { x: 1, y: 1, direction: "down" });
    await call("scroll", { x: 1, y: 1, direction: "down" });
    expect(sent).toHaveLength(4);
  });

  it("lets the same action through once the dog has looked", async () => {
    const { call, answers, sent } = desk();
    answers.push(LOST, PICTURE);
    await call("key_press", { key: "Return" });
    expect((await call("screenshot")).isError).toBe(false);
    expect((await call("key_press", { key: "Return" })).isError).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it("keeps holding when the look failed", async () => {
    const { call, answers } = desk();
    answers.push(LOST, LOST);
    await call("click", { x: 10, y: 20 });
    expect((await call("screenshot")).isError).toBe(true);
    expect((await call("click", { x: 10, y: 20 })).text).toBe(UNANSWERED_INPUT_TEXT);
  });

  it("forgets a hold after a quarter of an hour", async () => {
    const { call, answers, sent, clock } = desk();
    answers.push(LOST);
    await call("click", { x: 10, y: 20 });
    clock.at += SCREEN_HOLD_MS + 1;
    expect((await call("click", { x: 10, y: 20 })).isError).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("still holds on the box screen after the turn picks up a cloud computer", async () => {
    const { call, answers, sent, clock } = desk();
    answers.push(LOST);
    await call("click", { x: 10, y: 20 });
    clock.computer = "bx_98765432";
    expect((await call("click", { x: 10, y: 20 })).text).toBe(UNANSWERED_INPUT_TEXT);
    expect(sent).toHaveLength(1);
  });

  it("keeps one computer's hold apart from another's, so a look at one does not lift the other's", async () => {
    const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "screen-input-two-")), "unanswered-commands.json")).for("dog-1");
    const click = async (computer: string, answer: ExecResult) => {
      const inputs = screenInputs(commands, computer, () => true);
      const result = await inputs.step("click", { x: 10, y: 20 }, async (ticket) => {
        await ticket?.send();
        ticket?.saw(answer);
        return { isError: !answer.ok };
      });
      await inputs.settle(true);
      return result;
    };
    const look = async (computer: string) => {
      const inputs = screenInputs(commands, computer, () => true);
      await inputs.step("screenshot", {}, async () => ({ isError: false }));
      await inputs.settle(true);
    };
    await click("bx_one", LOST);
    expect(await click("bx_two", RAN)).toEqual({ isError: false });
    await look("bx_two");
    expect(await click("bx_one", RAN)).toMatchObject({ content: [{ text: UNANSWERED_INPUT_TEXT }] });
  });

  it("keeps a hold across a restart, and a look still lifts it", async () => {
    const before = desk();
    before.answers.push(LOST, LOST);
    await before.call("click", { x: 10, y: 20 });
    await before.call("click", { x: 30, y: 40 });
    await before.settled();
    const after = desk(before.file);
    expect((await after.call("click", { x: 10, y: 20 })).text).toBe(UNANSWERED_INPUT_TEXT);
    after.answers.push(PICTURE);
    await after.call("screenshot");
    expect((await after.call("click", { x: 30, y: 40 })).isError).toBe(false);
  });

  it("tells the caller of each action it ran, the steps of a run included, and none it held back", async () => {
    const seen: string[] = [];
    const inputs = screenInputs(undefined, "bx_one", () => true, (tool, ok) => seen.push(`${tool} ${ok}`));
    await inputs.step("click", {}, async () => ({ isError: false }));
    await expect(inputs.step("key_press", { key: "Return" }, async () => { throw new Error("lost"); })).rejects.toThrow("lost");
    await inputs.step("screenshot", {}, async () => ({ isError: true }));
    expect(seen).toEqual(["click true", "key_press false", "screenshot false"]);
  });

  it("holds a lost step of a run back, both inside a run and on its own", async () => {
    const { call, answers, sent } = desk();
    answers.push(LOST);
    const run = { steps: [{ action: "click", x: 10, y: 20 }], reading: "screenshot" };
    expect((await call("run_actions", run)).text).toContain(INPUT_MAY_HAVE_HAPPENED);
    expect((await call("run_actions", run)).text).toContain(UNANSWERED_INPUT_TEXT);
    expect(sent.filter((command) => command.includes("xdotool click"))).toHaveLength(1);
    expect((await call("click", { x: 10, y: 20 })).isError).toBe(false);
  });

  it("lifts the hold when a run ends by showing the dog the screen", async () => {
    const { call, answers, sent } = desk(undefined, { ...cfg, features: { settledInputs: false } });
    answers.push(LOST, PICTURE);
    const run = { steps: [{ action: "click", x: 10, y: 20 }], reading: "screenshot" };
    expect((await call("run_actions", run)).text).toContain(INPUT_MAY_HAVE_HAPPENED);
    expect((await call("click", { x: 10, y: 20 })).isError).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it("holds an action back when the turn stopped before the dog saw its answer", async () => {
    const { call, sent, during } = desk();
    const stop = new AbortController();
    during.push(() => stop.abort());
    await expect(call("click", { x: 5, y: 5 }, stop.signal)).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect(await call("click", { x: 5, y: 5 })).toEqual({ isError: true, text: UNANSWERED_INPUT_TEXT });
  });

  it("holds the answered steps of a run that stopped before the dog saw the run's answer", async () => {
    const { call, sent } = desk();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    const run = { steps: [{ action: "click", x: 10, y: 20 }, { action: "wait", ms: 2_000 }], reading: "screenshot" };
    await expect(call("run_actions", run, stop.signal)).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect((await call("click", { x: 10, y: 20 })).text).toBe(UNANSWERED_INPUT_TEXT);
  });
});
