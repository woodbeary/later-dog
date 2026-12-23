import { describe, expect, it } from "vitest";
import { xdotoolKey } from "./key-names.ts";

describe("the name of a key a dog asks for", () => {
  it.each([
    ["Backspace", "BackSpace"], ["Esc", "Escape"], ["Del", "Delete"], ["tab", "Tab"], ["ArrowUp", "Up"], ["ArrowDown", "Down"], ["ArrowLeft", "Left"], ["ArrowRight", "Right"], ["up", "Up"],
    ["PageUp", "Page_Up"], ["PageDown", "Page_Down"], ["home", "Home"], ["end", "End"], ["Space", "space"], ["CapsLock", "Caps_Lock"], ["f5", "F5"], ["Cmd+v", "ctrl+v"], ["Command+a", "ctrl+a"],
    ["Win", "super"], ["Option+Tab", "alt+Tab"], ["ctrl+enter", "ctrl+Return"], ["ctrl+Shift+esc", "ctrl+Shift+Escape"],
  ])("%s reaches the computer as %s", (asked, sent) => {
    expect(xdotoolKey(asked)).toBe(sent);
  });

  it.each(["Return", "ctrl+shift+t", "a", "A", "KP_Enter", "Page_Up", "XF86Back", "F12", "super+l", "plus", "constructor"])("leaves %s as it was", (key) => {
    expect(xdotoolKey(key)).toBe(key);
  });
});
