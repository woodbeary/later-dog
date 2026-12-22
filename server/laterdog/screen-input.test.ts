import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { cloudComputerRpc } from "../cloud-computer-tools.ts";
import { INPUT_MAY_HAVE_HAPPENED, UNANSWERED_INPUT_TEXT } from "./screen-input.ts";
import type { ExecResult } from "./page-tools.ts";
import { openUnansweredCommands } from "./unanswered-commands.ts";

const cfg = { box: { token: "synthetic-box-key" } } as AppConfig;
const LOST: ExecResult = { ok: false, exitCode: null, stdout: "", stderr: "The personal box did not answer." };
const REFUSED: ExecResult = { ...LOST, refused: true };
const RAN: ExecResult = { ok: true, exitCode: 0, stdout: "", stderr: "" };

function desk() {
  const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "screen-input-")), "unanswered-commands.json")).for("dog-1");
  const answers: ExecResult[] = [];
  const sent: string[] = [];
  const during: Array<() => void> = [];
  const call = async (name: string, args: Record<string, unknown> = {}, signal = new AbortController().signal) => {
    const result = await cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
      cfg, boxId: () => "bx_23456789", signal, gate: async () => ({ held: false }), assertActive: () => {}, commands,
      screen: async (command) => {
        sent.push(command);
        during.shift()?.();
        return answers.shift() ?? RAN;
      },
    });
    if (!("content" in result)) throw new Error("no content");
    return { isError: result.isError === true, text: result.content.map((part) => "text" in part ? part.text : "").join("\n") };
  };
  return { call, answers, sent, during };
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

  it("holds a lost step of a run back, both inside a run and on its own", async () => {
    const { call, answers, sent } = desk();
    answers.push(LOST);
    const run = { steps: [{ action: "click", x: 10, y: 20 }], reading: "screenshot" };
    expect((await call("run_actions", run)).text).toContain(INPUT_MAY_HAVE_HAPPENED);
    const after = sent.length;
    expect((await call("run_actions", run)).text).toContain(UNANSWERED_INPUT_TEXT);
    expect(sent.filter((command) => command.includes("xdotool click"))).toHaveLength(1);
    expect(sent.length).toBeGreaterThan(after);
    expect((await call("click", { x: 10, y: 20 })).isError).toBe(false);
  });

  it("holds an action back when the turn stopped before the dog saw its answer", async () => {
    const { call, sent, during } = desk();
    const stop = new AbortController();
    during.push(() => stop.abort());
    await expect(call("click", { x: 5, y: 5 }, stop.signal)).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect(await call("click", { x: 5, y: 5 })).toEqual({ isError: true, text: UNANSWERED_INPUT_TEXT });
  });
});
