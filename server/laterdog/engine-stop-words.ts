export const RELAY_STOPPED = "engine relay stopped: ";

export function stopCause(words: string): string | undefined {
  const lines = words.split("\n").map(line => line.trim()).filter(Boolean);
  return lines.findLast(line => line.startsWith(RELAY_STOPPED)) ?? lines.at(-1);
}
