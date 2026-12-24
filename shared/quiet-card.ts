import { isSuggestedSkillCard } from "./skill-request.ts";

export const SPECIALIZE_CARD = "specialize-";

export const isSpecializeCard = (requestId: string | undefined): boolean => requestId?.startsWith(SPECIALIZE_CARD) === true;

export function isQuietCard(card: { requestId?: string; skillRequest?: unknown } | null | undefined): boolean {
  return isSuggestedSkillCard(card) || isSpecializeCard(card?.requestId);
}
