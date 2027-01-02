import { BUSY_PREFIX, FOLDER_TIMEOUT_PREFIX } from "./folder-lock-holder.ts";

const STILL_CHANGING =
  /\b(?:Working|Shared) [\w ]*?(?:changed (?:while|during|before|concurrently)|shortened while)\b|\bThe durable working folder changed concurrently\b|\b(?:ENOENT:\s+no such file or directory|ENOTDIR:\s+not a directory|EBUSY:\s+resource busy or locked|ETXTBSY:\s+text file is busy),\s+(?:lstat|stat|open|readlink|scandir|readdir)\b/i;

export const SAVE_LEFT = "engine relay: the working folder is still changing, so its save waits for the next reply: ";
export const MID_TURN_SAVE_LEFT = "engine relay: mid-turn working folder checkpoint skipped, waiting for the turn to finish: ";
export const REFRESH_LEFT = "engine relay: the working folder is still changing, so this turn starts on what is there: ";

export function folderStillChanging(error: unknown): boolean {
  return error instanceof Error && STILL_CHANGING.test(error.message);
}

export function folderBusyOrTimedOut(error: unknown): boolean {
  return error instanceof Error && (error.message.includes(BUSY_PREFIX) || error.message.includes(FOLDER_TIMEOUT_PREFIX));
}

export function folderSyncTransient(error: unknown): boolean {
  return folderStillChanging(error) || folderBusyOrTimedOut(error);
}
