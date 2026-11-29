export const SETTING_UP_MS = 30 * 60_000;

export interface QuestionAsker {
  createdAt: number;
  threadId: string;
}

export interface QuestionWaitInput {
  fullAccess: boolean;
  asker: QuestionAsker;
  threadId: string;
  personStarted: boolean;
  now: number;
  waitMs: number;
}

export function settingUpWithPerson(input: Pick<QuestionWaitInput, "asker" | "threadId" | "personStarted" | "now">): boolean {
  return input.personStarted && input.threadId === input.asker.threadId && input.now - input.asker.createdAt < SETTING_UP_MS;
}

export function questionWaitMs(input: QuestionWaitInput): number {
  return input.fullAccess && !settingUpWithPerson(input) ? 0 : input.waitMs;
}

export function decidesAtOnce(waitMs: number): boolean {
  return waitMs === 0;
}
