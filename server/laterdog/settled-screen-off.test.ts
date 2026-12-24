import { describe, expect, it } from "vitest";
import { cloudComputerRpc } from "../cloud-computer-tools.ts";
import type { AppConfig } from "../config.ts";
import { withTabListing } from "./cloud-tabs.ts";
import { keyPressCommand } from "./key-names.ts";
import { openUrlCommand, type ExecResult } from "./page-tools.ts";
import { dragOnto, insidePicture, pointerTo, scaled, SCREENSHOT_COMMAND } from "./screen-scale.ts";
import { secureFillCommand, type SecureFormDesk } from "./secure-form.ts";

const ran = (stdout = ""): ExecResult => ({ ok: true, exitCode: 0, stdout, stderr: "" });
const PICTURE = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(118)]).toString("base64");
const said = (stdout = "") => [{ type: "text", text: JSON.stringify(ran(stdout)) }];

const desk: SecureFormDesk = {
  open: () => ({ formId: "form-1" }),
  field: () => ({ ok: true, id: "password", host: "shop.example.test", label: "Password", value: "fixture-only-4417", secret: true }),
  typed: () => ({ last: true }),
  result: () => ({ ok: true, text: "noted" }),
};

async function call(features: AppConfig["features"], name: string, args: Record<string, unknown>, answer: (command: string) => ExecResult = () => ran()) {
  const sent: string[] = [];
  const used: unknown[][] = [];
  let gates = 0;
  const result = await cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
    cfg: { features } as AppConfig,
    boxId: () => "bx_23456789",
    signal: new AbortController().signal,
    gate: async () => { gates += 1; return { held: false }; },
    assertActive: () => {},
    secureForms: desk,
    used: (...report) => { used.push(report); },
    screen: async (command) => { sent.push(command); return answer(command); },
  });
  return { result, sent, used, gates };
}

const quoted = (value: string) => `'${value}'`;
const inputs: Array<[string, Record<string, unknown>, string]> = [
  ["click", { x: 10, y: 20 }, scaled(`${pointerTo(10, 20)} && xdotool click --repeat 1 --delay 100 1`)],
  ["move", { x: 10, y: 20 }, scaled(pointerTo(10, 20))],
  ["drag", { x: 1, y: 2, to_x: 3, to_y: 4 }, scaled(`${insidePicture(3, 4)} && ${pointerTo(1, 2)} && xdotool mousedown 1 && { { ${dragOnto(3, 4)}; } || { xdotool mouseup 1; echo "The drag did not finish." >&2; false; }; } && xdotool mouseup 1`)],
  ["type_text", { text: "pay" }, `printf %s ${quoted(Buffer.from("pay").toString("base64"))} | base64 -d | xclip -selection clipboard && xdotool key --clearmodifiers ctrl+v`],
  ["key_press", { key: "Return" }, keyPressCommand("Return")],
  ["key_press", { key: "Tab" }, keyPressCommand("Tab")],
  ["scroll", { x: 10, y: 20, direction: "down" }, scaled(`${pointerTo(10, 20)} && xdotool click --repeat 3 --delay 80 5`)],
];

describe.each<[string, AppConfig["features"], boolean]>([
  ["set to false", { settledInputs: false }, true],
  ["set to false with the page tools and click watch set to false", { settledInputs: false, pageTools: false, clickWatch: false }, false],
])("with settled inputs %s", (_label, features, masked) => {
  it.each(inputs)("%s sends today's command once and answers with today's result", async (name, args, command) => {
    const made = await call(features, name, args);
    expect(made.sent).toEqual([command]);
    expect(made.result).toEqual({ isError: false, content: said() });
    expect(made.used).toEqual([[name, true]]);
    expect(made.gates).toBe(1);
  });

  it("keeps the wording an opened page had", async () => {
    const answer = () => ran(JSON.stringify({ ok: true, text: "Shop" }));
    const made = await call(features, "open_url", { url: "http://shop.example.test/" }, answer);
    expect(made.sent).toEqual([openUrlCommand("http://shop.example.test/", undefined, false, masked)]);
    expect(made.result).toEqual({ content: [{ type: "text", text: "Shop. Opened in your tab; take a screenshot to see it before acting." }] });
  });

  it("keeps the wording a browser still starting had", async () => {
    const made = await call(features, "open_url", { url: "http://shop.example.test/" });
    expect(made.result).toEqual({ content: [{ type: "text", text: "Browser launch requested. Page loading is not confirmed; inspect the screen before continuing." }] });
  });

  it("ends a run with one screenshot and no wait", async () => {
    const made = await call(features, "run_actions", { steps: [{ action: "key", key: "Return" }], reading: "screenshot" }, (command) => ran(command === SCREENSHOT_COMMAND ? PICTURE : ""));
    expect(made.sent).toEqual([keyPressCommand("Return"), SCREENSHOT_COMMAND]);
    expect(made.result).toEqual({ content: [{ type: "text", text: "Done, 1 steps: key Return." }, { type: "image", mimeType: "image/jpeg", data: PICTURE }] });
    expect(made.used).toEqual([["key_press", true], ["screenshot", true], ["run_actions", true]]);
    expect(made.gates).toBe(3);
  });

  it("fills a secure field and submits it with today's command and words", async () => {
    const made = await call(features, "fill_secure_field", { form_id: "form-1", field_id: "password", x: 10, y: 200, submit: true }, () => ran("FIELD=held\n"));
    expect(made.sent).toEqual([secureFillCommand({ host: "shop.example.test", x: 10, y: 200, value: "fixture-only-4417", submit: true, fullSize: false, label: "Password", secret: true })]);
    expect(made.result).toEqual({ content: [{ type: "text", text: "Typed Password into the page on shop.example.test and pressed Enter. The value was not given to you: do not read it off the page or repeat it. Every field in this form is now typed. Take a screenshot to check the page, then tell later.dog what the site did with secure_form_result." }] });
    expect(made.used).toEqual([]);
    expect(made.gates).toBe(1);
  });
});

describe("what surrounds an input when the command tracks tabs", () => {
  it("wraps nothing but the tab listing", async () => {
    const sent: string[] = [];
    await cloudComputerRpc({ method: "tools/call", params: { name: "click", arguments: { x: 10, y: 20 } } }, {
      cfg: { features: { settledInputs: false } } as AppConfig,
      boxId: () => "bx_23456789",
      signal: new AbortController().signal,
      gate: async () => ({ held: false }),
      assertActive: () => {},
      tabs: () => ({ choose: () => ({ avoid: [] }), seen: () => [], closed: () => {} }),
      screen: async (command) => { sent.push(command); return ran(); },
    });
    expect(sent).toEqual([withTabListing(scaled(`${pointerTo(10, 20)} && xdotool click --repeat 1 --delay 100 1`))]);
  });
});
