import { isAbsolute, normalize, posix, resolve } from "node:path";
import { runKey } from "./computer-runs.ts";
import { PREVIEW_LINK_ID, PREVIEW_PORT_MAX, PREVIEW_PORT_MIN, type PreviewLinkView, type PreviewOpenInput } from "./preview-link-wire.ts";

export const PREVIEW_LINK_PATH = "/api/internal/preview-link";
export const COMPUTER_HOME = "/home/dog";
export const PREVIEW_WAKE_BUDGET_MS = 150_000;
export const PREVIEW_CALL_WAIT_MS = 5 * 60_000;
export const PREVIEW_COMMAND_MAX = 2000;
export const PREVIEW_NAME_MAX = 60;
export const PREVIEW_CWD_MAX = 1024;

export const PREVIEWS_NEED_OWN_COMPUTERS = "Fixed links work on later.dog's own cloud computers, and this home doesn't use them.";
export const PREVIEWS_NOT_ON_BOX = "Fixed links don't work on a shared box computer yet. Run the page on your own cloud computer instead.";
export const NO_COMPUTER_YET = "You don't have a cloud computer yet, so you have no links.";

export interface PreviewComputer {
  id: string;
  open(input: PreviewOpenInput): Promise<{ preview: PreviewLinkView; created: boolean }>;
  list(): Promise<PreviewLinkView[]>;
  close(previewId: string): Promise<void>;
}

export interface PreviewLinkDeps {
  computer(botId: string, wake: false | { budgetMs: number; wanted?: () => boolean }): Promise<PreviewComputer | null>;
  managedPath?(botId: string, path: string): string | null | undefined;
  managedScope?(botId: string, path: string): unknown;
}

export interface PreviewLinkRequest {
  botId: string;
  body: Record<string, unknown>;
  workingFolder: string | null;
  active?: () => boolean;
}

export interface PreviewLinkAnswer {
  status: number;
  text?: string;
  failed?: boolean;
  error?: string;
}

type Folder = { ok: true; cwd: string } | { ok: false; error: string };

const words = (value: unknown, max: number): string | null | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > max ? null : trimmed || undefined;
};

const onComputer = (path: string) => path === "~" || path.startsWith("~/") || path === COMPUTER_HOME || path.startsWith(`${COMPUTER_HOME}/`);

function withSubdir(base: string, subdir: string | undefined): Folder {
  if (!subdir) return { ok: true, cwd: base };
  const parts = subdir.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (posix.isAbsolute(subdir) || parts.some((part) => part === "." || part === "..")) return { ok: false, error: "subdir must be a folder inside folder." };
  return { ok: true, cwd: posix.join(base, ...parts) };
}

export function previewFolder(request: PreviewLinkRequest, deps: Pick<PreviewLinkDeps, "managedPath" | "managedScope">): Folder {
  const asked = words(request.body.folder, PREVIEW_CWD_MAX);
  const subdir = words(request.body.subdir, PREVIEW_CWD_MAX);
  if (asked === null) return { ok: false, error: `folder must be a path of at most ${PREVIEW_CWD_MAX} characters.` };
  if (subdir === null) return { ok: false, error: `subdir must be a path of at most ${PREVIEW_CWD_MAX} characters.` };
  if (asked && onComputer(asked)) return withSubdir(asked, subdir);
  const candidate = asked ?? request.workingFolder;
  if (!candidate || !isAbsolute(candidate)) {
    return { ok: false, error: "Pass folder: the folder you ran run_on_computer in, or a folder on your cloud computer such as ~/site." };
  }
  const folder = normalize(resolve(candidate));
  const assigned = deps.managedPath?.(request.botId, folder) ?? folder;
  const base = deps.managedScope?.(request.botId, assigned) ? assigned : `${COMPUTER_HOME}/runs/${runKey(folder)}`;
  const placed = withSubdir(base, subdir);
  if (placed.ok && placed.cwd.length > PREVIEW_CWD_MAX) return { ok: false, error: "That folder's path is too long for a link." };
  return placed;
}

function openInput(request: PreviewLinkRequest, cwd: string): { ok: true; input: PreviewOpenInput } | { ok: false; error: string } {
  const { port } = request.body;
  if (typeof port !== "number" || !Number.isInteger(port) || port < PREVIEW_PORT_MIN || port > PREVIEW_PORT_MAX) {
    return { ok: false, error: `Pass port: the port your server listens on, from ${PREVIEW_PORT_MIN} to ${PREVIEW_PORT_MAX}.` };
  }
  const command = words(request.body.command, PREVIEW_COMMAND_MAX);
  if (!command) {
    return { ok: false, error: `Pass command: what starts the server and keeps it running, at most ${PREVIEW_COMMAND_MAX} characters, such as pnpm dev --host 0.0.0.0 --port ${port}.` };
  }
  const name = words(request.body.name, PREVIEW_NAME_MAX);
  if (name === null) return { ok: false, error: `name must be at most ${PREVIEW_NAME_MAX} characters.` };
  return { ok: true, input: { port, command, cwd, ...(name ? { name } : {}), start: true } };
}

const title = (link: PreviewLinkView) => link.name ?? `Port ${link.port}`;

export function servingWords(link: PreviewLinkView): string {
  const serving = link.serving;
  switch (serving?.state) {
    case "answering": return "the page answers";
    case "starting": return "starting";
    case "asleep": return "the computer is asleep; opening the link wakes it and starts the page";
    case "waking": return "the computer is waking";
    case "stopped": return "not running; opening the link starts it";
    case "failed": return `didn't start: ${serving.reason ?? "no reason given"}`;
    case "unavailable": return serving.reason ?? "unavailable";
    case "ended": return "ended";
    default: return "unknown";
  }
}

export function listText(links: readonly PreviewLinkView[]): string {
  if (!links.length) return "You have no fixed links.";
  return links.map((link) => `${title(link)}: ${link.url} (port ${link.port}, ${servingWords(link)}; id ${link.id})`).join("\n");
}

function openedText(link: PreviewLinkView, created: boolean): PreviewLinkAnswer {
  const serving = link.serving;
  const kept = created
    ? "This link stays the same. When your computer sleeps or restarts, opening it wakes the computer, starts the command again and shows a short Starting page until the page answers."
    : "This is the same link as before; the person doesn't need a new one.";
  const share = "Share only this link, never a trycloudflare.com or other tunnel address. Call preview_link with the same port to change the command, list to check on it, or close to end it.";
  if (serving?.state === "answering") return { status: 200, text: [`Ready: ${link.url}`, `The page answers on port ${link.port}. ${kept}`, share].join("\n") };
  if (serving?.state === "starting" || serving?.state === "waking") {
    return { status: 200, text: [`Link: ${link.url}`, `The page is still starting on port ${link.port}; the link shows a Starting page until it answers. ${kept}`, "Call preview_link with action list in a minute to check it answers.", share].join("\n") };
  }
  if (serving?.state === "failed") {
    const lines = [`Link: ${link.url}`, `The page didn't start: ${serving.reason ?? "no reason given"}`];
    if (serving.log) lines.push("", "End of its output:", serving.log);
    lines.push("", "Fix it and call preview_link again with the same port; the link stays the same. Don't share it until it answers.");
    return { status: 200, failed: true, text: lines.join("\n") };
  }
  return { status: 200, failed: true, text: [`Link: ${link.url}`, `The page isn't running: ${servingWords(link)}.`, "Call preview_link again with the same port to start it."].join("\n") };
}

export const STILL_WAKING = "Your cloud computer is still waking up. Call preview_link again in a minute; the link will be the same.";

const failure = (error: unknown): PreviewLinkAnswer => {
  const seen = error as { status?: unknown; httpStatus?: unknown; code?: unknown } | null;
  if (seen?.code === "still_starting") return { status: 409, error: STILL_WAKING };
  const status = [seen?.status, seen?.httpStatus].find((value): value is number => typeof value === "number" && value >= 400 && value < 600) ?? 502;
  return { status, error: error instanceof Error ? error.message : String(error) };
};

export async function handlePreviewLink(request: PreviewLinkRequest, deps: PreviewLinkDeps): Promise<PreviewLinkAnswer> {
  const action = request.body.action ?? "open";
  try {
    if (action === "list") {
      const computer = await deps.computer(request.botId, false);
      return { status: 200, text: computer ? listText(await computer.list()) : NO_COMPUTER_YET };
    }
    if (action === "close") {
      const id = typeof request.body.id === "string" ? request.body.id.trim() : "";
      if (!PREVIEW_LINK_ID.test(id)) return { status: 400, error: "Pass id: the link's id from preview_link with action list." };
      const computer = await deps.computer(request.botId, false);
      if (!computer) return { status: 404, error: NO_COMPUTER_YET };
      await computer.close(id);
      return { status: 200, text: "Closed. That link now says it has ended and can't be opened again." };
    }
    if (action !== "open") return { status: 400, error: 'action must be "open", "list" or "close".' };
    const folder = previewFolder(request, deps);
    if (!folder.ok) return { status: 400, error: folder.error };
    const asked = openInput(request, folder.cwd);
    if (!asked.ok) return { status: 400, error: asked.error };
    const computer = await deps.computer(request.botId, { budgetMs: PREVIEW_WAKE_BUDGET_MS, ...(request.active ? { wanted: request.active } : {}) });
    if (!computer) return { status: 409, error: "Your cloud computer couldn't be reached. Try again in a minute." };
    if (request.active && !request.active()) return { status: 409, error: "This turn ended before the link was made." };
    const opened = await computer.open(asked.input);
    return openedText(opened.preview, opened.created);
  } catch (error) {
    return failure(error);
  }
}
