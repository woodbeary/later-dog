import type { BotActivity, WireMessage, WireWaitingOn } from "../../shared/wire.ts";
import { servedInItsOwnTurn, type RoomHandoff } from "../room-handoffs.ts";
import type { ComputerJob } from "./computer-jobs.ts";
import { fromPerson } from "./job-wake.ts";

const ENDED: ReadonlySet<RoomHandoff["status"]> = new Set(["completed", "failed", "cancelled"]);

export interface HandoffWait {
  waitingForTeammates: boolean;
  waitingOn?: WireWaitingOn[];
}

export function handoffWait(busy: boolean, awaitingReplies: boolean, sentStillOpen: boolean, dogs: () => WireWaitingOn[]): HandoffWait {
  if (busy || (!awaitingReplies && !sentStillOpen)) return { waitingForTeammates: false };
  return { waitingForTeammates: awaitingReplies, waitingOn: dogs() };
}

export function runningErrand(threadId: string, nodes: Iterable<RoomHandoff>): RoomHandoff | undefined {
  for (const node of nodes) if (node.threadId === threadId && servedInItsOwnTurn(node)) return node;
  return undefined;
}

export function errandForCommand(threadId: string, nodes: Iterable<RoomHandoff>, turnRequest: string | undefined, helperFromBeforeStillWorking: (startedAt: number) => boolean): string | undefined {
  const errand = runningErrand(threadId, nodes);
  if (errand?.startedAt === undefined || errand.id !== turnRequest) return undefined;
  return helperFromBeforeStillWorking(errand.startedAt) ? undefined : errand.id;
}

export function errandOver(job: Pick<ComputerJob, "errandId" | "startedAt">, nodes: ReadonlyMap<string, RoomHandoff>, path: readonly WireMessage[]): boolean {
  const errand = job.errandId ? nodes.get(job.errandId) : undefined;
  if (!errand || !ENDED.has(errand.status)) return false;
  return !path.some((message) => fromPerson(message) && message.at >= errand.createdAt && message.at <= job.startedAt);
}

export interface OlderWorkFields {
  activity?: BotActivity;
  waitingForTeammates: boolean;
  waitingOn?: WireWaitingOn[];
  helpersWorking?: number;
}

export function olderWorkFields(busy: boolean, activity: BotActivity | undefined, handoff: HandoffWait, helpers = 0): OlderWorkFields {
  const helpersWorking = busy ? 0 : Math.max(0, helpers);
  return {
    ...(activity ? { activity } : {}),
    waitingForTeammates: handoff.waitingForTeammates,
    ...(handoff.waitingOn ? { waitingOn: handoff.waitingOn } : {}),
    ...(helpersWorking ? { helpersWorking } : {}),
  };
}
