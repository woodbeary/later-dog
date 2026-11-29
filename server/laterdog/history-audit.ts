import { historyIdOk, jsonBytes, MAX_HISTORY_MESSAGE_BYTES } from "../../shared/history-object.ts";

export interface AuditRow {
  id: string;
  json: string;
}

export interface HistoryAuditOptions {
  chats(): string[];
  objectPage(threadId: string, after: number): Promise<{ rows: Array<AuditRow & { ord: number }>; more: boolean; leaf: string | null }>;
  localPage(threadId: string, after: number): Promise<Array<AuditRow & { rowid: number }>>;
  localLeaf(threadId: string): Promise<string | null>;
  pending(threadId: string): boolean;
  settle(threadId: string): Promise<void>;
  ready(): Promise<void>;
  sampleSize?: number;
  everyMs?: number;
  parallel?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface AuditPass {
  kind: "sample" | "full";
  started: number;
  finished: number | null;
  chats: number;
  checked: number;
  messages: number;
  same: number;
  differed: number;
  skipped: number;
  failures: number;
  differences: Array<{ threadId: string; detail: string }>;
}

export interface HistoryAuditState {
  running: boolean;
  passes: number;
  chatsChecked: number;
  messagesCompared: number;
  differed: number;
  last: AuditPass | null;
  lastFull: AuditPass | null;
  lastError: string | null;
}

const KEPT_DIFFERENCES = 20;

const sendable = (row: AuditRow) => historyIdOk(row.id) && jsonBytes(row.json) <= MAX_HISTORY_MESSAGE_BYTES;

export class HistoryAudit {
  private readonly options: HistoryAuditOptions;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cursor = 0;
  private running: Promise<AuditPass> | null = null;
  private readonly totals = { passes: 0, chatsChecked: 0, messagesCompared: 0, differed: 0 };
  private last: AuditPass | null = null;
  private lastFull: AuditPass | null = null;
  private lastError: string | null = null;

  constructor(options: HistoryAuditOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sample(); }, this.options.everyMs ?? 5 * 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  state(): HistoryAuditState {
    return { running: this.running !== null, ...this.totals, last: this.last, lastFull: this.lastFull, lastError: this.lastError };
  }

  sample(): Promise<AuditPass> {
    const chats = this.options.chats();
    const size = Math.min(this.options.sampleSize ?? 8, chats.length);
    const picked: string[] = [];
    for (let index = 0; index < size; index += 1) picked.push(chats[(this.cursor + index) % chats.length]!);
    this.cursor = chats.length ? (this.cursor + size) % chats.length : 0;
    return this.pass("sample", picked);
  }

  full(): Promise<AuditPass> {
    return this.pass("full", this.options.chats());
  }

  private pass(kind: AuditPass["kind"], chats: string[]): Promise<AuditPass> {
    if (this.running) return this.running;
    const pass: AuditPass = { kind, started: this.now(), finished: null, chats: chats.length, checked: 0, messages: 0, same: 0, differed: 0, skipped: 0, failures: 0, differences: [] };
    if (kind === "full") this.lastFull = pass;
    this.last = pass;
    this.running = this.run(pass, chats).finally(() => { this.running = null; });
    return this.running;
  }

  private async run(pass: AuditPass, chats: string[]): Promise<AuditPass> {
    await this.options.ready();
    let next = 0;
    const worker = async () => {
      while (next < chats.length) {
        const threadId = chats[next++]!;
        try {
          await this.check(threadId, pass);
        } catch (error) {
          pass.failures += 1;
          this.lastError = `${threadId}: ${(error as Error).message}`;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    await Promise.all(Array.from({ length: this.options.parallel ?? 2 }, worker));
    pass.finished = this.now();
    this.totals.passes += 1;
    if (pass.kind === "full" || pass.differed) this.options.log?.(`[history-audit] ${pass.kind} compare of ${pass.checked} chat(s), ${pass.messages} message(s): ${pass.same} the same, ${pass.differed} different, ${pass.skipped} busy, ${pass.failures} failed`);
    return pass;
  }

  private async check(threadId: string, pass: AuditPass): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      if (this.options.pending(threadId)) await this.options.settle(threadId).catch(() => {});
      if (this.options.pending(threadId)) continue;
      const compared = await this.compare(threadId);
      if (this.options.pending(threadId)) continue;
      if (compared.difference && round < 2) continue;
      pass.checked += 1;
      pass.messages += compared.messages;
      this.totals.chatsChecked += 1;
      this.totals.messagesCompared += compared.messages;
      if (!compared.difference) {
        pass.same += 1;
        return;
      }
      pass.differed += 1;
      this.totals.differed += 1;
      if (pass.differences.length < KEPT_DIFFERENCES) pass.differences.push({ threadId, detail: compared.difference });
      return;
    }
    pass.skipped += 1;
  }

  private async compare(threadId: string): Promise<{ messages: number; difference: string | null }> {
    let local: AuditRow[] = [];
    let remote: AuditRow[] = [];
    let localAfter = Number.MIN_SAFE_INTEGER;
    let remoteAfter = 0;
    let localDone = false;
    let remoteDone = false;
    let remoteLeaf: string | null = null;
    let lastLocal: string | null = null;
    let lastRemote: string | null = null;
    let messages = 0;
    for (;;) {
      if (!localDone && (local.length < 200 || remoteDone)) {
        const page = await this.options.localPage(threadId, localAfter);
        if (!page.length) localDone = true;
        else {
          localAfter = page.at(-1)!.rowid;
          local = local.concat(page.filter(sendable));
        }
      }
      if (!remoteDone && (remote.length < 200 || localDone)) {
        const page = await this.options.objectPage(threadId, remoteAfter);
        remoteLeaf = page.leaf;
        if (page.rows.length) {
          remoteAfter = page.rows.at(-1)!.ord;
          remote = remote.concat(page.rows);
        }
        if (!page.more || !page.rows.length) remoteDone = true;
      }
      const pairs = Math.min(local.length, remote.length);
      for (let index = 0; index < pairs; index += 1) {
        const mine = local[index]!;
        const theirs = remote[index]!;
        if (mine.id !== theirs.id) return { messages, difference: `message ${messages + 1} is ${mine.id} here and ${theirs.id} in the object` };
        if (mine.json !== theirs.json) return { messages, difference: `message ${mine.id} differs` };
        messages += 1;
        lastLocal = mine.id;
        lastRemote = theirs.id;
      }
      local = local.slice(pairs);
      remote = remote.slice(pairs);
      if (localDone && remoteDone) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (remote.length) return { messages, difference: `object has ${remote.length} more message(s) from ${remote[0]!.id}` };
    if (local.length) return { messages, difference: `object is missing ${local.length} message(s) from ${local[0]!.id}` };
    const localLeaf = (await this.options.localLeaf(threadId)) ?? lastLocal;
    const objectLeaf = remoteLeaf ?? lastRemote;
    return { messages, difference: localLeaf === objectLeaf ? null : `active branch ends at ${localLeaf} here and ${objectLeaf} in the object` };
  }
}
