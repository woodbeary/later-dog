import { newExecMark } from "./left-running.ts";
import type { ExecResult, RemoteExec } from "./page-tools.ts";
import type { ScreenSeen } from "./screen-input.ts";
import { imageFromOutput, SCREENSHOT_COMMAND } from "./screen-scale.ts";
import { SETTLED_SCREEN_SCRIPT } from "./settled-screen-script.ts";

export type Sight = "sees" | "unsure" | "blind";

export interface WatchPlan {
  floor: "slow" | "quick";
  rule: "changed" | "typed" | "always";
  expects?: boolean;
}

export interface ScreenLook {
  sight: Sight;
  epoch(): string;
  held(): Promise<boolean>;
  report?(seen: ScreenSeen): void;
  reading?: WatchPlan;
}

export interface ScreenBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Verdict {
  state: "changed" | "same" | "small" | "moving";
  ms: number;
  box?: ScreenBox;
  still?: ScreenBox;
  stirring?: boolean;
  loading?: boolean;
}

export interface Watched {
  verdict: Verdict | null;
  picture: string | null;
}

type Content = Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
export interface ScreenAnswer {
  content: Content;
  seen: ScreenSeen;
  unread?: true;
}

const BLIND_MODELS = /^(?:gpt-oss|llama3\.1-8b|llama-3\.3-70b)/i;
const SEEING_MODELS: ReadonlyMap<string, RegExp> = new Map([
  ["claudeAgent", /^claude-/],
  ["codex", /^(?:gpt-|codex|o[0-9])/],
]);

export function modelSight(driverKind: string | undefined, model: string | undefined): Sight {
  const name = model?.split("/").at(-1) ?? "";
  if (BLIND_MODELS.test(name)) return "blind";
  return SEEING_MODELS.get(driverKind ?? "")?.test(name) ? "sees" : "unsure";
}

export const controlEpoch = (control: { handovers(key: string): number }, botId: string, sharedKey: string, presses = 0): string =>
  `${control.handovers(botId)}.${control.handovers(sharedKey)}.${presses}`;

const SENDING_KEY = /(?:^|\+)(?:Return|KP_Enter)$/;
const SLOW: WatchPlan = { floor: "slow", rule: "changed" };
const QUICK: WatchPlan = { floor: "quick", rule: "changed" };
const TYPED: WatchPlan = { floor: "quick", rule: "typed" };
export const SUBMIT_PLAN = SLOW;

export function watchPlan(name: string, args: Record<string, unknown>): WatchPlan | null {
  switch (name) {
    case "click":
    case "drag": return SLOW;
    case "open_url": return { ...SLOW, expects: true };
    case "move":
    case "scroll": return QUICK;
    case "type_text": return TYPED;
    case "key_press": return SENDING_KEY.test(String(args.key)) ? SLOW : TYPED;
    default: return null;
  }
}

export function readingPlan(steps: ReadonlyArray<Record<string, unknown>>): WatchPlan {
  const sends = steps.some((step) => step.action === "click" || step.action === "page_click" || step.action === "page_press" || step.action === "key" && SENDING_KEY.test(String(step.key)));
  return { floor: sends ? "slow" : "quick", rule: "always" };
}

const SCRIPT = Buffer.from(SETTLED_SCREEN_SCRIPT).toString("base64");
const opening = (mark: string) => `@@laterdog-screen ${mark}@@`;
const closing = (mark: string) => `@@laterdog-screen-end ${mark}@@`;
const READY_SECONDS = 4;
const DONE_SECONDS = 13;

const awaitFile = (file: string, seconds: number): string[] => [
  `ld_until=$((SECONDS + ${seconds}))`,
  `while [ ! -e "$ld_w/${file}" ] && [ "$SECONDS" -lt "$ld_until" ] 2>/dev/null && kill -0 "$ld_p" 2>/dev/null; do sleep 0.02; done`,
];

export function watchScreen(command: string, plan: WatchPlan, pictures: boolean, mark: string): string {
  return [
    "ld_w=$(mktemp -d 2>/dev/null) || ld_w=",
    "ld_p=",
    `if [ -n "$ld_w" ] && printf %s '${SCRIPT}' | base64 -d > "$ld_w/watch.py" 2>/dev/null; then`,
    `python3 -I "$ld_w/watch.py" "$ld_w" ${plan.floor} ${plan.rule} ${pictures ? 1 : 0} ${plan.expects ? 1 : 0} </dev/null >/dev/null 2>&1 &`,
    "ld_p=$!",
    ...awaitFile("ready", READY_SECONDS),
    '[ -e "$ld_w/ready" ] || { { kill -9 "$ld_p"; wait "$ld_p"; } 2>/dev/null; ld_p=; }',
    "fi",
    "(",
    command,
    ")",
    "ld_rc=$?",
    'if [ -n "$ld_p" ]; then',
    'if [ "$ld_rc" = 0 ]; then : 2>/dev/null > "$ld_w/go"; else : 2>/dev/null > "$ld_w/stop"; fi',
    ...awaitFile("done", DONE_SECONDS),
    '{ [ -e "$ld_w/done" ] || kill -9 "$ld_p"; wait "$ld_p"; } 2>/dev/null',
    "fi",
    'if [ "$ld_rc" = 0 ]; then',
    `printf '\\n%s\\n' '${opening(mark)}'`,
    'cat "$ld_w/verdict" 2>/dev/null; echo',
    `if [ -e "$ld_w/picture" ]${plan.rule === "always" ? ' || [ ! -e "$ld_w/verdict" ]' : ""}; then ( ${SCREENSHOT_COMMAND} ) 2>/dev/null; echo; fi`,
    `printf '%s\\n' '${closing(mark)}'`,
    "fi",
    '[ -z "$ld_w" ] || rm -rf -- "$ld_w"',
    "exit $ld_rc",
  ].join("\n");
}

const STATES: ReadonlySet<string> = new Set(["changed", "same", "small", "moving"]);
const isBox = (value: unknown): value is ScreenBox =>
  Boolean(value) && ["x", "y", "width", "height"].every((key) => Number.isInteger((value as Record<string, unknown>)[key]));

function parseVerdict(line: string): Verdict | null {
  try {
    const value = JSON.parse(line) as Verdict;
    if (!STATES.has(value.state) || !Number.isFinite(value.ms)) return null;
    if (value.box !== undefined && !isBox(value.box) || value.still !== undefined && !isBox(value.still)) return null;
    if (value.state === "small" && !value.box) return null;
    return value;
  } catch {
    return null;
  }
}

export function readWatched(stdout: string, mark: string): { stdout: string; watched: Watched | null } {
  const at = stdout.lastIndexOf(`\n${opening(mark)}\n`);
  if (at < 0) return { stdout, watched: null };
  const body = stdout.slice(at + opening(mark).length + 2).trimEnd();
  const lines = body.endsWith(closing(mark)) ? body.slice(0, -closing(mark).length).split("\n") : [];
  return { stdout: stdout.slice(0, at), watched: { verdict: parseVerdict(lines[0] ?? ""), picture: imageFromOutput(lines[1] ?? "") } };
}

export const SCREEN_UNREAD = "The screen could not be read. Take a screenshot.";
export type Interruption = "held" | "used";

const INTERRUPTIONS: Record<Interruption, { happened: string; next: string }> = {
  held: { happened: "A person then took control and has it now", next: "wait for them to hand control back, then take a screenshot." },
  used: { happened: "A person used the computer meanwhile and is not holding it now", next: "take a screenshot now." },
};

function unseenAfter(interruption: Interruption, reading: boolean): string {
  const { happened, next } = INTERRUPTIONS[interruption];
  return `${reading ? "" : "The input ran. "}${happened}, so the screen was not read. Do not repeat ${reading ? "what already ran" : "it"}; ${next}`;
}

const STILL_WORKING = " The page may still be working, so look again before you repeat this.";

const words = (text: string): Content[number] => ({ type: "text", text });
const image = (data: string): Content[number] => ({ type: "image", mimeType: "image/jpeg", data });
const place = (box: ScreenBox) => `x=${box.x} y=${box.y} width=${box.width} height=${box.height}`;

export function screenAnswer(watched: Watched | null, plan: WatchPlan, sight: Sight, interruption: Interruption | null): ScreenAnswer {
  const only = (text: string): ScreenAnswer => ({ content: [words(text)], seen: "words" });
  const reading = plan.rule === "always";
  if (interruption) return only(unseenAfter(interruption, reading));
  const unread: ScreenAnswer = { content: [words(SCREEN_UNREAD)], seen: "words", unread: true };
  const verdict = watched?.verdict;
  const picture = watched?.picture ?? null;
  if (!verdict) return reading && picture ? { content: [image(picture)], seen: "words" } : unread;
  const seconds = (verdict.ms / 1000).toFixed(1);
  const slow = plan.floor === "slow";
  const warning = slow ? STILL_WORKING : "";
  const blind = sight === "blind";
  if (verdict.state === "small") return only(`Only a small part changed in ${seconds} s: ${place(verdict.box!)}.${blind ? "" : " Zoom there if you need to read it."}${warning}`);
  if (verdict.state === "same" && !reading) {
    return only(`${verdict.stirring ? `Nothing changed in ${seconds} s apart from an area that was already moving.` : `Nothing changed on screen in ${seconds} s.`}${STILL_WORKING}`);
  }
  const shown = !blind || reading;
  if (shown && !picture) return unread;
  const moving = verdict.state === "moving";
  const said = moving
    ? `${verdict.loading ? "The page was still loading" : "The screen was still changing"} after ${seconds} s${shown ? "; this is it now." : "."} It may still be working, so look again before you repeat anything.`
    : `${reading ? `Read after waiting ${seconds} s.`
      : blind ? `The screen changed within ${seconds} s${verdict.box ? `, at ${place(verdict.box)}` : ""}.`
        : `The screen ${seconds} s after this.`}${verdict.still ? ` The area at ${place(verdict.still)} is still moving.` : ""}${warning}`;
  const seen: ScreenSeen = shown && !moving && sight === "sees" ? "picture" : "words";
  if (!shown) return { content: [words(said)], seen };
  return { content: reading ? [image(picture!), words(said)] : [words(said), image(picture!)], seen };
}

export async function sendWatched(send: RemoteExec, command: string, plan: WatchPlan, look: ScreenLook, signal: AbortSignal): Promise<{ raw: ExecResult; answer: ScreenAnswer | null }> {
  const before = look.epoch();
  const mark = newExecMark();
  const pictured = plan.rule === "always" || look.sight !== "blind";
  const sent = await send(watchScreen(command, plan, pictured, mark), signal);
  signal.throwIfAborted();
  const { stdout, watched } = readWatched(sent.stdout, mark);
  const raw = { ...sent, stdout };
  if (!raw.ok) return { raw, answer: null };
  const held = await look.held().catch(() => null);
  signal.throwIfAborted();
  if (held === null) return { raw, answer: screenAnswer(null, plan, look.sight, null) };
  const interruption = held ? "held" : look.epoch() !== before ? "used" : null;
  return { raw, answer: screenAnswer(watched, plan, look.sight, interruption) };
}
