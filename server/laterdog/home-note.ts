import type { WentBack } from "./box-copies.ts";

export const HOME_NOTE_PREAMBLE = "[From later.dog, about your own workspace since your last turn. These are facts, not requests; tell the person only what bears on what they ask:]";

export interface HomeNote { title: string; text: string }

export function heldHomeNote(note: HomeNote) {
  return {
    role: "bot" as const, kind: "activity" as const,
    fyi: { text: note.text, home: true as const },
    tool: { name: note.title, ok: true as const },
  };
}

const minute = (moment: string): string => `${moment.slice(0, 10)} ${moment.slice(11, 16)} UTC`;

export function wentBackNote(went: WentBack): HomeNote | null {
  if (went.went === false) return null;
  const saved = minute(went.savedAt);
  const when = went.went === true ? "has gone back" : "goes back, the next time it opens,";
  const kept = went.before
    ? ` What was on it just before is kept as the saved copy named ${went.before}; the person can return to it from this dog's settings.`
    : "";
  return {
    title: went.went === true ? `This dog's cloud computer went back to its copy saved ${saved}` : `This dog's cloud computer goes back to its copy saved ${saved} when it next opens`,
    text: `The person chose to take your cloud computer back to a saved copy. Its home folder ${when} to the copy saved ${saved}: files, installs and running programs from after that moment are not on it.${kept} This conversation still describes the later work, so check what is on the computer before you build on it.`,
  };
}
