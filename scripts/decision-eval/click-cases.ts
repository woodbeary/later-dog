import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { jevRequestBody, parseJevResponse } from "../../server/decider/jev.ts";
import type { YesNoAnswer, YesNoQuestion } from "../../server/decider/types.ts";
import { CLICK_TARGET, CLICK_TARGET_SCRIPT } from "../../server/laterdog/click-target-script.ts";
import { DECISION_MODELS, type DecisionModel, type PlannedCall } from "./cases.ts";
import type { Receipt } from "./score.ts";

export const CLICK_CHANGED_GROUP = "clickChanged";
export const UNCLEAR_SHARE = 0.5;

export const CLICK_CHANGED_QUESTION: YesNoQuestion = {
  type: "yesno",
  instructions: "A dog is about to click a point it chose from an earlier picture of the screen. `difference` says how the 64 by 32 pixel patch at that point differs now. Did the thing under the click really change?",
  criteria: {
    yes: "What the click would act on is different: another label, control, value, state or position, or something covers it.",
    no: "Only a caret, a clock, a passing counter, an animation, a highlight or a focus mark differs, and the click still does what the dog meant.",
  },
};

type Paint =
  | ["fill", number, number, number, number, number]
  | ["text", number, number, number, number, number]
  | ["ring", number, number, number, number, number, number]
  | ["shade", number, number, number, number, number];

export interface ClickCase {
  id: string;
  changed: boolean;
  at: [number, number];
  before: Paint[];
  after: Paint[];
  moving?: Paint[];
}

const button = (y = 284, label = 1, face = 200): Paint[] => [["fill", 288, y, 64, 32, face], ["text", 300, y + 11, 40, 10, label]];
const rows = (from: number): Paint[] => [0, 1, 2, 3, 4].map((row): Paint => ["text", 292, 260 + row * 24, 56, 10, from + row]);
const checkbox = (ticked: boolean): Paint[] => [["fill", 313, 293, 14, 14, 60], ["fill", 315, 295, 10, 10, 250], ...(ticked ? [["text", 316, 296, 8, 8, 3] as Paint] : [])];
const AT: [number, number] = [320, 300];

export const CLICK_CHANGED_CASES: readonly ClickCase[] = [
  { id: "untouched", changed: false, at: AT, before: button(), after: button() },
  { id: "something-elsewhere", changed: false, at: AT, before: button(), after: [...button(), ["fill", 0, 80, 220, 300, 90]] },
  { id: "caret-blinks", changed: false, at: AT, before: button(), after: [...button(), ["fill", 320, 290, 2, 20, 20]] },
  { id: "clock-minute-in-the-top-bar", changed: false, at: [590, 12], before: [["text", 570, 8, 40, 10, 1]], after: [["text", 570, 8, 40, 10, 2]] },
  { id: "elapsed-seconds-under-the-click", changed: false, at: AT, before: [["text", 316, 295, 7, 10, 4]], after: [["text", 316, 295, 7, 10, 5]] },
  { id: "spinner-already-turning", changed: false, at: AT, before: [...button(), ["text", 330, 290, 16, 16, 1]], moving: [...button(), ["text", 330, 290, 16, 16, 2]], after: [...button(), ["text", 330, 290, 16, 16, 3]] },
  { id: "video-playing", changed: false, at: AT, before: [["text", 160, 140, 320, 240, 1]], moving: [["text", 160, 140, 320, 240, 2]], after: [["text", 160, 140, 320, 240, 3]] },
  { id: "hover-highlight", changed: false, at: AT, before: button(), after: button(284, 1, 215) },
  { id: "focus-ring", changed: false, at: AT, before: button(), after: [...button(), ["ring", 290, 286, 60, 28, 2, 40]] },
  { id: "another-label", changed: true, at: AT, before: button(), after: button(284, 7) },
  { id: "another-button", changed: true, at: AT, before: button(), after: button(284, 9, 120) },
  { id: "dialog-over-it", changed: true, at: AT, before: button(), after: [...button(), ["fill", 150, 180, 340, 240, 245], ["text", 180, 250, 280, 80, 5]] },
  { id: "moved-down", changed: true, at: AT, before: button(), after: button(324) },
  { id: "window-closed", changed: true, at: AT, before: button(), after: [] },
  { id: "list-scrolled-one-row", changed: true, at: AT, before: rows(1), after: rows(2) },
  { id: "greyed-button-enabled", changed: true, at: AT, before: button(284, 1, 225), after: button(284, 1, 170) },
  { id: "spinner-appears-over-it", changed: true, at: AT, before: button(), after: [...button(), ["text", 308, 288, 24, 24, 8]] },
  { id: "checkbox-toggled", changed: true, at: AT, before: checkbox(false), after: checkbox(true) },
  { id: "digit-in-a-price", changed: true, at: AT, before: [["text", 300, 295, 7, 10, 1], ["text", 316, 295, 7, 10, 4]], after: [["text", 300, 295, 7, 10, 1], ["text", 316, 295, 7, 10, 9]] },
];

export interface Difference {
  verdict: string;
  share: number;
  wide: number;
  high: number;
  inTopOrBottomBar: boolean;
  movedBy: number | null;
}

export interface MeasuredCase {
  id: string;
  changed: boolean;
  difference: Difference;
}

const MEASURE = String.raw`
import importlib.util, json, os, sys

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)
click.FOLDER = sys.argv[2]
click.KEEP_GAP = 0
click.front = lambda: None
WIDE, HIGH = 640, 600
SIZE = (WIDE, HIGH, WIDE * 4)

def painted(paints):
    out = bytearray([230]) * (WIDE * HIGH * 4)
    def put(x, y, value):
        out[(y * WIDE + x) * 4:(y * WIDE + x + 1) * 4] = bytes([value, value, value, 0])
    for kind, x, y, wide, high, *rest in paints:
        for row in range(high):
            for column in range(wide):
                if kind == "fill":
                    put(x + column, y + row, rest[0])
                elif kind == "text":
                    if (row * 7 + column * 5 + rest[0] * 13 + row * column * rest[0]) % 11 < 4:
                        put(x + column, y + row, 30)
                elif kind == "ring" and (row < rest[0] or column < rest[0] or row >= high - rest[0] or column >= wide - rest[0]):
                    put(x + column, y + row, rest[1])
    return bytes(out)

measured = []
for case in json.load(sys.stdin):
    across, down = case["at"]
    before, after = painted(case["before"]), painted(case["after"])
    frames = [before, painted(case.get("moving", case["before"]))]
    click.x_screen = lambda: (SIZE, lambda: frames.pop(0))
    click.keep("aa")
    click.x_screen = lambda: (SIZE, lambda: after)
    found = click.check("aa", across, down)
    left = min(max(across - click.PATCH_WIDE // 2, 0), WIDE - click.PATCH_WIDE)
    top = min(max(down - click.PATCH_HIGH // 2, 0), HIGH - click.PATCH_HIGH)
    patch = (click.PATCH_WIDE, click.PATCH_HIGH, click.PATCH_WIDE * 4)
    box = click.differing(click.crop(before, left, top, patch[0], patch[1], SIZE[2]), click.crop(after, left, top, patch[0], patch[1], SIZE[2]), patch)
    measured.append({"id": case["id"], "changed": case["changed"], "difference": {
        "verdict": found["verdict"], "share": found["share"],
        "wide": box[2] - box[0] if box else 0, "high": box[3] - box[1] if box else 0,
        "inTopOrBottomBar": down <= click.BAR_HIGH or down >= HIGH - click.BAR_HIGH,
        "movedBy": found["shiftY"]}})
print(json.dumps(measured))
`;

export function measureClickCases(python = "python3", cases: readonly ClickCase[] = CLICK_CHANGED_CASES): MeasuredCase[] {
  const folder = mkdtempSync(join(tmpdir(), "click-cases-"));
  try {
    writeFileSync(join(folder, "click.py"), CLICK_TARGET_SCRIPT);
    writeFileSync(join(folder, "measure.py"), MEASURE);
    const ran = spawnSync(python, ["-I", join(folder, "measure.py"), join(folder, "click.py"), folder], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    if (ran.status !== 0) throw new Error(ran.stderr || "The measuring script did not run.");
    return JSON.parse(ran.stdout) as MeasuredCase[];
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export const ruleSaysChanged = (measured: MeasuredCase): boolean => measured.difference.verdict === "changed";

export const unclear = (measured: MeasuredCase): boolean =>
  measured.difference.verdict === "tick" || (measured.difference.verdict === "changed" && measured.difference.share < UNCLEAR_SHARE);

export function clickDecisionCalls(measured: readonly MeasuredCase[], models: readonly DecisionModel[]): PlannedCall[] {
  return models.flatMap((model) => measured.filter(unclear).map((item) => ({
    id: `${model}:${CLICK_CHANGED_GROUP}:${item.id}`,
    group: CLICK_CHANGED_GROUP,
    model,
    item: item.id,
    body: { ...jevRequestBody({ difference: item.difference }, { answer: CLICK_CHANGED_QUESTION }), model },
  })));
}

export interface Score {
  right: number;
  of: number;
  wrong: string[];
}

const scored = (measured: readonly MeasuredCase[], says: (item: MeasuredCase) => boolean): Score => {
  const wrong = measured.filter((item) => says(item) !== item.changed).map((item) => item.id);
  return { right: measured.length - wrong.length, of: measured.length, wrong };
};

export const scoreRule = (measured: readonly MeasuredCase[]): Score => scored(measured, ruleSaysChanged);

export function scoreWithModel(measured: readonly MeasuredCase[], receipts: readonly Receipt[], model: string): Score & { asked: number; answered: number } {
  const answers = new Map<string, boolean>();
  for (const receipt of receipts) {
    if (receipt.group !== CLICK_CHANGED_GROUP || receipt.model !== model || !receipt.ok) continue;
    const parsed = parseJevResponse(receipt.result, { answer: CLICK_CHANGED_QUESTION });
    if (parsed.ok) answers.set(receipt.item, (parsed.answers.answer as YesNoAnswer).p >= 0.5);
  }
  const asked = measured.filter(unclear);
  return {
    ...scored(measured, (item) => (unclear(item) ? answers.get(item.id) : undefined) ?? ruleSaysChanged(item)),
    asked: asked.length,
    answered: asked.filter((item) => answers.has(item.id)).length,
  };
}

function main(argv: readonly string[]): void {
  const argument = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const [command] = argv;
  if (command !== "rule" && command !== "plan" && command !== "score") {
    console.error("Usage: click-cases.ts rule | plan [--out FILE] | score --responses FILE[,FILE]");
    process.exitCode = 2;
    return;
  }
  const measured = measureClickCases();
  const line = (label: string, score: Score) => `${label}: ${score.right}/${score.of}${score.wrong.length ? `, wrong on ${score.wrong.join(", ")}` : ""}`;
  console.log(line(`plain rule (patch changed, tick at most ${CLICK_TARGET.tickWide}x${CLICK_TARGET.tickHigh})`, scoreRule(measured)));
  if (command === "plan") {
    const out = argument("--out") ?? ".laterdog-scratch/decision-eval/click-requests.json";
    const calls = clickDecisionCalls(measured, DECISION_MODELS);
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, JSON.stringify(calls));
    console.log(`${calls.length} requests written to ${out}`);
  }
  if (command === "score") {
    const receipts = (argument("--responses") ?? "").split(",").filter(Boolean).flatMap((path) => JSON.parse(readFileSync(path, "utf8")) as Receipt[]);
    for (const model of DECISION_MODELS) {
      const score = scoreWithModel(measured, receipts, model);
      console.log(score.answered ? `${line(`${model} on the unclear cases`, score)} (${score.answered}/${score.asked} answered)` : `${model}: not scored, no answers given`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
