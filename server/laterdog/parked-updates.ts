export type ParkedUpdate = { botId: string; threadId: string; prompt: string };

export type ChatUpdates<Entry extends ParkedUpdate> = { keys: string[]; entry: Entry };

export function updatesByChat<Entry extends ParkedUpdate>(parked: ReadonlyMap<string, Entry>): ChatUpdates<Entry>[] {
  const chats = new Map<string, { keys: string[]; entries: Entry[] }>();
  for (const [key, entry] of parked) {
    const chat = JSON.stringify([entry.botId, entry.threadId]);
    const updates = chats.get(chat) ?? { keys: [], entries: [] };
    updates.keys.push(key);
    updates.entries.push(entry);
    chats.set(chat, updates);
  }
  return [...chats.values()].map(({ keys, entries }) => ({
    keys,
    entry: entries.length === 1 ? entries[0]! : { ...entries[0]!, prompt: entries.map((entry) => entry.prompt).join("\n\n") },
  }));
}
