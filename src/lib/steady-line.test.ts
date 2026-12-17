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
  it("shows a new step at once after a calm spell and holds a quick one for three seconds", () => {
    expect(play(WORK_RULES, [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + 20 * SEC, item: step("Running a command", "running") }], WORKING, T0 + 25 * SEC, phrase))
      .toEqual([{ at: 0, words: "Reading files" }, { at: 20 * SEC, words: "Running a command" }]);
    expect(play(WORK_RULES, [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + SEC, item: step("Running a command", "running") }], WORKING, T0 + 5 * SEC, phrase))
      .toEqual([{ at: 0, words: "Reading files" }, { at: STEADY_LINE.holdMs, words: "Running a command" }]);
  });

  it("lets a pause between steps take the line only once it has lasted two seconds", () => {
    const beats = [0, 1, 2, 3, 4].map(second => ({ at: T0 + second * SEC, item: second % 2 ? step("Thinking", "thinking") : step("Reading a web page", "page") }));
    expect(play(WORK_RULES, [...beats, { at: T0 + 20 * SEC, item: step("Thinking", "thinking") }], WORKING, T0 + 30 * SEC, phrase))
      .toEqual([{ at: 0, words: "Reading a web page" }, { at: 20 * SEC + STEADY_LINE.pauseMs, words: "Thinking" }]);
  });

  const quickKinds = [step("Reading files", "reading"), step("Running a command", "running"), step("Editing files", "editing"), step("Searching the web", "web"), step("Running a command", "running")];
  const quickBeats = quickKinds.map((item, second) => ({ at: T0 + second * SEC, item }));

  it("says Working while the dog switches steps quickly, and names a step once it has lasted fifteen seconds", () => {
    expect(play(WORK_RULES, quickBeats, WORKING, T0 + 30 * SEC, phrase)).toEqual([
      { at: 0, words: "Reading files" },
      { at: STEADY_LINE.holdMs, words: "Working" },
      { at: 4 * SEC + STEADY_LINE.longStepMs, words: "Running a command" },
    ]);
  });

  it("keeps a quick spell until thirty calm seconds have passed, then names a new step at once", () => {
    const within = play(WORK_RULES, [...quickBeats, { at: T0 + 25 * SEC, item: step("Editing files", "editing") }], WORKING, T0 + 40 * SEC, phrase);
    expect(within.slice(2)).toEqual([
      { at: 4 * SEC + STEADY_LINE.longStepMs, words: "Running a command" },
      { at: 25 * SEC, words: "Working" },
      { at: 4 * SEC + STEADY_LINE.calmMs, words: "Editing files" },
    ]);
    const after = play(WORK_RULES, [...quickBeats, { at: T0 + 40 * SEC, item: step("Editing files", "editing") }], WORKING, T0 + 50 * SEC, phrase);
    expect(after.at(-1)).toEqual({ at: 40 * SEC, words: "Editing files" });
  });

  it("turns three minutes of a dog reading pages between short thoughts from 31 changes into 8", () => {
    const reading = (site: string) => step(`Reading ${site}`, "page");
    const thinking = step("Thinking", "thinking");
    const searching = (words: string) => step(`Searching the web for “${words}”`, "web");
    const command = step("Running a command", "running");
    const steps: Array<[number, ShownWork]> = [
      [0, reading("a.com")], [28.9, thinking], [34.5, reading("a.com")], [48.5, thinking], [52.7, reading("a.com")], [77.2, thinking],
      [81.2, searching("lenders")], [82.7, reading("a.com")], [88.2, thinking], [99.2, searching("rates")],
      [100.8, searching("terms")], [104.9, thinking], [107.6, reading("b.com")], [109, reading("c.com")], [110.3, reading("b.com")],
      [114.4, thinking], [115.7, command], [117, reading("d.com")], [118.4, reading("e.com")], [119.9, reading("d.com")],
      [126.6, command], [128, reading("b.com")], [137.6, thinking], [140.2, reading("b.com")], [141.6, searching("minimums")],
      [145.7, reading("b.com")], [151, thinking], [155.1, reading("f.com")], [156.4, reading("g.com")], [157.8, reading("h.com")], [168.8, thinking], [173, reading("i.com")],
    ];
    const beats = steps.map(([second, item]) => ({ at: T0 + Math.round(second * SEC), item }));
    const seen = play(WORK_RULES, beats, WORKING, T0 + 183 * SEC, phrase);
    expect(beats.length - 1).toBe(31);
    expect(seen.map(each => `${each.at / SEC} ${each.words}`)).toEqual([
      "0 Reading a.com",
      "30.9 Thinking",
      "34.5 Reading a.com",
      "50.5 Thinking",
      "53.5 Reading a.com",
      "79.2 Thinking",
      "82.2 Searching the web for “lenders”",
      "85.2 Working",
    ]);
  });

  it("says Typing only once the reply has lasted two seconds, so a remark before a step never takes the line", () => {
    const remark = [
      { at: T0, item: step("Thinking", "thinking") },
      { at: T0 + 10 * SEC, item: step("Typing", "replying") },
      { at: T0 + 10 * SEC + 800, item: step("Searching the web", "web") },
    ];
    expect(play(WORK_RULES, remark, WORKING, T0 + 20 * SEC, phrase)).toEqual([{ at: 0, words: "Thinking" }, { at: 10 * SEC + 800, words: "Searching the web" }]);
    const reply = [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + 10 * SEC, item: step("Typing", "replying") }];
    expect(play(WORK_RULES, reply, WORKING, T0 + 20 * SEC, phrase)).toEqual([{ at: 0, words: "Reading files" }, { at: 10 * SEC + STEADY_LINE.pauseMs, words: "Typing" }]);
  });

  it("says Typing in a quick spell as soon as the reply has lasted two seconds", () => {
    const quick = [step("Reading files", "reading"), step("Running a command", "running"), step("Editing files", "editing"), step("Searching the web", "web"), step("Typing", "replying")]
      .map((item, second) => ({ at: T0 + second * SEC, item }));
    expect(play(WORK_RULES, quick, WORKING, T0 + 12 * SEC, phrase))
      .toEqual([{ at: 0, words: "Reading files" }, { at: STEADY_LINE.holdMs, words: "Working" }, { at: 4 * SEC + STEADY_LINE.pauseMs, words: "Typing" }]);
  });

  it("does not count a change of face alone as a change of words", () => {
    const moody = (phrase: string, doing: ShownWork["look"]["doing"], state: ShownWork["look"]["state"]): ShownWork => ({ ...step(phrase, doing), look: { state, doing } });
    const beats = [
      { at: T0, item: moody("Thinking", "thinking", "thinking") },
      { at: T0 + 7 * SEC, item: moody("Searching the web", "web", "thinking") },
      { at: T0 + 7 * SEC + 30, item: moody("Searching the web", "web", "working") },
      { at: T0 + 14 * SEC, item: moody("Reading files", "reading", "working") },
    ];
    expect(play(WORK_RULES, beats, WORKING, T0 + 20 * SEC, phrase))
      .toEqual([{ at: 0, words: "Thinking" }, { at: 7 * SEC, words: "Searching the web" }, { at: 14 * SEC, words: "Reading files" }]);
  });

  it("shows a helper that needs the person, a wait, or a retry at once", () => {
    const asks: ShownWork = { line: { kind: "helpers", text: "Otis needs your answer", needsYou: true, open: "otis" }, look: { state: "curious", doing: null } };
    const retry: ShownWork = { line: { kind: "waiting", text: "Trying again" }, look: { state: "working", doing: "retrying" } };
    const beats = [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + SEC, item: asks }, { at: T0 + 2 * SEC, item: retry }, { at: T0 + 2_500, item: step("Running a command", "running") }];
    expect(play(WORK_RULES, beats, WORKING, T0 + 3 * SEC, phrase).map(each => each.words)).toEqual(["Reading files", "Otis needs your answer", "Trying again", "Running a command"]);
  });

  it("drops a line that needed the person as soon as the dog thinks again", () => {
    const asks: ShownWork = { line: { kind: "helpers", text: "Otis needs your answer", needsYou: true, open: "otis" }, look: { state: "curious", doing: null } };
    const beats = [{ at: T0, item: step("Reading files", "reading") }, { at: T0 + SEC, item: asks }, { at: T0 + 5 * SEC, item: step("Thinking", "thinking") }];
    expect(play(WORK_RULES, beats, WORKING, T0 + 9 * SEC, phrase)).toEqual([
      { at: 0, words: "Reading files" },
      { at: SEC, words: "Otis needs your answer" },
      { at: 5 * SEC, words: "Thinking" },
    ]);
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
    const beats = [row("Searching the web", "web"), row("Reading files", "reading"), row("Running a command", "running"), row("Searching the web", "web")].map((item, second) => ({ at: T0 + second * SEC, item }));
    expect(play(ROW_RULES, beats, row("Working", null), T0 + 10 * SEC, item => `${item.step} ${item.doing ?? "-"}`)).toEqual([
      { at: 0, words: "Searching the web web" },
      { at: STEADY_LINE.holdMs, words: "Working -" },
    ]);
  });

  it("keeps its words through the short pauses between steps", () => {
    const beats = [0, 1, 2, 3].map(second => ({ at: T0 + second * SEC, item: second % 2 ? row("Thinking", "thinking") : row("Searching the web", "web") }));
    expect(play(ROW_RULES, beats, row("Working", null), T0 + 10 * SEC, item => `${item.step} ${item.doing ?? "-"}`)).toEqual([
      { at: 0, words: "Searching the web web" },
      { at: 3 * SEC + STEADY_LINE.pauseMs, words: "Thinking thinking" },
    ]);
  });
});
