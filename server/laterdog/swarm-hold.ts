import type { WireMessage } from "../../shared/wire.ts";
import { awaitsReply, type RoomHandoff } from "../room-handoffs.ts";
import { isGatherLine } from "./swarm.ts";

export type SwarmHold = "teammate" | "unasked" | "results";

export interface SwarmHoldSources {
  requests(): Iterable<RoomHandoff>;
  rootOf(request: RoomHandoff): RoomHandoff | undefined;
  joining(requestId: string): boolean;
  unasked(threadId: string): boolean;
  path(threadId: string): readonly Pick<WireMessage, "role" | "kind" | "tool" | "fromRoutine">[];
}

const IN_HAND: ReadonlySet<RoomHandoff["status"]> = new Set(["running", "resume", "needs-you"]);

const WHY: Record<SwarmHold, string> = {
  teammate: "a teammate is waiting for your answer, and a swarm's results would only come back after you have given it",
  unasked: "this is a routine, webhook or unattended run, so nobody is waiting and its report is taken when the turn ends",
  results: "swarm results already came back here and nobody has written since",
};

export const swarmHeldText = (hold: SwarmHold): string =>
  `start_swarm is not available in this turn: ${WHY[hold]}. Do the work here or with your own helpers.`;

export function swarmHold(sources: SwarmHoldSources, threadId: string): SwarmHold | undefined {
  const inHand = [...sources.requests()].filter((request) => request.parentId && !request.groupId && request.threadId === threadId &&
    (IN_HAND.has(request.status) || sources.joining(request.id)));
  if (inHand.some(awaitsReply)) return "teammate";
  if (sources.unasked(threadId) || inHand.some((request) => sources.rootOf(request)?.routineRunId)) return "unasked";
  const path = sources.path(threadId);
  for (let at = path.length - 1; at >= 0; at -= 1) {
    const line = path[at]!;
    if (line.role === "user" && line.kind === "text") return line.fromRoutine ? "unasked" : undefined;
    if (line.kind === "activity" && isGatherLine(line.tool?.name)) return "results";
  }
  return undefined;
}
