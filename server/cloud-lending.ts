import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { RoutineRunTrigger } from "./routines.ts";

type Card = { requestId?: string; answered?: string; answeredText?: string; dismissed?: boolean; autoApplied?: boolean; answeredBy?: { kind: string; person?: string } };
type Line = { id: string; role: string; peerAsk?: unknown; sender?: { id?: string }; card?: Card; ownersRoutine?: boolean };

export interface CloudLendingTurn {
  request: { messageId?: string; generations: ReadonlySet<string>; stopped?: boolean; automation?: RoutineRunTrigger } | undefined;
  generation: string;
  thread: readonly Line[];
  handoff?: { ownerSent: boolean; macOwnerSent?: boolean };
  guestDriven?: boolean;
  starters?: readonly (string | undefined)[];
  reportsFromOthers?: boolean;
  ownerPerson: (person: string | undefined) => boolean;
  ownersOwnDogs?: boolean;
  cardAnswerer: (card: Card) => string | undefined;
  routineRun: () => { triggerSource: RoutineRunTrigger; ownerStarted: boolean; ownerAuthored: boolean } | null;
}

const personOf = (line: Line | undefined) => line?.role === "user" && !line.peerAsk ? line.sender?.id : undefined;

export function ownersLine(line: Line | undefined, ownerPerson: (person: string | undefined) => boolean, ownersOwnDogs: boolean): boolean {
  if (ownerPerson(personOf(line))) return true;
  if (line?.role !== "user" || line.ownersRoutine === false) return false;
  return line.ownersRoutine === true || (ownersOwnDogs && (Boolean(line.peerAsk) || !line.sender?.id));
}

export type CloudLendingRefusal = "stopped" | "not-owner" | "someone-else";

export function cloudHomeMacLendingRefusal(turn: CloudLendingTurn): CloudLendingRefusal | null {
  return cloudHomeLendingRefusal(turn, true);
}

export function cloudHomeLendingRefusal(turn: CloudLendingTurn, mac = false): CloudLendingRefusal | null {
  const request = turn.request?.generations.has(turn.generation) ? turn.request : undefined;
  if (request?.stopped) return "stopped";
  if (turn.handoff) {
    if (!(mac ? turn.handoff.macOwnerSent ?? turn.handoff.ownerSent : turn.handoff.ownerSent)) return "not-owner";
  } else if (request?.automation !== undefined) {
    const run = turn.routineRun();
    const owners = request.automation !== "webhook" && Boolean(run) && run!.triggerSource !== "webhook" &&
      run!.ownerAuthored && (run!.triggerSource !== "manual" || run!.ownerStarted);
    if (!owners) return "not-owner";
  }
  if (turn.guestDriven || turn.reportsFromOthers) return "someone-else";
  if (turn.starters?.some((person) => person !== undefined && !turn.ownerPerson(person))) return "someone-else";
  if (!mac) {
    const clean = ownerOnlyConversation(turn.thread, turn.ownerPerson, turn.cardAnswerer,
      request?.automation !== undefined ? request.messageId : undefined, turn.ownersOwnDogs === true);
    return clean ? null : "someone-else";
  }
  const otherPerson = turn.thread.some(line => {
    const person = line.role === "user" ? line.sender?.id : undefined;
    const answerer = answeredByPerson(line.card) ? turn.cardAnswerer(line.card!) : undefined;
    return (person !== undefined && !turn.ownerPerson(person)) ||
      (answerer !== undefined && !turn.ownerPerson(answerer));
  });
  return otherPerson ? "someone-else" : null;
}

export function ownerOnlyConversation(
  thread: readonly Line[],
  ownerPerson: (person: string | undefined) => boolean,
  cardAnswerer: (card: Card) => string | undefined,
  exempt?: string,
  ownersOwnDogs = false,
): boolean {
  return thread.every(line =>
    (line.role !== "user" || line.id === exempt || ownersLine(line, ownerPerson, ownersOwnDogs)) &&
    (!answeredByPerson(line.card) || ownerPerson(cardAnswerer(line.card!))));
}

function answeredByPerson(card: Card | undefined): boolean {
  if (!card || (card.autoApplied && !card.answeredBy)) return false;
  return (Boolean(card.answered) && card.answered !== "unavailable" && card.dismissed !== true) || Boolean(card.answeredText);
}

type RoutineShape = {
  prompt?: string; target?: unknown; botId?: string; groupId?: string; attachments?: { id: string; path: string }[];
  schedule?: unknown; runOn?: string;
};

export function routineFingerprint(routine: RoutineShape): string {
  const attachments = (routine.attachments ?? []).map(attachment => [attachment.id, attachment.path]);
  return createHash("sha256").update(JSON.stringify([
    routine.prompt ?? "", routine.target ?? null, routine.botId ?? "", routine.groupId ?? null, attachments,
    routine.schedule ?? null, routine.runOn ?? null,
  ])).digest("hex");
}

export function routineReportMark(run: { triggerSource: string; ownerAuthored: boolean; ownerStarted: boolean }): boolean {
  if (run.triggerSource === "webhook" || !run.ownerAuthored) return false;
  return run.triggerSource !== "manual" || run.ownerStarted;
}

export function reportFromOthers(
  line: { kind?: string; webhookPost?: boolean; ownersRoutine?: boolean; routineRun?: { routineId: string } },
  liveOwnersRoutine: (routineId: string) => boolean,
  provenNeutralStatus: () => boolean = () => false,
): boolean {
  if (line.webhookPost) return true;
  if (line.kind !== "routine.run" || !line.routineRun) return false;
  if (line.ownersRoutine !== undefined) return !line.ownersRoutine;
  return !liveOwnersRoutine(line.routineRun.routineId) && !provenNeutralStatus();
}

const authorsFile = z.object({
  version: z.literal(1),
  routines: z.record(z.string().max(128), z.string().regex(/^[a-f0-9]{64}$/)),
  writers: z.record(z.string().max(128), z.string().regex(/^p_[\w-]{22}$/)).optional(),
  runs: z.record(z.string().max(128), z.boolean()).optional(),
}).strict();

const MAX_ATTESTED_RUNS = 5000;

export function createCloudRoutineAuthors(file: string) {
  let routines: Record<string, string> = {};
  let writers: Record<string, string> = {};
  let runs: Record<string, boolean> = {};
  try {
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1_000_000) {
        const parsed = authorsFile.parse(JSON.parse(readFileSync(file, "utf8")));
        routines = parsed.routines;
        writers = parsed.writers ?? {};
        runs = parsed.runs ?? {};
      }
    }
  } catch { routines = {}; writers = {}; runs = {}; }
  const save = () => writeFileAtomic(file, JSON.stringify({ version: 1, routines, writers, runs }), { mode: 0o600 });
  return {
    attestRun(runId: string, owners: boolean) {
      if (Object.hasOwn(runs, runId)) return;
      const kept = Object.entries(runs).slice(-(MAX_ATTESTED_RUNS - 1));
      runs = { ...Object.fromEntries(kept), [runId]: owners };
      save();
    },
    runAttestation(runId: string): boolean | undefined { return Object.hasOwn(runs, runId) ? runs[runId] : undefined; },
    record(id: string, routine: RoutineShape) { routines = { ...routines, [id]: routineFingerprint(routine) }; save(); },
    forget(id: string) { if (Object.hasOwn(routines, id)) { const next = { ...routines }; delete next[id]; routines = next; save(); } },
    wrote(id: string, person: string) { if (writers[id] !== person) { writers = { ...writers, [id]: person }; save(); } },
    writer(id: string): string | undefined { return Object.hasOwn(writers, id) ? writers[id] : undefined; },
    remove(id: string) {
      if (!Object.hasOwn(routines, id) && !Object.hasOwn(writers, id)) return;
      const nextRoutines = { ...routines }; delete nextRoutines[id]; routines = nextRoutines;
      const nextWriters = { ...writers }; delete nextWriters[id]; writers = nextWriters;
      save();
    },
    authored(id: string, routine: RoutineShape) { return Object.hasOwn(routines, id) && routines[id] === routineFingerprint(routine); },
    recorded(id: string): boolean { return Object.hasOwn(routines, id); },
    people(): Set<string> { return new Set(Object.values(writers)); },
    reassign(move: (person: string) => boolean, to: string): string[] {
      const moved: string[] = [];
      const next = { ...writers };
      for (const [id, person] of Object.entries(writers)) if (person !== to && move(person)) { next[id] = to; moved.push(id); }
      if (moved.length) { writers = next; save(); }
      return moved;
    },
  };
}
