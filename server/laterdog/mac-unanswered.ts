import { didNotRun, type SharedComputerOperation } from "../shared-computers.ts";
import type { DogCommands } from "./unanswered-commands.ts";

export const UNANSWERED_MAC_COMMAND_TEXT = "Not run this time. A command with exactly this text was already sent to this Mac and no answer came back, so it may have run. Check whether it took effect, and send it again only if it is still needed.";

export const macCommandKey = (computerId: string, cwd: string, command: string) => `\0mac\0${JSON.stringify([computerId, cwd, command.trim()])}`;
export const macTextKey = (to: string, text: string) => `\0mac-text\0${JSON.stringify([to, text])}`;
export const macEmailKey = (email: { to: string[]; cc?: string[]; subject: string; body: string }) =>
  `\0mac-email\0${JSON.stringify([email.to, email.cc ?? [], email.subject, email.body])}`;

export type MacHandOver = (request: () => Promise<unknown>) => Promise<unknown>;

export async function onceOnMac(
  commands: DogCommands,
  computerId: string | undefined,
  operation: SharedComputerOperation,
  wanted: () => boolean,
  run: (handOver: MacHandOver) => Promise<unknown>,
): Promise<unknown> {
  const written = operation.action === "run_command" ? operation.shown?.command ?? operation.command : undefined;
  if (!written) return await run((request) => request());
  const opened = commands.open(macCommandKey(computerId ?? "", operation.cwd ?? "", written), wanted, { refusal: UNANSWERED_MAC_COMMAND_TEXT });
  if ("refusal" in opened) return { content: [{ type: "text", text: opened.refusal }], isError: true };
  const { ticket } = opened;
  let answered = false;
  try {
    const result = await run(async (request) => {
      await ticket.send();
      try {
        const reply = await request();
        ticket.saw({ exitCode: 0 });
        return reply;
      } catch (error) {
        if (didNotRun(error)) ticket.notSent();
        throw error;
      }
    });
    answered = true;
    return result;
  } finally {
    await ticket.close(answered && wanted());
  }
}
