import { teammateName } from "./owed-replies.ts";

export const UNANSWERED_TURN_FAILED = "No answer. The turn that read this request ended with a problem before answering it. Send it again if the answer is still needed.";

export function unansweredFailure(why?: string): string {
  const reason = why?.trim();
  return reason ? `No answer. The turn that read this request ended before answering it: ${reason}` : UNANSWERED_TURN_FAILED;
}

export function unansweredNote(from: string): string {
  const name = teammateName(from);
  return `[later.dog note, not typed by the person: ${name} asked this while you were busy with other work and has had no answer yet. Your final reply to this turn goes back to ${name}.]`;
}

export interface HeldRequest {
  id: string;
  botId: string;
  threadId: string;
  parentId?: string;
  groupId?: string;
  status: string;
  joined?: boolean;
  reply?: "none" | "result";
  createdAt: number;
  orderAt?: number;
}

function questionsFromTheSameDog<T extends HeldRequest>(request: T, nodes: Iterable<T>, asker: (node: T) => string): T[] {
  const from = teammateName(asker(request)).toLowerCase();
  return [...nodes].filter((other) => other.id !== request.id && other.parentId && !other.groupId && other.reply !== "none" &&
    other.botId === request.botId && other.threadId === request.threadId && teammateName(asker(other)).toLowerCase() === from);
}

export function turnStartedForAsker<T extends HeldRequest>(request: T, nodes: Iterable<T>, asker: (node: T) => string): boolean {
  return questionsFromTheSameDog(request, nodes, asker).some((question) => question.status === "running" && !question.joined);
}

export function turnHoldsQuestionFrom<T extends HeldRequest>(request: T, nodes: Iterable<T>, joining: (id: string) => boolean, asker: (node: T) => string): boolean {
  const questions = questionsFromTheSameDog(request, nodes, asker);
  if (!questions.some((question) => joining(question.id) || (question.status === "running" && question.joined))) return false;
  if (request.reply !== "none") return true;
  const order = (node: T) => node.orderAt ?? node.createdAt;
  return questions.some((question) => question.status === "queued" && !joining(question.id) && order(question) <= order(request));
}
