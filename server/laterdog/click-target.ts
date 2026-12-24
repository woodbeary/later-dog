import { gzipSync } from "node:zlib";
import { CLICK_TARGET, CLICK_TARGET_SCRIPT } from "./click-target-script.ts";
import { DESKTOP_NO_STRUCTURE } from "./desktop-tree.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";
import { newExecMark } from "./left-running.ts";
import type { RemoteExec } from "./page-tools.ts";
import { imageFromOutput, pictureParts, SCREENSHOT_COMMAND } from "./screen-scale.ts";

export const CLICK_TARGET_KIND = "computer.click-target";
export const KEY_TARGET_KIND = "computer.key-target";
export const REFUSALS_IN_A_ROW = 2;
const LOOKS_HELD = 500;
const INPUT_TOOLS: ReadonlySet<string> = new Set(["click", "move", "drag", "type_text", "key_press", "scroll", "open_url", "fill_secure_field", "page_open", "page_click", "page_fill", "page_select", "page_press", "page_back"]);
const KEY_TOOLS: ReadonlySet<string> = new Set(["type_text", "key_press"]);
const READ_TOOLS: ReadonlySet<string> = new Set(["desktop_read", "page_read", "page_text"]);
const CLICK_VERDICTS: ReadonlySet<string> = new Set(["same", "caret", "restless", "tick", "changed", "no-look"]);
const KEY_VERDICTS: ReadonlySet<string> = new Set(["same", "caret", "restless", "small", "changed", "no-look"]);
const NOT_DONE: Readonly<Record<string, string>> = { click: "the click was not made", type_text: "nothing was typed", key_press: "the key was not pressed" };

const SCRIPT = gzipSync(CLICK_TARGET_SCRIPT).toString("base64");
const python = (words: string) => `printf %s '${SCRIPT}' | base64 -d 2>/dev/null | gzip -dc 2>/dev/null | python3 -I - ${words}`;
const BEGAN = "ld_t=$(date +%s%N 2>/dev/null)";

export const clickCheck = (picture: string, x: number, y: number, mark: string): string =>
  `${BEGAN}\n${python(`check ${picture} ${x} ${y} "$ld_t" ${mark}`)} 2>/dev/null`;

export const keyCheck = (picture: string, mark: string): string =>
  `${BEGAN}\n${python(`keys ${picture} "$ld_t" ${mark}`)} 2>/dev/null`;

export const refusedLine = (mark: string): string => `@@laterdog-refused ${mark}@@`;

export const guardedCheck = (following: string, picture: string, mark: string, point?: { x: number; y: number }): string => [
  BEGAN,
  `${python(`guard ${following} ${picture} "$ld_t" ${mark}${point ? ` ${point.x} ${point.y}` : ""}`)} 2>/dev/null; ld_g=$?`,
  `if [ "$ld_g" = ${CLICK_TARGET.refusedExit} ]; then`,
  `printf '%s\\n' '${refusedLine(mark)}'`,
  "(",
  SCREENSHOT_COMMAND,
  ")",
  "exit 0",
  "fi",
].join("\n");

export type Keeping = "" | "front" | "guard";

export const keptAround = (picture: string, command: string, keeping: Keeping = ""): string => [
  `${python(`keep ${picture}${keeping && ` ${keeping}`}`)} >/dev/null 2>&1 &`,
  "ld_k=$!",
  "(",
  command,
  ")",
  "ld_s=$?",
  'wait "$ld_k" 2>/dev/null',
  '(exit "$ld_s")',
].join("\n");

export const keptShot = (picture: string, keeping: Keeping = ""): string => keptAround(picture, SCREENSHOT_COMMAND, keeping);

export interface ClickChat {
  threadId: string;
  botId: string;
}

export interface WatchSwitches {
  watch: boolean;
  guard: boolean;
  keys: boolean;
}

interface Look {
  picture: string;
  at: number;
  epoch: string;
  inputs: number;
}

interface Found {
  verdict: string;
  share: number | null;
  shiftY?: number | null;
  window?: boolean;
  ms: number | null;
}

type Content = Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;

export class InputRefused extends Error {
  readonly show: () => { isError: true; content: Content };
  constructor(show: () => { isError: true; content: Content }) {
    super("the input was not sent");
    this.show = show;
  }
}

const looks = new Map<string, Look>();
const refusals = new Map<string, { count: number; epoch: string }>();

function hold<V>(held: Map<string, V>, key: string, value: V): void {
  held.delete(key);
  held.set(key, value);
  if (held.size > LOOKS_HELD) held.delete(held.keys().next().value!);
}

const nothingFound = (keys: boolean): Found => ({ verdict: "no-look", share: null, ...(keys ? { window: false } : { shiftY: null }), ms: null });

function found(line: string | null, keys: boolean): Found {
  if (line === null) return nothingFound(keys);
  try {
    const { verdict, share, shiftY, window, ms } = JSON.parse(line) as Found;
    if (!(keys ? KEY_VERDICTS : CLICK_VERDICTS).has(verdict) || typeof ms !== "number" || !Number.isFinite(ms)) return nothingFound(keys);
    if (share !== null && !(typeof share === "number" && share >= 0 && share <= 1)) return nothingFound(keys);
    if (keys) return typeof window === "boolean" ? { verdict, share, window, ms } : nothingFound(keys);
    if (shiftY !== null && !(Number.isInteger(shiftY) && Math.abs(shiftY!) <= CLICK_TARGET.reach)) return nothingFound(keys);
    return { verdict, share, shiftY, ...(window === true ? { window } : {}), ms };
  } catch {
    return nothingFound(keys);
  }
}

function withoutLine(stdout: string, mark: string): { stdout: string; line: string | null } {
  const opening = `@@laterdog-click ${mark}@@ `;
  const at = stdout.indexOf(opening);
  const end = stdout.indexOf("\n", at);
  if (at < 0 || end < 0) return { stdout, line: null };
  return { stdout: stdout.slice(0, at) + stdout.slice(end + 1), line: stdout.slice(at + opening.length, end) };
}

function refusedPicture(stdout: string, mark: string): { picture: string | null } | null {
  const opening = `${refusedLine(mark)}\n`;
  const at = stdout.indexOf(opening);
  return at < 0 ? null : { picture: imageFromOutput(stdout.slice(at + opening.length)) };
}

function refusalContent(name: string, window: boolean, picture: string | null, inRun: boolean): Content {
  const why = window ? "another window is in front than when you last looked"
    : name === "click" ? "what is at that point changed since you last looked" : "the screen changed since you last looked";
  const said = `Not sent: ${why}, so ${NOT_DONE[name]}.`;
  if (inRun) return [{ type: "text", text: said }];
  if (!picture) return [{ type: "text", text: `${said} Take a screenshot before you try again.` }];
  return [{ type: "text", text: `${said} This is the screen now; check it before you try again.` }, ...pictureParts(picture)];
}

interface Reply {
  content: ReadonlyArray<{ type: string; text?: string }>;
  isError?: boolean;
}

export function clickWatch(chat: ClickChat, computer: string, epoch: () => string, switches: WatchSwitches = { watch: true, guard: false, keys: false }) {
  const key = `${chat.botId}\0${chat.threadId}\0${computer}`;
  const keeping: Keeping = switches.guard ? "guard" : switches.keys ? "front" : "";
  const guardingKeys = switches.guard && switches.watch;
  return (name: string, args: Record<string, unknown>, inRun = false) => {
    const picture = newExecMark();
    let sentAt: string | null = null;
    let pictured = false;
    let reading = false;

    const judged = async (exec: RemoteExec, command: string, signal: AbortSignal, now: string) => {
      const keys = KEY_TOOLS.has(name);
      const look = looks.get(key);
      const since = look ? { ageS: Math.round((Date.now() - look.at) / 100) / 10, inputs: look.inputs } : { ageS: null, inputs: null };
      const person = look !== undefined && look.epoch !== now;
      const own = look !== undefined && look.inputs > 0 && !person;
      const refusal = refusals.get(key);
      const inARow = refusal?.epoch === now ? refusal.count : 0;
      const guarded = switches.guard && look !== undefined && !own && inARow < REFUSALS_IN_A_ROW;
      const watching = keys ? (switches.keys || guardingKeys) && !own : switches.watch;
      const watched = !guarded && watching && look !== undefined && !person;
      const noted = guarded || (keys ? guardingKeys || switches.keys && !own : switches.watch);
      if (look) look.inputs += 1;
      const mark = newExecMark();
      const following = newExecMark();
      const point = keys ? undefined : { x: Number(args.x), y: Number(args.y) };
      let before: string | null = null;
      if (guarded) before = guardedCheck(following, look.picture, mark, point);
      else if (watched) before = point ? clickCheck(look.picture, point.x, point.y, mark) : keyCheck(look.picture, mark);
      const raw = await exec(before === null ? command : `${before}\n${command}`, signal);
      const { stdout, line } = withoutLine(raw.stdout, mark);
      const refused = guarded ? refusedPicture(stdout, mark) : null;
      const seen = found(line, keys);
      if (raw.ok && noted) {
        const outcome = guarded ? refused ? "refused" : "passed" : !look ? "no-look" : own ? "own-input" : "repeat";
        noteDiagnostic(keys ? KEY_TARGET_KIND : CLICK_TARGET_KIND, {
          botId: chat.botId, threadId: chat.threadId,
          fields: { ...(keys ? { tool: name } : {}), ...seen, ...since, ...(switches.guard ? { guard: outcome } : {}) },
        });
      }
      if (refused) {
        if (look) look.inputs -= 1;
        hold(refusals, key, { count: inARow + 1, epoch: now });
        throw new InputRefused(() => {
          if (refused.picture && !inRun) hold(looks, key, { picture: following, at: Date.now(), epoch: now, inputs: 0 });
          return { isError: true, content: refusalContent(name, seen.window === true, refused.picture, inRun) };
        });
      }
      if (raw.ok) refusals.delete(key);
      return { ...raw, stdout };
    };

    return {
      through: (exec: RemoteExec): RemoteExec => (command, signal) => {
        const parts = command.split(SCREENSHOT_COMMAND);
        const sent = parts.join(keptShot(picture, keeping));
        pictured ||= parts.length > 1;
        if (sentAt !== null) return exec(sent, signal);
        sentAt = epoch();
        if (name === "click" || KEY_TOOLS.has(name)) return judged(exec, sent, signal, sentAt);
        const look = looks.get(key);
        if (look && INPUT_TOOLS.has(name)) look.inputs += 1;
        reading = switches.guard && !pictured && READ_TOOLS.has(name);
        return exec(reading ? keptAround(picture, sent, keeping) : sent, signal);
      },
      done<R extends Reply>(reply: R): R {
        const shown = pictured && reply.content.some((part) => part.type === "image");
        const read = reading && !reply.isError && !reply.content.some((part) => part.text?.startsWith(DESKTOP_NO_STRUCTURE));
        if (sentAt !== null && (shown || read)) hold(looks, key, { picture, at: Date.now(), epoch: sentAt, inputs: 0 });
        return reply;
      },
    };
  };
}

export type ClickWatch = ReturnType<typeof clickWatch>;
