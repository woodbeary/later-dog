export const ANSWERED_WITHOUT = "notice: Answered without ";

export function isAnsweredWithout(message: { kind: string; tool?: { name?: string } }): boolean {
  return message.kind === "activity" && Boolean(message.tool?.name?.startsWith(ANSWERED_WITHOUT));
}
