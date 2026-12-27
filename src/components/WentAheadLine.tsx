import { ChevronRight, ShieldOff } from "lucide-react";
import { useState } from "react";
import { t } from "@/lib/i18n";
import { wentAheadRuns, type WentAheadView } from "../../shared/went-ahead";

export function WentAheadLine({ view }: { view: WentAheadView }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-went-ahead className="max-w-full text-[12px] text-ink-tertiary">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex max-w-full items-center gap-1.5 rounded-md py-0.5 hover:text-ink-secondary"
      >
        <ShieldOff size={12} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 truncate">{view.label}</span>
        <ChevronRight size={12} aria-hidden="true" className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <ul data-went-ahead-list className="mt-1 space-y-2 border-l border-hairline/60 pl-3">
          {wentAheadRuns(view.entries).map(({ entry, times }, index, runs) => (
            <li key={`${entry.at}-${index}`} className="min-w-0 break-words">
              <div className="text-ink-secondary">
                {entry.tool && <span className="font-medium">{entry.tool} · </span>}
                {entry.action}
                {times > 1 && <span className="ms-1.5 text-ink-tertiary tabular-nums">×{times}</span>}
              </div>
              {entry.reason && <div>{t("chat.wentAhead.why", { reason: entry.reason })}</div>}
              {entry.detail && (entry.action.startsWith("ran ") || !entry.tool
                ? <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{entry.detail}</pre>
                : <div className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words border-l-2 border-hairline/60 pl-2 text-ink-secondary">{entry.detail}</div>)}
              {entry.skipped && entry.skipped !== runs[index + 1]?.entry.skipped && <div className="italic">{t("chat.wentAhead.usually", { skipped: entry.skipped })}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
