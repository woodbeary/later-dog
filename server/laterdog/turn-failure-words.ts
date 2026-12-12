const MARKER = /^error:\s*/i;

export const NO_REPLY = "The bot finished without a text reply";

export class TurnFailureWords {
  private readonly last = new Map<string, { turnId: string; words: string }>();

  note(threadId: string, turnId: string | undefined, failedRow: string): void {
    const words = failedRow.replace(MARKER, "").trim();
    if (turnId && words) this.last.set(threadId, { turnId, words });
  }

  take(threadId: string, turnId: string): string | undefined {
    const seen = this.last.get(threadId);
    if (!seen) return undefined;
    if (seen.turnId !== turnId) return undefined;
    this.last.delete(threadId);
    return seen.words;
  }
}

export function teammateOutcomeText(input: { reply?: string | null; ok: boolean; failure?: string; stopReason?: string | null }): string {
  return input.reply || (!input.ok && input.failure) || input.stopReason || NO_REPLY;
}
