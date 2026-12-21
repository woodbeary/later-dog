import { type MoveRecord, type RetirementRow, type StoredPackage, moveRecords, retirementCheck, storedPackages } from "./box-migrate";
import { HEAVY_DOG_PROMOTE_BYTES } from "./box-keeping";
import { personalBox } from "./box-routes";
import type { ComputerView, DogComputer } from "./computer";
import type { ComputerRegistry } from "./registry";
import { placedObject } from "../../../../shared/placement";

export type RetireMode = "off" | "report" | "delete";

export interface RetireSettings {
  mode: RetireMode;
  max: number;
  keep: Set<string>;
}

export interface RetireDeps {
  persons(): Promise<string[]>;
  computers(person: string): Promise<ComputerView[]>;
  records(person: string): Promise<MoveRecord[]>;
  packages(person: string, records: MoveRecord[]): Promise<Map<string, StoredPackage>>;
  placedDogs(person: string): Promise<Set<string>>;
  remove(person: string, computer: string): Promise<boolean>;
  now(): number;
}

export interface RetireOutcome {
  person: string;
  retired: string[];
  due: string[];
  held: Array<{ computer: string; why: string }>;
}

export const RETIRE_DAILY_MAX = 10;

export function retireSettings(env: { RETIRE_DAILY?: string; RETIRE_DAILY_MAX?: string; RETIRE_KEEP_DOGS?: string }): RetireSettings {
  const mode = env.RETIRE_DAILY === "delete" || env.RETIRE_DAILY === "report" ? env.RETIRE_DAILY : "off";
  const max = Number(env.RETIRE_DAILY_MAX);
  const keep = new Set((env.RETIRE_KEEP_DOGS ?? "").split(",").map((dog) => dog.trim()).filter(Boolean));
  return { mode, max: Number.isInteger(max) && max >= 0 ? max : RETIRE_DAILY_MAX, keep };
}

export function holdReason(row: RetirementRow, placed: Set<string>, keep: Set<string>): string | null {
  if (!row.retirable) return row.reason;
  if (!row.package?.matches) return "Its stored package is missing or differs from the move record.";
  if (!row.dog) return "No dog is recorded for its move.";
  if (keep.has(row.dog)) return "Its dog is on the keep list.";
  if (row.package.bytes !== null && row.package.bytes >= HEAVY_DOG_PROMOTE_BYTES) return "Its stored package is too large for a shared box, so its dedicated computer is kept.";
  if (!placed.has(row.dog)) return "Its dog is not placed on the box.";
  return null;
}

export async function retireDaily(deps: RetireDeps, settings: RetireSettings): Promise<RetireOutcome[]> {
  if (settings.mode === "off") return [];
  const outcomes: RetireOutcome[] = [];
  let left = settings.max;
  for (const person of await deps.persons()) {
    const views = await deps.computers(person);
    const present = new Set(views.map((view) => view.id));
    const records = (await deps.records(person)).filter((record) => present.has(record.computer));
    const rows = retirementCheck(views, records, deps.now(), await deps.packages(person, records));
    const placed = await deps.placedDogs(person);
    const outcome: RetireOutcome = { person, retired: [], due: [], held: [] };
    for (const row of rows) {
      if (!records.some((record) => record.computer === row.computer)) continue;
      const why = holdReason(row, placed, settings.keep);
      if (why) outcome.held.push({ computer: row.computer, why });
      else outcome.due.push(row.computer);
    }
    if (settings.mode === "delete") {
      for (const computer of outcome.due) {
        if (left <= 0) break;
        left -= 1;
        if (await deps.remove(person, computer)) outcome.retired.push(computer);
        else outcome.held.push({ computer, why: "The delete was refused; it is tried again tomorrow." });
      }
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

export async function boxPersons(bucket: R2Bucket): Promise<string[]> {
  const persons: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: "box/", delimiter: "/", ...(cursor ? { cursor } : {}) });
    for (const prefix of listed.delimitedPrefixes) persons.push(prefix.slice("box/".length, -1));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return persons.filter(Boolean);
}

export function retireDeps(env: Env): RetireDeps {
  const registry = (person: string): DurableObjectStub<ComputerRegistry> => placedObject(env.REGISTRY, person);
  const computer = (id: string): DurableObjectStub<DogComputer> => placedObject(env.COMPUTER, id);
  return {
    persons: () => boxPersons(env.BOX_STATE),
    computers: async (person) => await registry(person).list(),
    records: (person) => moveRecords(env.BOX_STATE, person),
    packages: (person, records) => storedPackages(env.BOX_STATE, person, records),
    placedDogs: async (person) => new Set(Object.keys((await personalBox(env.BOX, person).placements()).dogs)),
    remove: async (person, id) => {
      const result = await computer(id).remove();
      const listed = await registry(person).remove(id);
      return result.ok || (result.refusal.status === 404 && listed);
    },
    now: () => Date.now(),
  };
}

export async function runRetireDaily(env: Env & { RETIRE_DAILY?: string; RETIRE_DAILY_MAX?: string; RETIRE_KEEP_DOGS?: string }): Promise<void> {
  const settings = retireSettings(env);
  if (settings.mode === "off") return;
  try {
    for (const outcome of await retireDaily(retireDeps(env), settings)) {
      console.log(`laterdog computers: [retire-daily] ${outcome.person} (${settings.mode}): retired ${outcome.retired.length} [${outcome.retired.join(", ")}], due ${outcome.due.length}, held ${outcome.held.length}`);
      for (const held of outcome.held) console.log(`laterdog computers: [retire-daily] held ${held.computer}: ${held.why}`);
    }
  } catch (error) {
    console.error(`laterdog computers: [retire-daily] stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
}
