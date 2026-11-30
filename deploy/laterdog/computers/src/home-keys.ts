export const HOME_KEYS_KEPT = 64;

export function knownHomeKeys(kept = HOME_KEYS_KEPT): { known(keySha256: string): boolean; note(keySha256: string, home: boolean): void } {
  const keys = new Set<string>();
  return {
    known: (keySha256) => keys.has(keySha256),
    note(keySha256, home) {
      if (!home) { keys.delete(keySha256); return; }
      keys.delete(keySha256);
      keys.add(keySha256);
      while (keys.size > kept) keys.delete(keys.values().next().value as string);
    },
  };
}
