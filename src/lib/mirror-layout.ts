export const MIRRORED_TEXT_LAYOUT = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "font-stretch",
  "font-feature-settings",
  "font-variation-settings",
  "font-kerning",
  "letter-spacing",
  "word-spacing",
  "line-height",
  "text-transform",
  "text-indent",
  "text-rendering",
  "tab-size",
  "white-space",
  "word-break",
  "overflow-wrap",
  "hyphens",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
] as const;

export function laidOutLikeInput(input: HTMLTextAreaElement, mirror: HTMLElement): void {
  const shown = getComputedStyle(input);
  for (const property of MIRRORED_TEXT_LAYOUT) {
    const value = shown.getPropertyValue(property);
    if (mirror.style.getPropertyValue(property) !== value) mirror.style.setProperty(property, value);
  }
  const box = {
    left: `${input.offsetLeft + input.clientLeft}px`,
    top: `${input.offsetTop + input.clientTop}px`,
    width: `${input.clientWidth}px`,
    height: `${input.clientHeight}px`,
  };
  for (const [side, value] of Object.entries(box)) {
    if (mirror.style.getPropertyValue(side) !== value) mirror.style.setProperty(side, value);
  }
}
