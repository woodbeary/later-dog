import type { NativeActivity, NativeRun } from "../../shared/native-runs";
import { activityOutcome, outcomeKindOfTool, type ActivityKind, type LiveStep, type OutcomeKind } from "../../shared/step-words";

export type LineKind = ActivityKind | "chats" | "phone" | "dog" | "note" | "helping" | "planning" | "compacting";

export const LINE_WORDS: Readonly<Record<LineKind, string>> = {
  thinking: "Thinking",
  replying: "Typing",
  reading: "Reading files",
  writing: "Writing files",
  editing: "Editing files",
  running: "Running a command",
  searching: "Searching files",
  chats: "Looking through past chats",
  web: "Searching the web",
  page: "Reading a web page",
  screen: "Looking at the screen",
  computer: "Using its computer",
  team: "Talking with other dogs",
  phone: "Using your iPhone",
  dog: "Making a new dog",
  note: "Making a note",
  helping: "Starting a helper",
  planning: "Making a plan",
  compacting: "Catching up on the chat",
  working: "Working",
};

const TOOL_KINDS: Readonly<Record<OutcomeKind, LineKind>> = {
  edit: "editing", delete: "editing", wrote: "writing", command: "running", check: "running", cloud: "running",
  read: "reading", list: "searching", files: "reading", search: "searching", chats: "chats", web: "web", page: "page", open: "page",
  screen: "screen", computer: "computer", team: "team", phone: "phone", dog: "dog", note: "note",
  help: "helping", plan: "planning", quiet: "thinking", tool: "working",
};

export const BUSY_WORDS = {
  working: LINE_WORDS.working,
  helper: (note: string) => `Helper: ${note}`,
} as const;

export function toolLineKind(toolName: string): LineKind {
  return TOOL_KINDS[outcomeKindOfTool(toolName)];
}

export function activityLineKind(activity: Pick<NativeActivity, "kind" | "label" | "outcome">): LineKind {
  switch (activity.kind) {
    case "reasoning": return "thinking";
    case "message": return "replying";
    case "tool": return TOOL_KINDS[activityOutcome(activity)];
    case "search": return activityOutcome(activity) === "page" ? "page" : "web";
    case "plan": return "planning";
    case "compaction": return "compacting";
    default: return "working";
  }
}

export function stepLineKind(step: Pick<LiveStep, "id" | "kind">, run?: NativeRun | null): LineKind {
  const current = run?.currentActivity;
  return current && current.id === step.id ? activityLineKind(current) : step.kind;
}

export function linePhrase(kind: LineKind): string {
  return LINE_WORDS[kind] ?? LINE_WORDS.working;
}

export function stepLinePhrase(step: Pick<LiveStep, "id" | "kind">, run?: NativeRun | null): string {
  return linePhrase(stepLineKind(step, run));
}
