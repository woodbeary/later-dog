import { describe, expect, it } from "vitest";
import { ROW_RULES, STEADY_LINE, steadyItem, WORK_RULES, type RowStep, type ShownWork, type Steady } from "./steady-line";

const T0 = 1_800_000_000_000;
const SEC = 1_000;

const step = (phrase: string, doing: ShownWork["look"]["doing"]): ShownWork => ({ line: { kind: "step", stepId: phrase, phrase, age: null, sideJobs: "2 side jobs" }, look: { state: "working", doing } });
const WORKING = step("Working", null);

function play<T>(rules: typeof WORK_RULES | typeof ROW_RULES, beats: readonly { at: number; item: T }[], working: T, until: number, words: (item: T) => string) {
  let steady: Steady<T> | null = null;
  let shown = "";
  const seen: { at: number; words: string }[] = [];
  for (let now = beats[0]!.at; now <= until; now += 100) {
    const beat = [...beats].reverse().find(each => each.at <= now)!;
    steady = steadyItem(rules as never, steady as never, beat.item as never, working as never, now).steady as Steady<T> | null;
    const said = steady ? words(steady.shown) : "";
    if (said !== shown) seen.push({ at: now - beats[0]!.at, words: said });
    shown = said;
  }
  return seen;
}

const phrase = (item: ShownWork) => (item.line.kind === "step" ? item.line.phrase : item.line.text);

describe("the steady work line", () => {
  it("shows a change at once after a calm spell and holds a quick one for three seconds", () => {
    expect(play(WORK_RULES, [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + 20 * SEC, item: step("Thinking", "thinking") }], WORKING, T0 + 25 * SEC, phrase))
      .toEqual([{ at: 0, words: "Reading files" }, { at: 20 * SEC, words: "Thinking" }]);
    expect(play(WORK_RULES, [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + SEC, item: step("Thinking", "thinking") }], WORKING, T0 + 5 * SEC, phrase))
      .toEqual([{ at: 0, words: "Reading files" }, { at: STEADY_LINE.holdMs, words: "Thinking" }]);
  });

  it("says Working for the rest of the turn once the dog switches steps quickly, naming only a step that lasts fifteen seconds", () => {
    const beats = [0, 1, 2, 3, 4].map(second => ({ at: T0 + second * SEC, item: second % 2 ? step("Thinking", "thinking") : step("Reading a web page", "page") }));
    const seen = play(WORK_RULES, [...beats, { at: T0 + 40 * SEC, item: step("Running a command", "running") }, { at: T0 + 60 * SEC, item: step("Thinking", "thinking") }], WORKING, T0 + 62 * SEC, phrase);
    expect(seen).toEqual([
      { at: 0, words: "Reading a web page" },
      { at: STEADY_LINE.holdMs, words: "Working" },
      { at: 4 * SEC + STEADY_LINE.longStepMs, words: "Reading a web page" },
      { at: 40 * SEC, words: "Working" },
      { at: 40 * SEC + STEADY_LINE.longStepMs, words: "Running a command" },
      { at: 60 * SEC, words: "Working" },
    ]);
  });

  it("shows a helper that needs the person, a wait, or a retry at once", () => {
    const asks: ShownWork = { line: { kind: "helpers", text: "Otis needs your answer", needsYou: true, open: "otis" }, look: { state: "curious", doing: null } };
    const retry: ShownWork = { line: { kind: "waiting", text: "Trying again" }, look: { state: "working", doing: "retrying" } };
    const beats = [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + SEC, item: asks }, { at: T0 + 2 * SEC, item: retry }, { at: T0 + 2_500, item: step("Thinking", "thinking") }];
    expect(play(WORK_RULES, beats, WORKING, T0 + 3 * SEC, phrase).map(each => each.words)).toEqual(["Reading files", "Otis needs your answer", "Trying again", "Thinking"]);
  });

  it("keeps the same object while nothing it says has changed, and starts over when the turn ends", () => {
    const first = steadyItem(WORK_RULES, null, step("Reading files", "reading"), WORKING, T0).steady!;
    expect(steadyItem(WORK_RULES, first, step("Reading files", "reading"), WORKING, T0 + SEC).steady).toBe(first);
    expect(steadyItem(WORK_RULES, first, null, WORKING, T0 + 2 * SEC)).toEqual({ steady: null, recheckAt: null });
  });
});

describe("a working dog's sidebar row", () => {
  const row = (words: string, doing: RowStep["doing"]): RowStep => ({ step: words, doing });
  it("holds its face and words on Working while the dog switches steps quickly", () => {
    const beats = [0, 1, 2, 3].map(second => ({ at: T0 + second * SEC, item: second % 2 ? row("Thinking", "thinking") : row("Searching the web", "web") }));
    expect(play(ROW_RULES, beats, row("Working", null), T0 + 10 * SEC, item => `${item.step} ${item.doing ?? "-"}`)).toEqual([
      { at: 0, words: "Searching the web web" },
      { at: STEADY_LINE.holdMs, words: "Working -" },
    ]);
  });
});
