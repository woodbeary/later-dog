import { join } from "node:path";
import type { ZodError } from "zod";
import type { TaskOpenedBy } from "../../shared/wire.ts";
import { canReachPeer, PEER_ACCESS_HELP, resolveTeammate, type RosterMember } from "../peer-roster.ts";
import type { InternalRouteHandler } from "../routes/internal.ts";
import { PASS } from "../routes/table.ts";
import {
  mayUseTable, PackTableBook, progressLine, tableClaimInput, tableCreateInput, tableFinishInput, tableShowInput,
  type Claimant, type PackTable, type TableAnswer,
} from "./pack-table.ts";

export const PACK_TABLE_PATH = "/api/internal/pack-table";
export const PACK_TABLE_FILE = "pack-tables.json";
export const PACK_TABLE_SWEEP_MS = 30_000;
export const PACK_TABLE_OFF = "The task table is turned off in this workspace.";

export interface PackTableStore {
  readonly bots: readonly RosterMember[];
  bot(botId: string): { name: string; color: string } | null | undefined;
  botByThread(threadId: string): unknown;
  groupByThread(threadId: string): unknown;
  taskByThread(botId: string, threadId: string): { openedBy?: TaskOpenedBy } | undefined;
  appendMessage(threadId: string, message: { role: "bot"; kind: "activity"; tool: { name: string; ok: boolean }; from?: { botId: string; name: string; color: string } }): { id: string };
  patchMessage(threadId: string, messageId: string, patch: { tool: { name: string; ok: boolean } }): unknown;
  activePath(threadId: string): readonly { id: string }[];
  onChange(listener: (change: { type: string; threadId?: string; botId?: string }) => void): () => void;
}

export interface PackTableDeps {
  dataDir: string;
  store: PackTableStore;
  enabled(): boolean;
  active(capability: unknown): boolean;
  guestDriven(threadId: string): boolean;
  now?: () => number;
  sweepMs?: number;
}

function problems(error: ZodError): string {
  return `Check the request: ${error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`;
}

export function installPackTable(deps: PackTableDeps) {
  const book = new PackTableBook(join(deps.dataDir, PACK_TABLE_FILE), deps.now);

  const unsubscribe = deps.store.onChange((change) => {
    if (change.type === "thread.deleted") book.drop((table) => table.threadId === change.threadId);
    if (change.type === "bot.deleted") book.drop((table) => table.botId === change.botId);
  });

  const showRow = (table: PackTable) => {
    const line = progressLine(table);
    if (table.outcome && table.row?.line === line) return;
    if (!deps.store.botByThread(table.threadId) && !deps.store.groupByThread(table.threadId)) return;
    const shown = deps.store.activePath(table.threadId).some((message) => message.id === table.row?.messageId);
    if (shown && table.row?.line === line) return;
    const tool = { name: `notice: ${line}`, ok: true };
    if (shown && table.row && deps.store.patchMessage(table.threadId, table.row.messageId, { tool })) {
      book.posted(table.id, { messageId: table.row.messageId, line });
      return;
    }
    const lead = deps.store.groupByThread(table.threadId) ? deps.store.bot(table.botId) : undefined;
    const row = deps.store.appendMessage(table.threadId, {
      role: "bot", kind: "activity", tool, ...(lead ? { from: { botId: table.botId, name: lead.name, color: lead.color } } : {}),
    });
    book.posted(table.id, { messageId: row.id, line });
  };

  const showRows = () => {
    for (const table of book.list()) {
      try { showRow(table); }
      catch (error) { console.error(`[task-table] the progress row for ${table.id} could not be shown`, error); }
    }
  };

  const sweep = () => {
    if (!deps.enabled()) return;
    try {
      book.lapse();
      showRows();
    } catch (error) {
      console.error("[task-table] sweep failed", error);
    }
  };
  const timer = setInterval(sweep, deps.sweepMs ?? PACK_TABLE_SWEEP_MS);
  timer.unref?.();

  const act = (action: unknown, input: unknown, sender: RosterMember & { name: string }, threadId: string): TableAnswer => {
    const caller: Claimant = { botId: sender.id, threadId, name: sender.name };
    const openedBy = deps.store.taskByThread(sender.id, threadId)?.openedBy;
    const openedFrom = openedBy?.kind === "work" && openedBy.botId === sender.id ? openedBy.threadId : undefined;
    const guest = deps.guestDriven(threadId);
    const usable = (table: PackTable) => mayUseTable(table, caller, { openedFrom, guest, tableGuest: deps.guestDriven(table.threadId) });
    const bad = (error: string, status = 400): TableAnswer => ({ ok: false, status, error });
    switch (action) {
      case "table_create": {
        const parsed = tableCreateInput.safeParse(input);
        if (!parsed.success) return bad(problems(parsed.error));
        const helpers: string[] = [];
        for (const raw of parsed.data.helpers ?? []) {
          const resolved = resolveTeammate(deps.store.bots, sender, raw);
          if ("error" in resolved) return bad(resolved.error, 403);
          const helper = deps.store.bots.find((dog) => dog.id === resolved.id);
          if (resolved.id !== sender.id && !(helper && canReachPeer(sender, helper))) return bad(`You cannot work with that dog, so it cannot be a helper. ${PEER_ACCESS_HELP}`, 403);
          helpers.push(resolved.id);
        }
        return book.create(caller, parsed.data, helpers, guest);
      }
      case "table_claim": {
        const parsed = tableClaimInput.safeParse(input);
        return parsed.success ? book.claim(caller, usable, parsed.data) : bad(problems(parsed.error));
      }
      case "table_finish": {
        const parsed = tableFinishInput.safeParse(input);
        return parsed.success ? book.finish(caller, usable, parsed.data) : bad(problems(parsed.error));
      }
      case "table_show": {
        const parsed = tableShowInput.safeParse(input);
        return parsed.success ? book.show(usable, parsed.data.table_id) : bad(problems(parsed.error));
      }
      default:
        return bad("Unknown table action.");
    }
  };

  const route: InternalRouteHandler = async ({ res, path, method, json, sender, threadId, capability, readBody }) => {
    if (method !== "POST" || path !== PACK_TABLE_PATH) return PASS;
    if (!deps.enabled()) return json(res, 403, { error: PACK_TABLE_OFF });
    const body = await readBody();
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const answer = act(body?.action, body?.input ?? {}, sender, threadId);
    showRows();
    return answer.ok ? json(res, 200, { text: answer.text }) : json(res, answer.status, { error: answer.error });
  };

  return { route, book, sweep, stop: () => { clearInterval(timer); unsubscribe(); } };
}
