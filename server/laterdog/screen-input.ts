import type { ExecResult, RemoteExec } from "./page-tools.ts";
import { neverRan, refusedBeforeSending, type CommandTicket, type DogCommands } from "./unanswered-commands.ts";

export const UNANSWERED_INPUT_TEXT = "Not done this time. This same action was just sent to your cloud computer and no answer came back, so it may already have happened. Take a screenshot, and if the screen still needs it, send it again.";
export const INPUT_MAY_HAVE_HAPPENED = "No answer came back, so this may have happened. Take a screenshot before doing it again.";

const INPUT_TOOLS: ReadonlySet<string> = new Set(["click", "drag", "type_text", "key_press", "page_click", "page_press"]);
const LOOKS: ReadonlySet<string> = new Set(["screenshot", "zoom", "page_read", "page_text", "page_open", "page_back"]);

export const BOX_SCREEN = "box-screen";

export function screenInputKey(screen: string, name: string, args: Record<string, unknown>): string | null {
  if (!INPUT_TOOLS.has(name)) return null;
  return `\0screen\0${screen}\0${name}\0${JSON.stringify(Object.keys(args).sort().map((key) => [key, args[key]]))}`;
}

export type ScreenSeen = "picture" | "words";

export type ScreenStep = <R extends { isError?: boolean }>(name: string, args: Record<string, unknown>, act: (ticket?: CommandTicket, report?: (seen: ScreenSeen) => void) => Promise<R>) => Promise<R | { isError: true; content: [{ type: "text"; text: string }] }>;

export function screenInputs(commands: DogCommands | undefined, screen: string, wanted: () => boolean, used?: (tool: string, ok: boolean, seen?: ScreenSeen) => void) {
  const sent: CommandTicket[] = [];
  let looked = false;
  const step: ScreenStep = async (name, args, act) => {
    const key = screenInputKey(screen, name, args);
    const opened = key === null ? undefined : commands?.open(key, wanted, { refusal: UNANSWERED_INPUT_TEXT, untilSeen: screen });
    if (opened && "refusal" in opened) return { isError: true, content: [{ type: "text", text: opened.refusal }] };
    if (opened) sent.push(opened.ticket);
    let ok = false;
    let seen: ScreenSeen | undefined;
    try {
      const result = await act(opened?.ticket, (report) => { seen = report; });
      ok = !result.isError;
      looked ||= seen === undefined ? LOOKS.has(name) && ok : seen === "picture" && ok;
      return result;
    } finally {
      if (seen) used?.(name, ok, seen);
      else used?.(name, ok);
    }
  };
  const settle = async (answered: boolean) => {
    if (!sent.length && !looked) return;
    const delivered = answered && wanted();
    for (const ticket of sent.splice(0)) await ticket.close(delivered);
    if (delivered && looked) commands?.seen(screen);
  };
  return { step, settle };
}

type Noted = { content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>; isError?: boolean };

export function sentInput(exec: RemoteExec, ticket: CommandTicket | undefined) {
  let lost = false;
  const send: RemoteExec = !ticket ? exec : async (command, signal) => {
    await ticket.send();
    if (signal.aborted) {
      ticket.notSent();
      signal.throwIfAborted();
    }
    let raw: ExecResult;
    try {
      raw = await exec(command, signal);
    } catch (error) {
      if (refusedBeforeSending(error)) ticket.notSent();
      throw error;
    }
    ticket.saw(raw);
    lost = raw.exitCode === null && !neverRan(raw);
    return raw;
  };
  const noted = <R extends Noted>(result: R): R =>
    lost ? { ...result, isError: true, content: [...result.content, { type: "text", text: INPUT_MAY_HAVE_HAPPENED }] } : result;
  return { send, noted };
}
