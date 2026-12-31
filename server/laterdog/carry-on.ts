import type { ModelSelection } from "../../shared/wire.ts";
import { failedTurnTool, type FailedTurnTool } from "../../shared/failed-turn.ts";
import { CONTINUE_AFTER_RESET, carryOnNotice, limitRowToReplace, selectionOnAccount, type AccountBattery, type BatteryAccount } from "./account-battery.ts";
import type { Notice, PathMessage } from "./continue-on-account.ts";
import { waitsOnPerson } from "./account-needs-you.ts";

export interface CarryOnInput {
  battery: AccountBattery;
  accounts: readonly BatteryAccount[];
  threadId: string;
  selection: ModelSelection;
  generation: string | undefined;
  path: readonly PathMessage[];
}

export type CarryOnOutcome = "started" | "full" | "skipped" | "needs-you";

export type CarryOnRows = (tool: Notice | FailedTurnTool, replaceId?: string) => void;

function keptRequest(input: CarryOnInput) {
  const { battery, accounts, threadId, selection, path } = input;
  if (!battery.enabled) return undefined;
  const turn = battery.keptTurn(threadId, input.generation);
  const at = path.findIndex((message) => message.id === turn?.requestMessageId);
  if (!turn?.rerun || (turn.requestMessageId && at === -1)) return undefined;
  const routed = battery.route(selection, accounts, threadId).instanceId;
  const to = accounts.find((account) => account.instanceId === routed);
  return to?.eligible ? { at, to } : undefined;
}

export function carriesOn(input: CarryOnInput): boolean {
  return keptRequest(input) !== undefined;
}

export function carryOnAfterReset(input: CarryOnInput & {
  full: boolean;
  write: CarryOnRows;
}): CarryOnOutcome {
  const { battery, accounts, selection, path } = input;
  const kept = keptRequest(input);
  if (kept && waitsOnPerson(battery.decide(selection, accounts, input.threadId))) return "needs-you";
  if (!kept || battery.restOf(kept.to, accounts, selectionOnAccount(selection, kept.to, accounts, battery.preferredFor(input.threadId)).model)) return "skipped";
  if (input.full) return "full";
  const turn = battery.takeTurn(input.threadId, input.generation)!;
  battery.arrive(input.threadId, selection, kept.to.instanceId, accounts, false);
  const name = kept.to.displayName || kept.to.instanceId;
  input.write({ name: `recovery: ${carryOnNotice(name)}`, ok: true, carry: { from: turn.instanceId, to: kept.to.instanceId } }, (limitRowToReplace(path, turn.requestMessageId) ?? path.findLast((message) => message.tool?.quota))?.id);
  const toolRan = path.slice(kept.at + 1).some((message) => message.kind === "activity" && Boolean(message.tool?.itemId));
  void turn.rerun!(toolRan || path.slice(kept.at + 1).some((message) => message.role === "user") ? CONTINUE_AFTER_RESET : null).catch((error: unknown) => {
    input.write(failedTurnTool(`Could not carry on with ${name}: ${error instanceof Error ? error.message : String(error)}`));
  });
  return "started";
}
