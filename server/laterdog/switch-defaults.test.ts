import { describe, expect, it } from "vitest";

import { cloudComputerRpc, CLOUD_COMPUTER_TOOLS } from "../cloud-computer-tools.ts";
import { clickGuardEnabled, clickWatchEnabled, desktopToolsEnabled, keyWatchEnabled, parseConfigPatch, settledInputsEnabled, type AppConfig } from "../config.ts";
import { computerPrompt, SETTLED_INPUTS_PROMPT } from "../system-prompt.ts";
import { PAGE_FIRST_PROMPT, PAGE_TOOLS, pageToolsEnabled, type ExecResult } from "./page-tools.ts";
import { pointerTo, scaled } from "./screen-scale.ts";

const switches = [
  ["pageTools", pageToolsEnabled],
  ["settledInputs", settledInputsEnabled],
  ["clickWatch", clickWatchEnabled],
] as const;

const CLICK = scaled(`${pointerTo(10, 20)} && xdotool click --repeat 1 --delay 100 1`);
const OWN_COMPUTER = "cmp_abcdefghij23";
const allOff = { pageTools: false, settledInputs: false, clickWatch: false };

async function computer(features?: AppConfig["features"]) {
  const sent: string[] = [];
  const rpc = (method: string, params: Record<string, unknown> = {}) => cloudComputerRpc({ method, params }, {
    cfg: (features ? { features } : {}) as AppConfig,
    boxId: () => OWN_COMPUTER,
    signal: new AbortController().signal,
    gate: async () => ({ held: false }),
    assertActive: () => {},
    chat: { threadId: "thread-1", botId: "dog-1" },
    screen: async (command): Promise<ExecResult> => {
      sent.push(command);
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const listed = await rpc("tools/list") as { tools: Array<{ name: string }> };
  const click = () => rpc("tools/call", { name: "click", arguments: { x: 10, y: 20 } });
  return { tools: listed.tools.map((tool) => tool.name), click, sent };
}

describe.each(switches)("the %s switch", (name, enabled) => {
  it("is on until it is set to false", () => {
    for (const cfg of [{}, { features: {} }, { features: { [name]: true } }, { features: { browser: true } }]) {
      expect(enabled(cfg as AppConfig)).toBe(true);
    }
    expect(enabled({ features: { [name]: false } } as AppConfig)).toBe(false);
    for (const [other] of switches.filter(([other]) => other !== name)) {
      expect(enabled({ features: { [other]: false } } as AppConfig)).toBe(true);
    }
  });
});

describe.each([
  ["clickGuard", clickGuardEnabled],
  ["keyWatch", keyWatchEnabled],
  ["desktopTools", desktopToolsEnabled],
] as const)("the %s switch", (name, enabled) => {
  it("stays off until it is set to true", () => {
    for (const cfg of [{}, { features: {} }, { features: { [name]: false } }, { features: { [name]: "true" } }, { features: { [name]: 1 } }, { features: { clickWatch: true } }]) {
      expect(enabled(cfg as AppConfig)).toBe(false);
    }
    expect(enabled({ features: { [name]: true } } as AppConfig)).toBe(true);
    expect(parseConfigPatch({ features: { [name]: true } }).features).toEqual({ [name]: true });
  });
});

describe("a cloud computer with no switch saved", () => {
  const names = CLOUD_COMPUTER_TOOLS.map((tool) => tool.name);

  it("offers the page tools, and watches a click and its target", async () => {
    const made = await computer();
    expect(made.tools).toEqual([...names, ...PAGE_TOOLS.map((tool) => tool.name)]);
    await made.click();
    expect(made.sent).toHaveLength(1);
    expect(made.sent[0]).toContain("@@laterdog-screen ");
    expect(made.sent[0]).toContain(CLICK);
  });

  it("sends today's click and offers today's tools once all three are set to false", async () => {
    const made = await computer(allOff);
    expect(made.tools).toEqual(names);
    await made.click();
    expect(made.sent).toEqual([CLICK]);
  });
});

describe("where there is no cloud computer", () => {
  it("tells a dog on this Mac, or with no computer, nothing new", () => {
    for (const options of [{ pageTools: true, settledInputs: true }, { pageTools: false, settledInputs: false }]) {
      expect(computerPrompt("local", options)).toBe(computerPrompt("local"));
      expect(computerPrompt(null, options)).toBe("");
    }
    expect(computerPrompt("local")).not.toContain(PAGE_FIRST_PROMPT);
    expect(computerPrompt("local")).not.toContain(SETTLED_INPUTS_PROMPT);
  });
});
