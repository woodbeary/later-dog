import { describe, expect, it } from "vitest";
import { EngineStartTimeline } from "./engine-start-timeline.ts";

describe("engine start timeline", () => {
  it("says where the time went between launch and first words, once", () => {
    let now = 1_000;
    const timeline = new EngineStartTimeline(() => now);
    timeline.mark("ready");
    timeline.launched();
    now += 1_200; timeline.toolServerOpened();
    now += 300; timeline.toolServerOpened();
    now += 500; timeline.mark("first output");
    now += 100; timeline.hookAnswered(40);
    now += 200; timeline.hookAnswered(250);
    now += 400; timeline.mark("ready");
    now += 3_000; timeline.mark("model answered");
    now += 700;
    expect(timeline.firstWords()).toBe("first words 6.4 s after launch (2 tool servers opened 1.2 s to 1.5 s, first hook 2.1 s, 2 answered in 0.3 s at most, first output 2.0 s, ready 2.7 s, model answered 5.7 s)");
    now += 5_000;
    expect(timeline.firstWords()).toBeNull();
  });

  it("stays quiet for an engine that was never launched", () => {
    const timeline = new EngineStartTimeline(() => 0);
    timeline.toolServerOpened();
    expect(timeline.firstWords()).toBeNull();
  });
});
