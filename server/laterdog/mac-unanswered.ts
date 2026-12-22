import { didNotRun, type SharedComputerOperation, type SharedComputers } from "../shared-computers.ts";
import type { DogCommands } from "./unanswered-commands.ts";

export const UNANSWERED_MAC_COMMAND_TEXT = "Not run this time. A command with exactly this text was already sent to this Mac and no answer came back, so it may have run. Check whether it took effect, and send it again only if it is still needed.";

export const macCommandKey = (computerId: string, cwd: string, command: string) => `\0mac\0${JSON.stringify([computerId, cwd, command.trim()])}`;
export const macTextKey = (to: string, text: string) => `\0mac-text\0${JSON.stringify([to, text])}`;
const addressSet = (addresses: string[] = []) => addresses.map((address) => address.toLowerCase()).sort();
export const macEmailKey = (email: { to: string[]; cc?: string[]; subject: string; body: string }) =>
  `\0mac-email\0${JSON.stringify([addressSet(email.to), addressSet(email.cc), email.subject, email.body])}`;

export const macCallerGone = () => Object.assign(new Error("The requesting turn ended"), { status: 401 });

export function heldMacResend(commands: DogCommands, macs: Pick<SharedComputers, "list" | "known">, principal: string | null, input: Record<string, unknown>): string | null {
  const { action, command, cwd, computer_id: named } = input;
  if (action !== "run_command" || typeof command !== "string" || !command) return null;
  const online = macs.list(principal);
  const targets = typeof named === "string" ? [named] : online.length > 1 ? [] : (online.length ? online : macs.known(principal)).map((mac) => mac.id);
  for (const computerId of targets) {
    const opened = commands.open(macCommandKey(computerId, typeof cwd === "string" ? cwd : "", command), () => false, { refusal: UNANSWERED_MAC_COMMAND_TEXT });
    if ("refusal" in opened) return opened.refusal;
  }
  return null;
}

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
  if (!wanted()) throw macCallerGone();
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
