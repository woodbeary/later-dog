// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DogAvatar, MOTION_FACE_MS } from "./Avatar";

let host: HTMLDivElement;
let root: Root;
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

const mood = () => host.querySelector("[data-mood]")?.getAttribute("data-mood");
const acting = () => host.querySelector("[data-mood]")?.hasAttribute("data-acting");

describe("a dog's beat", () => {
  it("gives the dog its own face back when the beat is cut short, as when the person opens another chat", () => {
    act(() => root.render(createElement(DogAvatar, { color: "blue", state: "idle", motion: "alert", motionKey: 1 })));
    expect(mood()).toBe("alert");
    act(() => root.render(createElement(DogAvatar, { color: "blue", state: "idle", motion: "none", motionKey: 1 })));
    expect(mood()).toBe("rest");
  });

  it("acts out a cue while it plays and then rests calmly, so a dog the person has open does not keep acting with nothing happening", () => {
    act(() => root.render(createElement(DogAvatar, { color: "blue", state: "idle", motion: "celebrate", motionKey: 1, acting: false })));
    expect(mood()).toBe("happy");
    expect(acting()).toBe(true);
    act(() => { vi.advanceTimersByTime(MOTION_FACE_MS); });
    expect(mood()).toBe("rest");
    expect(acting()).toBe(false);
    act(() => root.render(createElement(DogAvatar, { color: "blue", state: "working", acting: true })));
    expect(acting()).toBe(true);
  });
});
