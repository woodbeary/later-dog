import { PLAN_STATUSES, type PlanItem, type PlanStatus } from "../../shared/dog-plan.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { cutToFit } from "./dog-plan.ts";

const NOTE_ITEMS = 5;
const NOTE_ITEM_TEXT = 120;
const HEADINGS: Record<PlanStatus, string> = { done: "Done", in_progress: "Doing now", pending: "Not started" };

export function standingNote(items: readonly PlanItem[] | undefined): string {
  if (!items?.some((item) => item.status !== "done")) return "";
  const lines = [...PLAN_STATUSES].sort((a, b) => Object.keys(HEADINGS).indexOf(a) - Object.keys(HEADINGS).indexOf(b)).flatMap((status) => {
    const all = items.filter((item) => item.status === status);
    if (!all.length) return [];
    const kept = status === "done" ? all.slice(-NOTE_ITEMS) : all.slice(0, NOTE_ITEMS);
    const more = all.length - kept.length;
    return [`${HEADINGS[status]}: ${kept.map((item) => cutToFit(item.text, NOTE_ITEM_TEXT)).join("; ")}${more ? ` (and ${more} more)` : ""}`];
  });
  return `\n\nWhere your plan list stood when the account changed:\n${lines.join("\n")}`;
}

interface Cut {
  generation: string;
  from: string;
  request: string | undefined;
  taken: boolean;
}

export class BetweenSteps {
  private readonly open = new Map<string, Set<string>>();
  private readonly cuts = new Map<string, Cut>();
  private refreshedAt = Number.NEGATIVE_INFINITY;
  private refreshed: Promise<unknown> = Promise.resolve();

  readings(now: number, every: number, refresh: () => Promise<unknown>): Promise<unknown> {
    if (now - this.refreshedAt >= every) {
      this.refreshedAt = now;
      this.refreshed = refresh();
    }
    return this.refreshed;
  }

  quiet(threadId: string): boolean {
    return !this.open.has(threadId);
  }

  finished(event: RuntimeEvent): boolean {
    if (event.type === "turn.started" || event.type === "turn.completed") this.open.delete(event.threadId);
    if ((event.type !== "item.started" && event.type !== "item.completed") || event.itemType !== "tool" || !event.itemId) return false;
    const open = this.open.get(event.threadId) ?? new Set<string>();
    if (event.type === "item.started") {
      this.open.set(event.threadId, open.add(event.itemId));
      return false;
    }
    if (!open.delete(event.itemId) || open.size) return false;
    this.open.delete(event.threadId);
    return true;
  }

  cut(threadId: string, generation: string, from: string, request: string | undefined): boolean {
    const last = this.cuts.get(threadId);
    if (last && (last.generation === generation || (last.from === from && last.request === request))) return false;
    this.cuts.set(threadId, { generation, from, request, taken: false });
    return true;
  }

  isCut(threadId: string, generation: string | undefined): boolean {
    const cut = this.cuts.get(threadId);
    return cut !== undefined && cut.generation === generation && !cut.taken;
  }

  take(threadId: string, generation: string | undefined): boolean {
    if (!this.isCut(threadId, generation)) return false;
    this.cuts.get(threadId)!.taken = true;
    return true;
  }
}
