const STILL_CHANGING = /\b(?:Working|Shared) [\w ]*?changed (?:while|during)\b/;

export const SAVE_LEFT = "engine relay: the working folder is still changing, so its save waits for the next reply: ";
export const REFRESH_LEFT = "engine relay: the working folder is still changing, so this turn starts on what is there: ";

export function folderStillChanging(error: unknown): boolean {
  return error instanceof Error && STILL_CHANGING.test(error.message);
}
