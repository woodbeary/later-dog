import { readFileSync } from "node:fs";

import { writeFileAtomic } from "../atomic.ts";

function saved(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[approval] Could not read which chats a webhook started.");
    return [];
  }
}

export class UnattendedMarks {
  private readonly file: string;
  private readonly threads: Set<string>;

  constructor(file: string) {
    this.file = file;
    this.threads = new Set(saved(file));
  }

  mark(threadId: string): void {
    if (this.threads.has(threadId)) return;
    this.threads.add(threadId);
    this.save();
  }

  clear(threadId: string): void {
    if (this.threads.delete(threadId)) this.save();
  }

  has(threadId: string): boolean {
    return this.threads.has(threadId);
  }

  private save(): void {
    try {
      writeFileAtomic(this.file, JSON.stringify([...this.threads]));
    } catch {
      console.warn("[approval] Could not save which chats a webhook started.");
    }
  }
}
