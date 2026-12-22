import { describe, expect, it } from "vitest";
import { createScreenChecks, type ScreenTurn } from "./screen-checks.ts";

function checks() {
  const ended: ScreenTurn[] = [];
  return { ended, tracker: createScreenChecks((turn) => ended.push(turn)) };
}

describe("whether a turn looked after what it did on the screen", () => {
  it("counts inputs that nothing was seen after", () => {
    const { tracker, ended } = checks();
    for (const tool of ["click", "screenshot", "type_text", "key_press"]) tracker.used("t1", "dog-1", tool, true);
    tracker.ended("t1");
    expect(ended).toEqual([{ botId: "dog-1", inputs: 3, unseen: 2 }]);
  });

  it("is settled by a look that worked, and not by one that failed", () => {
    const { tracker, ended } = checks();
    tracker.used("t1", "dog-1", "click", true);
    tracker.used("t1", "dog-1", "screenshot", false);
    tracker.used("t2", "dog-1", "click", true);
    tracker.used("t2", "dog-1", "page_read", true);
    tracker.ended("t1");
    tracker.ended("t2");
    expect(ended.map((turn) => turn.unseen)).toEqual([1, 0]);
  });

  it("says nothing about a turn that did nothing on the screen, and reports each turn once", () => {
    const { tracker, ended } = checks();
    tracker.used("t1", "dog-1", "screenshot", true);
    tracker.used("t1", "dog-1", "exec", true);
    tracker.ended("t1");
    tracker.used("t2", "dog-1", "drag", false);
    tracker.ended("t2");
    tracker.ended("t2");
    expect(ended).toEqual([{ botId: "dog-1", inputs: 1, unseen: 1 }]);
  });
});
