// @vitest-environment happy-dom
import { act, createElement, createRef, type CSSProperties, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MIRRORED_TEXT_LAYOUT } from "@/lib/mirror-layout";
import { MentionTextarea } from "./MentionTextarea";

const COMPOSER_TEXT: CSSProperties = {
  fontFamily: "Inter, system-ui",
  fontSize: "16px",
  lineHeight: "24px",
  letterSpacing: "0.2px",
  paddingTop: "3px",
  paddingBottom: "3px",
  paddingLeft: "4px",
  paddingRight: "4px",
};

let host: HTMLDivElement;
let root: Root;
let inputRef: RefObject<HTMLTextAreaElement | null>;
let widthChanged: () => void;

function shown(value: string, style: CSSProperties = COMPOSER_TEXT) {
  act(() => root.render(createElement(MentionTextarea, { inputRef, peers: [{ name: "task", color: "coral" }], value, rows: 1, readOnly: true, style })));
}

function mirror(): HTMLDivElement {
  return host.querySelector<HTMLDivElement>(".mention-editor-mirror")!;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class {
    constructor(heard: () => void) { widthChanged = heard; }
    observe() {}
    disconnect() {}
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  inputRef = createRef<HTMLTextAreaElement>();
  shown("");
  const input = inputRef.current!;
  Object.defineProperty(input, "clientWidth", { configurable: true, get: () => 588 });
  Object.defineProperty(input, "clientHeight", { configurable: true, get: () => 144 });
  Object.defineProperty(input, "offsetLeft", { configurable: true, get: () => 0 });
  Object.defineProperty(input, "offsetTop", { configurable: true, get: () => 0 });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("draws the visible text with the text box's own font, line height and padding", () => {
  shown("hey so can u fix some stuff\n\nAlso, if u read @task just read the responses from today");
  const input = getComputedStyle(inputRef.current!);
  for (const property of MIRRORED_TEXT_LAYOUT) {
    expect(mirror().style.getPropertyValue(property), property).toBe(input.getPropertyValue(property));
  }
  expect(mirror().style.fontSize).toBe("16px");
  expect(mirror().style.lineHeight).toBe("24px");
  expect(mirror().style.paddingTop).toBe("3px");
});

it("covers exactly the text box's inner box, so both wrap at the same width", () => {
  shown("one line that keeps going");
  expect(mirror().style.width).toBe("588px");
  expect(mirror().style.height).toBe("144px");
  expect(mirror().style.left).toBe("0px");
  expect(mirror().style.top).toBe("0px");
});

it("follows the text box when its text size changes", () => {
  shown("hello @task");
  shown("hello @task", { ...COMPOSER_TEXT, fontSize: "19px", lineHeight: "28px" });
  act(() => widthChanged());
  expect(mirror().style.fontSize).toBe("19px");
  expect(mirror().style.lineHeight).toBe("28px");
});
