import { failedTurnCause } from "../../shared/failed-turn.ts";
import type { TaskOpenedBy } from "../../shared/wire.ts";
import { startedFromTask } from "./dog-tasks.ts";
import { STOPPED_NOTICE } from "./stopped-notice.ts";
import { PART_STOPPED } from "./swarm.ts";

export const NO_REPLY = "it stopped without a reply";
export const TURN_FAILED = "its turn ended with an error";
export const DELETED = "it was deleted";

export interface ChildRow {
  role: string;
  kind?: string;
  text?: string;
  at?: number;
  turnId?: string;
  turnTerminal?: boolean;
  turnSucceeded?: boolean;
  tool?: { name: string; ok?: boolean; itemId?: string };
  comm?: unknown;
}

export type ChildOutcome = { state: "done"; reply: string } | { state: "failed"; why: string } | { state: "open" };

const errorWords = (row: ChildRow): string | null =>
  row.tool && row.tool.ok === false && !row.tool.itemId && !row.comm ? failedTurnCause(row.tool.name) : null;

export function childOutcome(rows: readonly ChildRow[], since: number): ChildOutcome {
  const said = rows.filter((row) => row.role === "bot" && (row.at ?? 0) >= since);
  const reply = said.findLast((row) => row.kind === "text" && row.turnTerminal === true && row.turnSucceeded === true && Boolean(row.text))?.text;
  if (reply) return { state: "done", reply };
  const error = said.map(errorWords).findLast((words): words is string => Boolean(words));
  if (error) return { state: "failed", why: error };
  if (said.some((row) => row.tool?.name === STOPPED_NOTICE.name)) return { state: "failed", why: PART_STOPPED };
  if (said.some((row) => row.turnSucceeded === false)) return { state: "failed", why: TURN_FAILED };
  return { state: "open" };
}

export function personWroteIn(rows: readonly { role: string }[]): boolean {
  return rows.filter((row) => row.role === "user").length > 1;
}

export function writtenByDog(openedBy: TaskOpenedBy | undefined, dogId: string, rows: readonly { role: string }[]): boolean {
  return startedFromTask(openedBy, dogId) && !personWroteIn(rows);
}
