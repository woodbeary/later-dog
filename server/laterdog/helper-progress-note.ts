import type { NativeActivity, NativeHelperNote, NativeRun } from "../../shared/native-runs.ts";

export const HELPER_NOTE_LIMIT = 140;

const PROMPT_LABEL = "Subagent instructions";

export function helperNoteText(raw: string | undefined): string | undefined {
  if (!raw) return;
  const line = raw
    .split(/\n+/)
    .map(part => part.replace(/[*_`#>]+/g, "").replace(/^\s*[-•]\s+/, "").replace(/\s+/g, " ").trim())
    .find(part => part.length > 0 && !/^-{3,}$/.test(part));
  if (!line) return;
  if (line.length <= HELPER_NOTE_LIMIT) return line;
  const cut = line.slice(0, HELPER_NOTE_LIMIT - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > HELPER_NOTE_LIMIT / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

export function helperNoteOf(activity: Pick<NativeActivity, "actorId" | "kind" | "label" | "state" | "text">, at: number): NativeHelperNote | undefined {
  if (activity.actorId === "parent" || activity.kind !== "message" || activity.label === PROMPT_LABEL || activity.state !== "done") return;
  const text = helperNoteText(activity.text);
  return text ? { text, at } : undefined;
}

export function noteHelperProgress(run: NativeRun, activity: NativeActivity | undefined, at: number): void {
  if (!activity) return;
  const note = helperNoteOf(activity, at);
  if (!note) return;
  const actor = run.actors.find(candidate => candidate.id === activity.actorId);
  if (!actor || actor.kind === "parent") return;
  if (actor.note && actor.note.at > at) return;
  actor.note = note;
}
