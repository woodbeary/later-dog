import { isSuggestedSkillCard } from "./skill-request.ts";
import type { OptionCardData } from "./wire.ts";

export type LiveCardKind = "approval" | "review" | "question";

export function liveCardKind(card: OptionCardData | undefined): LiveCardKind | null {
  if (!card?.requestId || card.answered || card.dismissed || card.expired || isSuggestedSkillCard(card)) return null;
  if (card.skillRequest || card.routineRequest || card.profileRequest || card.modelRequest) {
    return "review";
  }
  return card.tool ? "approval" : "question";
}

export function liveDecisionRefusal(card: OptionCardData | undefined): string | null {
  if (!card) return null;
  const kind = liveCardKind(card);
  if (kind === "review") return "This request is reviewed on screen.";
  return kind ? null : "The request is no longer open.";
}

const TOOL_PHRASES: Record<string, string> = {
  Bash: "run a command",
  Read: "read a file",
  Write: "write a file",
  Edit: "edit a file",
  WebFetch: "fetch a web page",
  WebSearch: "search the web",
  schedule_routine: "schedule a routine",
  manage_routine: "change a routine",
  stage_skill: "enable a learned skill",
  update_skill: "update a learned skill",
  update_profile: "update its profile",
  shell: "run a command",
  edit: "edit a file",
  read: "read a file",
  fetch: "fetch a web page",
  delete: "delete a file",
  think: "think",
  other: "take an action",
  tool: "use a tool",
  mac_list_files: "look in a folder on your Mac",
  mac_read_file: "open a file on your Mac",
  mac_write_file: "save a file on your Mac",
  mac_delete_file: "delete a file on your Mac",
  mac_run_command: "run a command on your Mac",
  mac_computer_call: "use apps on your Mac",
};

export function toolPhrase(tool?: string): string {
  if (!tool) return "take an action";
  return TOOL_PHRASES[tool] ?? tool.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ");
}

const DETAIL_LIMIT = 400;

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export function liveStepLabel(tool: { name: string; spoken?: string }): string {
  if (tool.spoken?.trim()) return brief(tool.spoken, 80);
  const parts = tool.name.split("__");
  if (parts[0] === "mcp" && parts.length >= 3) {
    const server = parts[1].replace(/[-_]+/g, " ").trim();
    const action = parts.slice(2).join(" ").replace(/_+/g, " ").trim();
    return brief(`${server}: ${action}`, 80);
  }
  return toolPhrase(tool.name);
}

function brief(text: string, limit = DETAIL_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  return flat.length <= limit ? flat : `${flat.slice(0, limit).replace(/\s+\S*$/, "")}…`;
}


export function spokenApprovalPrompt(card: OptionCardData): string {
  const detail = brief(card.subtitle);
  return `I want to ${toolPhrase(card.tool)}.${detail ? ` ${detail}.` : ""} May I?`;
}

export function spokenReviewPrompt(card: OptionCardData): string {
  const title = brief(card.title || "a proposal", 200);
  return `Tell the person, in your own words, that you need their decision in the chat: ${title}. They review it on screen and choose there; it cannot be decided by voice.`;
}

export function spokenConnectorPrompt(label: string): string {
  return `Tell the person, in your own words, that you need them to connect ${brief(label || "an app", 80)} in the chat before you can go on. It cannot be done by voice.`;
}

export function spokenSecretPrompt(label: string): string {
  return `Tell the person, in your own words, that you need ${brief(label || "a credential", 80)} entered in the chat on screen before you can go on. Never ask them to say it aloud.`;
}

export function spokenQuestionPrompt(card: OptionCardData): string {
  const detail = brief(card.subtitle || card.title);
  const choices = card.options.length ? ` The options are ${card.options.join(", ")}.` : "";
  return `Ask the person, in your own words: ${detail}?${choices} Then delegate their answer.`;
}

export const LIVE_COPY = {
  notHeard: "The request was not heard clearly. Ask the person to say it again.",
  notClear: "That was not a clear yes or no. Ask the person again for a clear yes or no.",
  deniedMessage: "Declined on a live call.",
  answeredInChat: "The person answered that request in the chat. Do not ask about it again.",
  working: "You are working on the request now. Nothing is done until the result comes back; do not guess it.",
  answerPassed: "You are using the person's answer now. Wait for the result.",
  granted: "Thanks, I'll go ahead.",
  denied: "Okay, I won't do it.",
  saveFailed: (detail: string) => `The decision could not be saved${detail ? `: ${detail}` : "."} Ask the person to try again.`,
  noAnswer: "I'm done. The result, or what went wrong, is in the chat.",
  typedAnswerLead: (typed: string) => `About what you typed in the chat ("${brief(typed, 200)}"):`,
  progress: (spoken: string) => `Progress: ${brief(spoken, 200)}`,
  status: (workedMs: number, steps: number, lastStep: string | null, lastStepAgoMs: number) =>
    `Status note, do not announce it: you are still working on it (${duration(workedMs)} so far, ${steps} step${steps === 1 ? "" : "s"}${
      lastStep ? `; last step: ${lastStep}, ${duration(lastStepAgoMs)} ago` : ""}).`,
  signedOut: "The call has ended because the sign-in that started it has ended. Sign in again to start a new call.",
  unpaired: "The call has ended because the phone that started it was unpaired from this computer.",
  permissionRequest: (prompt: string) => `You need the person's permission. Say it in your own words: ${prompt} Ask for a clear yes or no, then delegate their answer.`,
};
