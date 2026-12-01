import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { planBoardRows, type PlanBoardDog, type PlanBoardRow } from "@/lib/plan-board";
import { useStoreDispatch } from "@/state/store-selectors";

const BOARD_TICK_MS = 60_000;

function useMinuteClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), BOARD_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function PlanBoardItem({ row, onOpen }: { row: PlanBoardRow; onOpen: (botId: string) => void }) {
  const progress = t("chat.plan.progress", { done: row.done, total: row.total });
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(row.botId)}
        aria-label={t("planBoard.open", { name: row.name, progress, percent: row.percent })}
        data-plan-board-row={row.botId}
        className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1 text-left hover:bg-raised/50 focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-[13px] font-medium text-ink">{row.name}</span>
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-ink-tertiary">{progress}</span>
          <span className="shrink-0 text-[11px] font-medium tabular-nums text-ink-secondary">{t("planBoard.percent", { percent: row.percent })}</span>
        </span>
        <span className="h-1 w-full overflow-hidden rounded-full bg-raised" aria-hidden="true">
          <span className="block h-full rounded-full bg-accent" style={{ width: `${row.percent}%` }} />
        </span>
        {row.finished ? (
          <span className="truncate text-[11px] text-ink-tertiary">{t("planBoard.finished")}</span>
        ) : (
          <>
            {row.running && <span className="truncate text-[11px] text-ink-secondary">{t("planBoard.now", { step: row.running })}</span>}
            {row.next && <span className="truncate text-[11px] text-ink-tertiary">{t("planBoard.next", { step: row.next })}</span>}
          </>
        )}
      </button>
    </li>
  );
}

export function PlanBoard({ dogs }: { dogs: readonly PlanBoardDog[] }) {
  const dispatch = useStoreDispatch();
  const now = useMinuteClock();
  const rows = planBoardRows(dogs, now);
  if (!rows.length) return null;
  return (
    <section data-plan-board="" aria-label={t("planBoard.title")} className="max-h-[min(30vh,240px)] shrink-0 overflow-y-auto border-b border-hairline/40 px-2 pb-2">
      <h2 className="px-2 pb-1 text-[12px] font-semibold text-ink-secondary">{t("planBoard.title")}</h2>
      <ul className="space-y-0.5">
        {rows.map((row) => <PlanBoardItem key={row.botId} row={row} onOpen={(botId) => dispatch({ type: "select", id: botId })} />)}
      </ul>
    </section>
  );
}
