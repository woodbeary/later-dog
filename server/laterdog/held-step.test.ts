import { describe, expect, it } from "vitest";
import { heldBack } from "./held-step.ts";
import { sleepPollText } from "./sleep-poll.ts";
import { FILES_STILL_SAVING } from "./tool-fence.ts";
import { HAND_OFF_NOW, HAND_OFF_NOW_AFTER_REPLY, HAND_OFF_NOW_SWARM, HAND_OFF_NOW_SWARM_AFTER_REPLY, HELPER_IN_BACKGROUND, HELPER_IN_BACKGROUND_AFTER_REPLY, REPLY_FIRST_HELD } from "./turn-shape.ts";

const refused = (tool: string, reason: string) => `PreToolUse:${tool} hook error: ${reason}`;

describe("a step later.dog held back", () => {
  it.each([REPLY_FIRST_HELD, HAND_OFF_NOW, HAND_OFF_NOW_AFTER_REPLY, HAND_OFF_NOW_SWARM, HAND_OFF_NOW_SWARM_AFTER_REPLY, HELPER_IN_BACKGROUND, HELPER_IN_BACKGROUND_AFTER_REPLY, FILES_STILL_SAVING, sleepPollText(90)])("is known by its own words: %s", (reason) => {
    expect(heldBack(refused("Read", reason))).toBe(true);
    expect(heldBack(refused("mcp__dog__ask_user", reason))).toBe(true);
  });

  it("is not a step that ran and failed, or one another hook refused", () => {
    expect(heldBack("File does not exist. Note: your current working directory is /work.")).toBe(false);
    expect(heldBack(refused("Bash", "exit 2"))).toBe(false);
    expect(heldBack("Not run: said by a program the dog ran")).toBe(false);
    expect(heldBack(undefined)).toBe(false);
  });
});
