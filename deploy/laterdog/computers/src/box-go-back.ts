import { NOISE_DIRS, dailyKey, dailyPrefix, type RestKept, type Rested } from "./box-keeping";
import { BOX_PROFILES } from "./box-machine";
import { changesBeside, changesUnder, copyHome, homeFacts, type ChangesCopy } from "./box-changes";

export const KEEP_BEFORE = 3;
export const SETTLE_MS = 1_100;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA256 = /^[0-9a-f]{64}$/;

export type CopyKind = "day" | "before";
export interface CopyRef { kind: CopyKind; name: string }
export interface SavedCopy extends CopyRef { savedAt: string; bytes: number }
export interface CopyFacts { savedAt: string; bytes: number; sound: boolean }
export type BroughtBack = "present" | "restored" | "none" | "refused";

export function beforePrefix(person: string, dog: string): string {
  return `box/${person}/profiles-before/${dog}/`;
}

export function beforeKey(person: string, dog: string, moment: string): string {
  return `${beforePrefix(person, dog)}${moment}.tgz`;
}

export function copyRef(value: unknown): CopyRef | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { kind, name } = value as { kind?: unknown; name?: unknown };
  if (typeof name !== "string") return undefined;
  if (kind === "day" && DAY.test(name)) return { kind, name };
  if (kind === "before" && MOMENT.test(name)) return { kind, name };
  return undefined;
}

export function copyKey(person: string, dog: string, copy: CopyRef): string {
  return copy.kind === "day" ? dailyKey(person, dog, copy.name) : beforeKey(person, dog, copy.name);
}

export function leaveScript(dog: string, uid: number, savedAt: number, stop: boolean): string {
  if (!DOG_ID.test(dog) || !Number.isSafeInteger(uid) || uid <= 0 || !(savedAt > 0)) return "echo 'kept unknown'";
  const home = `${BOX_PROFILES}/${dog}`;
  const away = `${BOX_PROFILES}/.leaving-${dog}`;
  const prune = NOISE_DIRS.map((name) => `-name '${name}'`).join(" -o ");
  const running = `pgrep -U ${uid} >/dev/null 2>&1`;
  return [
    "set -u",
    `[ -d '${home}' ] || { echo 'kept missing'; exit 0; }`,
    ...(stop ? [] : [`if ${running}; then echo 'kept working'; exit 0; fi`]),
    `if [ -n "$(find '${home}' -xdev \\( ${prune} \\) -prune -o -newermt @${Math.floor(savedAt / 1000)} -print -quit 2>/dev/null)" ]; then echo 'kept changed'; exit 0; fi`,
    ...(stop ? [`pkill -KILL -U ${uid}`, `for attempt in $(seq 1 50); do ${running} || break; sleep 0.1; done`, `if ${running}; then echo 'kept working'; exit 0; fi`] : []),
    `kb=$(du -sk '${home}' 2>/dev/null | cut -f1)`,
    `rm -rf '${away}' && mv '${home}' '${away}' && rm -rf '${away}' && echo "gone \${kb:-0}"`,
  ].join("\n");
}

export function workingScript(uid: number): string {
  return Number.isSafeInteger(uid) && uid > 0 ? `if pgrep -U ${uid} >/dev/null 2>&1; then echo working; else echo idle; fi` : "echo working";
}

export function stopProgramsScript(uid: number): string {
  if (!Number.isSafeInteger(uid) || uid <= 0) return "echo refused";
  return `pkill -KILL -U ${uid}\nfor attempt in $(seq 1 50); do pgrep -U ${uid} >/dev/null 2>&1 || break; sleep 0.1; done`;
}

export interface GoBackPorts {
  facts(key: string): Promise<CopyFacts | undefined>;
  copy(from: string, to: string, savedAt?: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
  remove(key: string): Promise<void>;
  onBox(dog: string): Promise<boolean | undefined>;
  working(dog: string): Promise<boolean>;
  quiet(dog: string): Promise<void>;
  letGo(dog: string): Promise<void>;
  saveNow(dog: string, keep: string): Promise<number | undefined>;
  takeOff(dog: string, savedAt: number, stop: boolean): Promise<Rested>;
  bringBack(dog: string): Promise<BroughtBack>;
  moment(): string;
}

export type NotBack =
  | "no such copy"
  | "copy not sound"
  | "box not answering"
  | "could not save"
  | "could not keep the current state"
  | "could not set the copy"
  | "could not bring the copy back"
  | "moved"
  | RestKept;

export interface WentTo { copy: CopyRef; savedAt: string; before?: string }

export type WentBack =
  | ({ went: true } & WentTo)
  | ({ went: "at next use" } & WentTo)
  | { went: false; why: NotBack; stopped?: true };

export interface GoBackAsk { person: string; dog: string; latest: string; copy: CopyRef; stop: boolean }

export interface Going extends GoBackAsk {
  from: string;
  facts?: CopyFacts;
  onBox?: boolean;
  held?: boolean;
  savedAt?: number;
  before?: string;
  off?: boolean;
  done?: WentBack;
}

export type GoBackStep = (going: Going, ports: GoBackPorts) => Promise<WentBack | undefined>;

const not = (why: NotBack, going?: Going): WentBack => ({ went: false, why, ...(going?.off && going.stop ? { stopped: true as const } : {}) });

const wentTo = (going: Going): WentTo => ({ copy: going.copy, savedAt: going.facts?.savedAt ?? "", ...(going.before ? { before: going.before } : {}) });

export const findCopy: GoBackStep = async (going, ports) => {
  const facts = await ports.facts(going.from);
  if (!facts) return not("no such copy");
  if (!facts.sound) return not("copy not sound");
  going.facts = facts;
  return undefined;
};

export const findHome: GoBackStep = async (going, ports) => {
  const onBox = await ports.onBox(going.dog);
  if (onBox === undefined) return not("box not answering");
  going.onBox = onBox;
  return undefined;
};

export const refuseWorking: GoBackStep = async (going, ports) => {
  if (going.onBox && !going.stop && (await ports.working(going.dog))) return not("working");
  return undefined;
};

export const quietDog: GoBackStep = async (going, ports) => {
  if (!going.onBox || !going.stop) return undefined;
  going.held = true;
  await ports.quiet(going.dog);
  return undefined;
};

export const saveCurrent: GoBackStep = async (going, ports) => {
  if (!going.onBox) return undefined;
  const savedAt = await ports.saveNow(going.dog, going.from);
  if (savedAt === undefined) return not("could not save");
  going.savedAt = savedAt;
  return undefined;
};

export const keepBefore: GoBackStep = async (going, ports) => {
  const moment = ports.moment();
  try {
    if (!(await ports.facts(going.latest))) return undefined;
    await ports.copy(going.latest, beforeKey(going.person, going.dog, moment));
  } catch {
    return not("could not keep the current state");
  }
  going.before = moment;
  return undefined;
};

export const takeHomeOff: GoBackStep = async (going, ports) => {
  if (!going.onBox) return undefined;
  const rested = await ports.takeOff(going.dog, going.savedAt ?? 0, going.stop);
  if ("kept" in rested && rested.kept !== "missing") return not(rested.kept);
  going.off = true;
  return undefined;
};

export const pointLatestAtCopy: GoBackStep = async (going, ports) => {
  try {
    await ports.copy(going.from, going.latest, ports.moment());
  } catch {
    if (going.off) await ports.bringBack(going.dog).catch(() => undefined);
    return not("could not set the copy", going);
  }
  return undefined;
};

export const bringHomeBack: GoBackStep = async (going, ports) => {
  const brought = await ports.bringBack(going.dog).catch((): BroughtBack => "refused");
  if (brought === "restored") {
    going.done = { went: true, ...wentTo(going) };
    return undefined;
  }
  if (!going.before) return { went: "at next use", ...wentTo(going) };
  try {
    await ports.copy(beforeKey(going.person, going.dog, going.before), going.latest);
  } catch {
    return { went: "at next use", ...wentTo(going) };
  }
  if (brought === "present") return not("in use", going);
  if (going.off) await ports.bringBack(going.dog).catch(() => undefined);
  return not("could not bring the copy back", going);
};

export const tidyBefore: GoBackStep = async (going, ports) => {
  const kept = (await ports.keys(beforePrefix(going.person, going.dog)).catch((): string[] => [])).sort().reverse();
  for (const stale of kept.slice(KEEP_BEFORE)) await ports.remove(stale).catch(() => undefined);
  return undefined;
};

export const GO_BACK_STEPS: readonly GoBackStep[] = [findCopy, findHome, refuseWorking, quietDog, saveCurrent, keepBefore, takeHomeOff, pointLatestAtCopy, bringHomeBack, tidyBefore];

export function goBackBy(steps: readonly GoBackStep[]): (ports: GoBackPorts, ask: GoBackAsk) => Promise<WentBack> {
  return async (ports, ask) => {
    const going: Going = { ...ask, from: copyKey(ask.person, ask.dog, ask.copy) };
    const walk = async (): Promise<WentBack> => {
      for (const step of steps) {
        const stopped = await step(going, ports);
        if (stopped) return stopped;
      }
      return going.done ?? not("unknown", going);
    };
    try {
      const went = await walk();
      if (went.went === false && going.before) await ports.remove(beforeKey(going.person, going.dog, going.before)).catch(() => undefined);
      return went;
    } finally {
      if (going.held && !going.off) await ports.letGo(going.dog).catch(() => undefined);
    }
  };
}

export const goBack = goBackBy(GO_BACK_STEPS);

export async function copyFacts(bucket: R2Bucket, key: string): Promise<CopyFacts | undefined> {
  const facts = await homeFacts(bucket, key);
  return facts ? { savedAt: facts.savedAt, bytes: facts.bytes, sound: facts.sound } : undefined;
}

export function copyObject(bucket: R2Bucket, from: string, to: string, savedAt?: string): Promise<void> {
  return copyHome(bucket, from, to, savedAt);
}

export async function savedCopies(bucket: R2Bucket, person: string, dog: string): Promise<SavedCopy[]> {
  const kinds: Array<[CopyKind, string]> = [["day", dailyPrefix(person, dog)], ["before", beforePrefix(person, dog)]];
  const copies: SavedCopy[] = [];
  for (const [kind, prefix] of kinds) {
    const listed = await bucket.list({ prefix, include: ["customMetadata"] });
    const changes = await changesUnder(bucket, prefix).catch(() => new Map<string, ChangesCopy>());
    for (const object of listed.objects) {
      const copy = copyRef({ kind, name: object.key.slice(prefix.length).replace(/\.tgz$/, "") });
      const whole = object.customMetadata?.sha256 ?? "";
      const more = SHA256.test(whole) ? changes.get(changesBeside(object.key, whole)) : undefined;
      if (copy) copies.push({ ...copy, savedAt: more?.savedAt ?? object.customMetadata?.savedAt ?? object.uploaded.toISOString(), bytes: object.size + (more?.bytes ?? 0) });
    }
  }
  return copies.sort((a, b) => (a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0));
}

export function wentBackLine(dog: string, went: WentBack): string {
  if (went.went === false) return `laterdog computers: [box] ${dog} did not go back to a saved copy: ${went.why}; its home is as it was${went.stopped ? " and its programs were stopped" : ""}`;
  const kept = went.before ? `; its state just before is kept as the copy of ${went.before}` : "";
  const when = went.went === true ? "went back" : "goes back at its next use";
  return `laterdog computers: [box] ${dog} ${when} to the ${went.copy.kind === "day" ? "daily" : "kept"} copy ${went.copy.name} (saved ${went.savedAt})${kept}`;
}
