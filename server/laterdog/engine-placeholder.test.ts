import { describe, expect, it } from "vitest";
import { enginePlaceholder } from "./engine-placeholder.ts";
import { HELPER_WORKING_STOP } from "./turn-shape.ts";

const model = { model: "claude-opus-5-5" };
const notice = `PostToolUse:SendMessage hook stopped continuation: ${HELPER_WORKING_STOP}`;

describe("words the engine writes for itself", () => {
  it("never shows the stop notice a model recites back, for any hand-off tool", () => {
    expect(enginePlaceholder(model, notice)).toBe(true);
    expect(enginePlaceholder(model, `\n${notice}\n`)).toBe(true);
    expect(enginePlaceholder(model, `PostToolUse:Agent hook stopped continuation: ${HELPER_WORKING_STOP}`)).toBe(true);
    expect(enginePlaceholder(undefined, notice)).toBe(true);
  });

  it("keeps a reply that talks about the notice or carries another reason", () => {
    for (const said of [
      `You saw "${notice}" because of a bug I fixed.`,
      `${notice}\nHere is what happened.`,
      "PostToolUse:SendMessage hook stopped continuation: the tests failed",
      "Your helper has the work; I will tell you when it is done.",
    ]) expect(enginePlaceholder(model, said)).toBe(false);
  });

  it("hides the engine's empty reply only when the engine wrote it", () => {
    expect(enginePlaceholder({ model: "<synthetic>" }, "No response requested.")).toBe(true);
    expect(enginePlaceholder(model, "No response requested.")).toBe(false);
  });
});
