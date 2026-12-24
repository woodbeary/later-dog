import type { PageToolResult, RemoteExec } from "./page-tools.ts";
import { SCREENSHOT_MAX_WIDTH } from "./screen-scale.ts";

export const DESKTOP_TREE_READER = "/usr/local/lib/laterdog/desktop-tree.py";
export const DESKTOP_TREE_MAX_NODES = 200;
export const DESKTOP_TREE_MAX_CHARS = 8000;
export const DESKTOP_NO_STRUCTURE = "No structure here, take a screenshot.";
const NAME_CHARS = 80;
const ROLE_CHARS = 40;
const MAX_APPS = 12;
const MAX_WINDOWS = 4;
const MAX_STATES = 7;
const MAX_INDENT = 6;
const OUTPUT_CAP = 512 * 1024;
export const DESKTOP_COVERED_NOTE =
  "A control marked covered has no point: another window is over it or it is not on screen, so a click would land elsewhere. Bring its window to the front, then read again.";

export const DESKTOP_TOOLS = [
  {
    name: "desktop_read",
    description: "Read the controls of the desktop app in front on the cloud computer: each one's role, name, state and centre in screenshot coordinates, ready for click. A control another window hides is marked covered and has no point. app reads another open app instead, without bringing it to the front. Web pages and parts an app draws itself, such as the files in an icon view, are not listed.",
    inputSchema: { type: "object", properties: { app: { type: "string", maxLength: NAME_CHARS } }, required: [] as string[], additionalProperties: false },
  },
];

export const DESKTOP_TOOL_NAMES: ReadonlySet<string> = new Set(DESKTOP_TOOLS.map((entry) => entry.name));

export const DESKTOP_FIRST_PROMPT =
  " For a desktop app window, read its controls with desktop_read and click the point it gives; take a screenshot when it shows no structure, or for what it leaves out: a picture, a canvas or the files in an icon view.";

export interface DesktopNode {
  id: string;
  depth: number;
  role: string;
  name: string;
  states: string[];
  bounds: [number, number, number, number];
  covered?: boolean;
}

export interface DesktopObservation {
  screen: [number, number];
  app: string | null;
  others: Array<{ app: string; windows: string[] }>;
  nodes: DesktopNode[];
  truncated: boolean;
  hash: string;
}

export type DesktopRead =
  | { observation: DesktopObservation; unavailable?: undefined }
  | { observation?: undefined; unavailable: string };

const UNAVAILABLE: Record<string, string> = {
  "no-reader": "this computer's image has no desktop reader",
  off: "desktop reading is off on this computer",
  timeout: "the apps did not answer in time",
  failed: "the reader could not run",
};

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const words = (value: unknown, limit: number): string => (typeof value === "string" ? value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, limit) : "");
const whole = (value: unknown): value is number => Number.isInteger(value) && Math.abs(value as number) <= 1_000_000;

function node(value: unknown): DesktopNode[] {
  const { id, depth, role, name, states, bounds, covered } = record(value);
  const box = list(bounds);
  if (typeof id !== "string" || !/^[0-9a-f]{8}$/.test(id) || !whole(depth) || depth < 0) return [];
  if (box.length !== 4 || !box.every(whole) || (box[2] as number) <= 0 || (box[3] as number) <= 0) return [];
  return [{
    id,
    depth,
    role: words(role, ROLE_CHARS) || "unknown",
    name: words(name, NAME_CHARS),
    states: list(states).map((state) => words(state, ROLE_CHARS)).filter(Boolean).slice(0, MAX_STATES),
    bounds: box as DesktopNode["bounds"],
    ...(covered === true ? { covered: true } : {}),
  }];
}

export function parseDesktopTree(stdout: string): DesktopRead {
  const line = stdout.length > OUTPUT_CAP ? undefined : stdout.split("\n").reverse().find((entry) => entry.startsWith("{"));
  let answer: Record<string, unknown>;
  try {
    answer = record(JSON.parse(line ?? ""));
  } catch {
    return { unavailable: UNAVAILABLE.failed! };
  }
  if (typeof answer.error === "string") return { unavailable: Object.hasOwn(UNAVAILABLE, answer.error) ? UNAVAILABLE[answer.error]! : UNAVAILABLE.failed! };
  const screen = list(answer.screen);
  if (answer.version !== 1 || screen.length !== 2 || !screen.every((side) => whole(side) && side >= 0) || typeof answer.hash !== "string") {
    return { unavailable: UNAVAILABLE.failed! };
  }
  const all = list(answer.nodes);
  const app = words(answer.app, NAME_CHARS);
  return {
    observation: {
      screen: screen as DesktopObservation["screen"],
      app: app || null,
      others: list(answer.others).slice(0, MAX_APPS).map((other) => ({
        app: words(record(other).app, NAME_CHARS),
        windows: list(record(other).windows).slice(0, MAX_WINDOWS).map((title) => words(title, NAME_CHARS)).filter(Boolean),
      })).filter((other) => other.app),
      nodes: all.slice(0, DESKTOP_TREE_MAX_NODES).flatMap(node),
      truncated: answer.truncated === true || all.length > DESKTOP_TREE_MAX_NODES,
      hash: words(answer.hash, 64),
    },
  };
}

export function desktopPercent(width: number, fullSize = false): number {
  return !fullSize && width > SCREENSHOT_MAX_WIDTH ? Math.floor((SCREENSHOT_MAX_WIDTH * 100) / width) : 100;
}

export function desktopPoint(entry: DesktopNode, screen: DesktopObservation["screen"], fullSize = false): { x: number; y: number } | null {
  const [left, top, wide, high] = entry.bounds;
  const [width, height] = screen;
  const across = left + Math.floor(wide / 2);
  const down = top + Math.floor(high / 2);
  if (across < 0 || down < 0 || (width > 0 && across >= width) || (height > 0 && down >= height)) return null;
  const percent = desktopPercent(width, fullSize);
  return { x: Math.floor((across * percent) / 100), y: Math.floor((down * percent) / 100) };
}

const quoted = (text: string) => JSON.stringify(text);

export function formatDesktopTree(observation: DesktopObservation, fullSize = false): string {
  const open = observation.others.map((other) => (other.windows.length ? `${other.app} (${other.windows.map(quoted).join(", ")})` : other.app));
  const others = open.length ? `Other open apps, readable with app: ${open.join("; ")}` : "";
  const lines = observation.nodes.flatMap((entry) => {
    const point = desktopPoint(entry, observation.screen, fullSize);
    if (!point) return [];
    const name = entry.name ? ` ${quoted(entry.name)}` : "";
    const shown = entry.covered ? ["covered", ...entry.states] : entry.states;
    const states = shown.length ? ` [${shown.join(", ")}]` : "";
    const where = entry.covered ? "" : ` ${point.x},${point.y}`;
    const page = entry.role.startsWith("document ") ? " (a web page or document; its content is not listed here)" : "";
    return [{ text: `${"  ".repeat(Math.min(entry.depth, MAX_INDENT))}${entry.role}${name}${where}${states}${page}`, control: entry.depth > 0, covered: entry.covered === true }];
  });
  if (!lines.some((line) => line.control)) return [DESKTOP_NO_STRUCTURE, others].filter(Boolean).join("\n");
  const head = `${observation.app ?? "App"} (each point is a control's centre in screenshot coordinates)`;
  let room = DESKTOP_TREE_MAX_CHARS - head.length - others.length - DESKTOP_COVERED_NOTE.length - 80;
  const kept: string[] = [];
  let hidden = false;
  for (const line of lines) {
    room -= line.text.length + 1;
    if (room < 0) break;
    kept.push(line.text);
    hidden ||= line.covered;
  }
  const covered = hidden ? DESKTOP_COVERED_NOTE : "";
  const cut = observation.truncated || kept.length < lines.length ? "The list is cut short; take a screenshot for the rest." : "";
  return [head, ...kept, covered, cut, others].filter(Boolean).join("\n");
}

export function desktopTreeCommand(app?: string): string {
  const input = Buffer.from(JSON.stringify(app ? { app: app.slice(0, NAME_CHARS) } : {})).toString("base64");
  return `f=${DESKTOP_TREE_READER}; if [ -r "$f" ]; then /usr/bin/python3 -I "$f" '${input}'; else printf '{"error":"no-reader"}\\n'; fi`;
}

export async function readDesktop(exec: RemoteExec, signal: AbortSignal, app?: string): Promise<DesktopRead> {
  const raw = await exec(desktopTreeCommand(app), signal);
  if (!raw.ok) return { unavailable: words(raw.stderr, 200) || "the computer did not run the reader" };
  return parseDesktopTree(raw.stdout);
}

export async function runDesktopTool(exec: RemoteExec, name: string, args: Record<string, unknown>, signal: AbortSignal, options: { fullSize?: boolean } = {}): Promise<PageToolResult> {
  if (!DESKTOP_TOOL_NAMES.has(name)) return { isError: true, content: [{ type: "text", text: "Unknown desktop tool." }] };
  const read = await readDesktop(exec, signal, typeof args.app === "string" ? args.app : undefined);
  const text = read.observation ? formatDesktopTree(read.observation, options.fullSize) : `${DESKTOP_NO_STRUCTURE} (${read.unavailable})`;
  return { content: [{ type: "text", text }] };
}
