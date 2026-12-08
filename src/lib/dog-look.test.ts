// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DogState } from "./mascot";
import { dogLook, FRESH_LOOK_MS, freshChange, useDogLook, type DogLook } from "./dog-look";

describe("what a change in the dog's state means for its face", () => {
  it("finishes a turn when it goes from working, thinking or waiting to resting or to news for the person, and only when the turn ended well", () => {
    for (const before of ["working", "thinking", "waiting"] as const) {
      expect(freshChange(before, "idle", true), before).toBe("finished");
      expect(freshChange(before, "notifying", true), before).toBe("finished");
      expect(freshChange(before, "idle", false), before).toBeNull();
    }
    expect(freshChange("idle", "notifying", true)).toBeNull();
    expect(freshChange("curious", "idle", true)).toBeNull();
  });

  it("tells the person something when it starts asking or a run fails, and not when nothing changed", () => {
    expect(freshChange("working", "alerting", false)).toBe("telling");
    expect(freshChange("working", "curious", false)).toBe("telling");
    expect(freshChange("idle", "curious", true)).toBe("telling");
    expect(freshChange("curious", "alerting", false)).toBe("telling");
    expect(freshChange("alerting", "alerting", false)).toBeNull();
    expect(freshChange("idle", "working", false)).toBeNull();
  });

  it("is glad while a finished turn is fresh, and lets a failure, a question or a stop show at once", () => {
    expect(dogLook("idle", "finished", true)).toEqual({ state: "happy", fresh: true });
    expect(dogLook("notifying", "finished", true)).toEqual({ state: "happy", fresh: true });
    expect(dogLook("idle", "finished", false)).toEqual({ state: "idle", fresh: false });
    expect(dogLook("alerting", "finished", false)).toEqual({ state: "alerting", fresh: false });
    expect(dogLook("alerting", "telling", false)).toEqual({ state: "alerting", fresh: true });
    expect(dogLook("idle", "telling", true)).toEqual({ state: "idle", fresh: false });
    expect(dogLook("notifying", null, true)).toEqual({ state: "notifying", fresh: false });
  });
});

describe("the dog's face over time", () => {
  let root: Root;
  let host: HTMLDivElement;
  let seen: DogLook | null = null;
  function Probe({ state, well }: { state: DogState; well: boolean }) {
    seen = useDogLook(state, well);
    return null;
  }
  const show = (state: DogState, well = true) => act(() => root.render(createElement(Probe, { state, well })));
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ now: 0 });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts calm in whatever state it appears in", () => {
    show("alerting", false);
    expect(seen).toEqual({ state: "alerting", fresh: false });
  });

  it("is glad for about eight seconds after a turn finishes well, then simply rests", () => {
    show("idle");
    show("working", false);
    expect(seen).toEqual({ state: "working", fresh: false });
    show("idle");
    expect(seen).toEqual({ state: "happy", fresh: true });
    wait(FRESH_LOOK_MS - 1);
    expect(seen?.state).toBe("happy");
    wait(1);
    expect(seen).toEqual({ state: "idle", fresh: false });
    expect(FRESH_LOOK_MS).toBe(8_000);
  });

  it("stays glad when the person opens the chat it finished in, and shows the news after", () => {
    show("working", false);
    show("notifying");
    expect(seen?.state).toBe("happy");
    wait(3_000);
    show("idle");
    expect(seen?.state).toBe("happy");
    wait(FRESH_LOOK_MS - 3_000);
    expect(seen).toEqual({ state: "idle", fresh: false });
    show("working", false);
    show("notifying");
    wait(FRESH_LOOK_MS);
    expect(seen).toEqual({ state: "notifying", fresh: false });
  });

  it("is not glad when the person stopped the turn, or when the stop is only heard after it settled", () => {
    show("working", false);
    show("idle", false);
    expect(seen).toEqual({ state: "idle", fresh: false });
    show("working", false);
    show("idle", true);
    expect(seen?.state).toBe("happy");
    show("idle", false);
    expect(seen).toEqual({ state: "idle", fresh: false });
  });

  it("acts out a failure or a question for the same eight seconds, then holds the look calmly", () => {
    show("working", false);
    show("alerting", false);
    expect(seen).toEqual({ state: "alerting", fresh: true });
    wait(FRESH_LOOK_MS);
    expect(seen).toEqual({ state: "alerting", fresh: false });
    show("curious", false);
    expect(seen).toEqual({ state: "curious", fresh: true });
    show("working", false);
    expect(seen).toEqual({ state: "working", fresh: false });
  });

  it("starts the eight seconds again for a turn that finishes soon after the last one", () => {
    show("working", false);
    show("idle");
    wait(6_000);
    show("working", false);
    show("idle");
    wait(6_000);
    expect(seen?.state).toBe("happy");
    wait(2_000);
    expect(seen?.state).toBe("idle");
  });
});
