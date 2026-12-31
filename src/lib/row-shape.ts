import type { Message, OptionCardData } from "@/state/store";
import { wentAheadView, type WentAheadView } from "../../shared/went-ahead";
import { statusActivity } from "./activity-runs";

export type OptionsRowShape = "takeover" | "device" | "question" | "approval" | "choice";

export function optionsRowShape(card: OptionCardData | undefined): OptionsRowShape {
  if (card?.takeoverRequest) return "takeover";
  if (card?.deviceApproval) return "device";
  if (card?.requestId && card.questionRequest) return "question";
  if (card?.requestId && card.tool) return "approval";
  return "choice";
}

export function settledToolAnswer(card: OptionCardData): "allow" | "deny" | undefined {
  if (!card.tool || card.expired === true || card.undone === true) return undefined;
  if (card.routineRequest || card.skillRequest || card.profileRequest || card.modelRequest || card.outboundRequest) return undefined;
  return card.answered === "allow" || card.answered === "deny" ? card.answered : undefined;
}

export type StatusRow =
  | { shape: "went-ahead"; view: WentAheadView }
  | { shape: "carried"; carry: { from: string; to: string }; text: string }
  | { shape: "continue"; handoffId: string; text: string }
  | { shape: "line"; kind: "recovery" | "notice" | "progress"; text: string };

export function statusRow(message: Message): StatusRow | null {
  const status = statusActivity(message);
  if (!status) return null;
  const view = wentAheadView(message.tool, message.at);
  if (view) return { shape: "went-ahead", view };
  if (message.tool?.carry) return { shape: "carried", carry: message.tool.carry, text: status.text };
  if (message.tool?.resume) return { shape: "continue", handoffId: message.tool.resume.handoffId, text: status.text };
  return { shape: "line", ...status };
}
