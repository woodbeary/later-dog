import { useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine, Loader2 } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { homeUpdate, type HomeUpdateState, type HomeUpdateStore } from "@/lib/home-update";
import { t } from "@/lib/i18n";

export function homeUpdateWarning(working: readonly string[]): string {
  if (working.length === 0) return t("homeUpdate.body.quiet");
  if (working.length === 1) return t("homeUpdate.body.one", { name: working[0]! });
  return t("homeUpdate.body.many", { count: working.length });
}

export interface AlongsideUpdate {
  title: string;
  line: string;
  warning: string | null;
  install(): void;
}

export function HomeUpdateCard({ state, pending, failed, alongside, onRestart, onClose }: { state: HomeUpdateState; pending: boolean; failed: boolean; alongside?: AlongsideUpdate; onRestart: () => void; onClose: () => void }) {
  const busy = pending || state.restarting;
  return (
    <>
      <div className="flex items-start gap-3.5 px-5 pt-5">
        <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-update text-white shadow-sm">
          <ArrowDownToLine size={24} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold leading-snug text-ink">{alongside?.title ?? t("homeUpdate.title")}</h2>
          <p data-home-update-body className="mt-1 text-[13px] leading-snug text-ink-secondary">{failed ? t("homeUpdate.failed") : homeUpdateWarning(state.working)}</p>
          {alongside && <p data-home-update-alongside className="mt-1 text-[13px] leading-snug text-ink-secondary">{alongside.line}</p>}
          {alongside?.warning && <p className="mt-1 text-[12px] leading-snug text-warning">{alongside.warning}</p>}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2 px-5 pb-5">
        {!busy && (
          <button type="button" onClick={onClose} className="rounded-full bg-control px-4 py-1.5 text-[13px] text-ink hover:bg-control-hover">
            {t("releaseCheck.later")}
          </button>
        )}
        <button type="button" data-home-update-confirm disabled={busy} onClick={onRestart}
          className="flex items-center gap-1.5 rounded-full bg-update px-4 py-1.5 text-[13px] font-medium text-white hover:bg-update-hover disabled:cursor-default disabled:opacity-70">
          {busy ? <><Loader2 size={13} className="animate-spin" /> {t("settings.updates.restartingShort")}</> : alongside ? t("update.confirm.update") : t("homeUpdate.restart")}
        </button>
      </div>
    </>
  );
}

function HomeUpdateDialog({ dialogRef, store, state, alongside, onClose }: { dialogRef: RefObject<HTMLDivElement | null>; store: HomeUpdateStore; state: HomeUpdateState; alongside?: AlongsideUpdate; onClose: () => void }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useModalDialog(dialogRef, onClose);
  const restart = () => {
    setPending(true);
    setFailed(false);
    void store.restart().then((asked) => {
      if (alongside) return alongside.install();
      setPending(false);
      setFailed(!asked);
    });
  };
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-6" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={alongside?.title ?? t("homeUpdate.title")} tabIndex={-1} data-home-update-dialog className="w-full max-w-sm animate-pop-in rounded-2xl border border-hairline/50 bg-panel text-ink shadow-xl focus:outline-none">
        <HomeUpdateCard state={state} pending={pending} failed={failed} alongside={alongside} onRestart={restart} onClose={onClose} />
      </div>
    </div>,
    document.body,
  );
}

export function HomeUpdatePill({ compact = false, store = homeUpdate, alongside }: { compact?: boolean; store?: HomeUpdateStore; alongside?: AlongsideUpdate }) {
  const state = useSyncExternalStore(store.subscribe, store.state, store.state);
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  if (!state.waiting) return null;
  const label = state.restarting ? t("settings.updates.restartingShort") : t("homeUpdate.pill");
  return (
    <>
      <button
        type="button"
        data-home-update-pill={state.restarting ? "restarting" : "waiting"}
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
        className={cn(
          "animate-pop-in relative flex shrink-0 items-center overflow-hidden rounded-full bg-update text-[12.5px] font-medium text-white transition-colors hover:bg-update-hover",
          compact ? "size-8 justify-center" : "h-8 w-full justify-center gap-1.5 px-3.5",
        )}
      >
        {state.restarting ? <Loader2 size={14} className="animate-spin" /> : <ArrowDownToLine size={14} />}
        {!compact && <span className="truncate">{label}</span>}
      </button>
      {open && <HomeUpdateDialog dialogRef={dialogRef} store={store} state={state} alongside={alongside} onClose={() => setOpen(false)} />}
    </>
  );
}
