import type { ExecResult, RemoteExec } from "./page-tools.ts";
import { neverRan, refusedBeforeSending, type CommandTicket, type DogCommands } from "./unanswered-commands.ts";

export const UNANSWERED_INPUT_TEXT = "Not done this time. Exactly this action was already sent to your cloud computer and no answer came back, so it may have happened. Take a screenshot, and repeat it only if it did not take effect.";
export const INPUT_MAY_HAVE_HAPPENED = "No answer came back, so this may have happened. Take a screenshot before doing it again.";

const INPUT_TOOLS: ReadonlySet<string> = new Set(["click", "drag", "type_text", "key_press", "page_click", "page_press"]);

export function screenInputKey(name: string, args: Record<string, unknown>): string | null {
  if (!INPUT_TOOLS.has(name)) return null;
  return `\0screen\0${name}\0${JSON.stringify(Object.keys(args).sort().map((key) => [key, args[key]]))}`;
}

export type ScreenInputs = <R>(name: string, args: Record<string, unknown>, act: (ticket?: CommandTicket) => Promise<R>) => Promise<R | { isError: true; content: [{ type: "text"; text: string }] }>;

export function screenInputs(commands: DogCommands | undefined, wanted: () => boolean): ScreenInputs {
  return async (name, args, act) => {
    const key = screenInputKey(name, args);
    const opened = key === null ? undefined : commands?.open(key, wanted, UNANSWERED_INPUT_TEXT);
    if (!opened) return act();
    if ("refusal" in opened) return { isError: true, content: [{ type: "text", text: opened.refusal }] };
    let delivered = false;
    try {
      const result = await act(opened.ticket);
      delivered = wanted();
      return result;
    } finally {
      await opened.ticket.close(delivered);
    }
  };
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
