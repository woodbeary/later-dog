// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DogAvatar } from "./Avatar";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const mood = () => host.querySelector("[data-mood]")?.getAttribute("data-mood");

describe("a dog's beat", () => {
  it("gives the dog its own face back when the beat is cut short, as when the person opens another chat", () => {
    act(() => root.render(createElement(DogAvatar, { color: "blue", state: "idle", motion: "alert", motionKey: 1 })));
    expect(mood()).toBe("alert");
    act(() => root.render(createElement(DogAvatar, { color: "blue", state: "idle", motion: "none", motionKey: 1 })));
    expect(mood()).toBe("rest");
  });
});
