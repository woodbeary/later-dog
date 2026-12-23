import { CLICK_TARGET, CLICK_TARGET_SCRIPT } from "./click-target-script.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";
import { newExecMark } from "./left-running.ts";
import type { RemoteExec } from "./page-tools.ts";
import { SCREENSHOT_COMMAND } from "./screen-scale.ts";

export const CLICK_TARGET_KIND = "computer.click-target";
const LOOKS_HELD = 500;
const INPUT_TOOLS: ReadonlySet<string> = new Set(["click", "move", "drag", "type_text", "key_press", "scroll", "open_url", "fill_secure_field", "page_open", "page_click", "page_fill", "page_select", "page_press", "page_back"]);
const VERDICTS: ReadonlySet<string> = new Set(["same", "caret", "restless", "changed", "no-look"]);

const SCRIPT = Buffer.from(CLICK_TARGET_SCRIPT).toString("base64");
const python = (words: string) => `printf %s '${SCRIPT}' | base64 -d 2>/dev/null | python3 -I - ${words}`;

export const clickCheck = (picture: string, x: number, y: number, mark: string): string =>
  `ld_t=$(date +%s%N 2>/dev/null)\n${python(`check ${picture} ${x} ${y} "$ld_t" ${mark}`)} 2>/dev/null`;

export const keptShot = (picture: string): string => [
  `${python(`keep ${picture}`)} >/dev/null 2>&1 &`,
  "ld_k=$!",
  "(",
  SCREENSHOT_COMMAND,
  ")",
  "ld_s=$?",
  'wait "$ld_k" 2>/dev/null',
  '(exit "$ld_s")',
].join("\n");

export interface ClickChat {
  threadId: string;
  botId: string;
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
  shiftY: number | null;
  ms: number | null;
}

const looks = new Map<string, Look>();
const NOTHING_FOUND: Found = { verdict: "no-look", share: null, shiftY: null, ms: null };

function hold(key: string, look: Look): void {
  looks.delete(key);
  looks.set(key, look);
  if (looks.size > LOOKS_HELD) looks.delete(looks.keys().next().value!);
}

function found(line: string | null): Found {
  if (line === null) return NOTHING_FOUND;
  try {
    const { verdict, share, shiftY, ms } = JSON.parse(line) as Found;
    if (!VERDICTS.has(verdict) || typeof ms !== "number" || !Number.isFinite(ms)) return NOTHING_FOUND;
    if (share !== null && !(typeof share === "number" && share >= 0 && share <= 1)) return NOTHING_FOUND;
    if (shiftY !== null && !(Number.isInteger(shiftY) && Math.abs(shiftY) <= CLICK_TARGET.reach)) return NOTHING_FOUND;
    return { verdict, share, shiftY, ms };
  } catch {
    return NOTHING_FOUND;
  }
}

function withoutLine(stdout: string, mark: string): { stdout: string; line: string | null } {
  const opening = `@@laterdog-click ${mark}@@ `;
  const at = stdout.indexOf(opening);
  const end = stdout.indexOf("\n", at);
  if (at < 0 || end < 0) return { stdout, line: null };
  return { stdout: stdout.slice(0, at) + stdout.slice(end + 1), line: stdout.slice(at + opening.length, end) };
}

interface Reply {
  content: ReadonlyArray<{ type: string }>;
}

export function clickWatch(chat: ClickChat, computer: string, epoch: () => string) {
  const key = `${chat.threadId}\0${computer}`;
  return (name: string, args: Record<string, unknown>) => {
    const picture = newExecMark();
    let sentAt: string | null = null;
    let pictured = false;

    const clicking = async (exec: RemoteExec, command: string, signal: AbortSignal, now: string) => {
      const look = looks.get(key);
      const since = look ? { ageS: Math.round((Date.now() - look.at) / 100) / 10, inputs: look.inputs } : { ageS: null, inputs: null };
      if (look) look.inputs += 1;
      const mark = newExecMark();
      const current = look?.epoch === now ? look : null;
      const raw = await exec(current ? `${clickCheck(current.picture, Number(args.x), Number(args.y), mark)}\n${command}` : command, signal);
      const { stdout, line } = withoutLine(raw.stdout, mark);
      if (raw.ok) noteDiagnostic(CLICK_TARGET_KIND, { botId: chat.botId, threadId: chat.threadId, fields: { ...found(line), ...since } });
      return { ...raw, stdout };
    };

    return {
      through: (exec: RemoteExec): RemoteExec => (command, signal) => {
        const parts = command.split(SCREENSHOT_COMMAND);
        const sent = parts.join(keptShot(picture));
        pictured ||= parts.length > 1;
        if (sentAt !== null) return exec(sent, signal);
        sentAt = epoch();
        if (name === "click") return clicking(exec, sent, signal, sentAt);
        const look = looks.get(key);
        if (look && INPUT_TOOLS.has(name)) look.inputs += 1;
        return exec(sent, signal);
      },
      done<R extends Reply>(reply: R): R {
        if (pictured && sentAt !== null && reply.content.some((part) => part.type === "image")) {
          hold(key, { picture, at: Date.now(), epoch: sentAt, inputs: 0 });
        }
        return reply;
      },
    };
  };
}

export type ClickWatch = ReturnType<typeof clickWatch>;
