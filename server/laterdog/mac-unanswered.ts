import { didNotRun, type SharedComputerOperation, type SharedComputers } from "../shared-computers.ts";
import { answeredWithoutError, answerWasLost, macInputHold, macScreenName, screenUse, type DogMacScreens, type MacCall, type MacHold } from "./mac-exact.ts";
import type { DogCommands } from "./unanswered-commands.ts";

export const UNANSWERED_MAC_COMMAND_TEXT = "Not run this time. A command with exactly this text was already sent to this Mac and no answer came back, so it may have run. Check whether it took effect, and send it again only if it is still needed.";

export const macCommandKey = (computerId: string, cwd: string, command: string) => `\0mac\0${JSON.stringify([computerId, cwd, command.trim()])}`;
export const macTextKey = (to: string, text: string) => `\0mac-text\0${JSON.stringify([to, text])}`;
const addressSet = (addresses: string[] = []) => addresses.map((address) => address.toLowerCase()).sort();
export const macEmailKey = (email: { to: string[]; cc?: string[]; subject: string; body: string }) =>
  `\0mac-email\0${JSON.stringify([addressSet(email.to), addressSet(email.cc), email.subject, email.body])}`;

export const macCallerGone = () => Object.assign(new Error("The requesting turn ended"), { status: 401 });

function macHold(computerId: string, call: MacCall, exact: boolean): MacHold | null {
  if (call.action !== "run_command") return exact ? macInputHold(computerId, call) : null;
  const written = call.shown?.command ?? call.command;
  return written ? { key: macCommandKey(computerId, (call as { cwd?: string }).cwd ?? "", written), refusal: UNANSWERED_MAC_COMMAND_TEXT } : null;
}

export function heldMacResend(commands: DogCommands, macs: Pick<SharedComputers, "list" | "known">, principal: string | null, input: Record<string, unknown>, exact = false): string | null {
  const { action, command, cwd, computer_id: named } = input;
  if (typeof action !== "string" || (command !== undefined && typeof command !== "string") || (cwd !== undefined && typeof cwd !== "string")) return null;
  const online = macs.list(principal);
  const targets = typeof named === "string" ? [named] : online.length > 1 ? [] : (online.length ? online : macs.known(principal)).map((mac) => mac.id);
  for (const computerId of targets) {
    const hold = macHold(computerId, input as unknown as MacCall, exact);
    if (!hold) return null;
    const opened = commands.open(hold.key, () => false, hold);
    if ("refusal" in opened) return opened.refusal;
  }
  return null;
}

export type MacHandOver = (request: () => Promise<unknown>) => Promise<unknown>;

const refusedResult = (text: string) => ({ content: [{ type: "text", text }], isError: true });

export async function onceOnMac(
  commands: DogCommands,
  computerId: string | undefined,
  operation: SharedComputerOperation,
  wanted: () => boolean,
  run: (handOver: MacHandOver) => Promise<unknown>,
  screens: DogMacScreens | null = null,
): Promise<unknown> {
  const mac = computerId ?? "";
  const hold = macHold(mac, operation, screens !== null);
  const use = screens ? screenUse(operation) : null;
  let looked = false;
  const watched = async (request: () => Promise<unknown>) => {
    screens?.using(mac, operation);
    const reply = await request();
    screens?.saw(mac, operation, reply);
    looked ||= use === "view" && answeredWithoutError(reply);
    return reply;
  };
  if (!hold) {
    const result = await run(watched);
    if (looked && wanted()) commands.seen(macScreenName(mac));
    return result;
  }
  if (!wanted()) throw macCallerGone();
  const opened = commands.open(hold.key, wanted, hold);
  if ("refusal" in opened) return refusedResult(opened.refusal);
  const { ticket } = opened;
  let answered = false;
  try {
    const result = await run(async (request) => {
      await ticket.send();
      try {
        const reply = await watched(request);
        if (operation.action === "run_command" || !answerWasLost(reply)) ticket.saw({ exitCode: 0 });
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
