export function promptMemory(
  fresh: Promise<ReadonlyMap<string, string> | null>,
  last: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> | null {
  if (!last.size) return null;
  fresh.catch(() => null);
  return last;
}

export function knownMemory(
  cached: ReadonlyMap<string, { text: string }>,
  saved: () => ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  return cached.size ? new Map([...cached].map(([path, file]) => [path, file.text])) : saved();
}
