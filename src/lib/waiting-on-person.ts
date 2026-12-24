import { visibleMessages, type Bot } from "@/state/store";
import { isSuggestedSkillCard } from "../../shared/skill-request";

export function waitingOnPerson(bot: Pick<Bot, "messages" | "activeLeafId"> | undefined): boolean {
  if (!bot) return false;
  return visibleMessages(bot).some((message) => message.kind === "options" && Boolean(message.card?.requestId)
    && !message.card?.answered && !message.card?.dismissed && !message.card?.expired && !isSuggestedSkillCard(message.card));
}
