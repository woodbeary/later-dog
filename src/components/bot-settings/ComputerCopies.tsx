import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";

import { activeLocale, t } from "@/lib/i18n";
import { api, ApiError, type Bot } from "@/state/store";

export const GOING_POLL_MS = 3000;

interface CopyName { kind: "day" | "before"; name: string }
interface Copy extends CopyName { savedAt: string }
type Went = { went: true | "at next use"; copy: CopyName } | { went: false; why: string; stopped?: true };
interface CopiesView {
  copies: Copy[];
  going: { copy: CopyName } | null;
  last: { copy: CopyName; went: Went } | null;
}

const keyOf = (copy: CopyName) => `${copy.kind}:${copy.name}`;
const strongPill = "inline-flex items-center gap-1.5 rounded-full bg-ink px-4 py-1.5 text-[13px] font-medium text-panel transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-45";
const pill = "rounded-full bg-control px-4 py-1.5 text-[13px] font-medium text-ink transition-colors hover:bg-control-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-45";

function viewIn(answer: unknown): CopiesView | null {
  const view = answer as Partial<CopiesView> | null;
  return view && Array.isArray(view.copies) ? { copies: view.copies, going: view.going ?? null, last: view.last ?? null } : null;
}

export function copyMoment(copy: CopyName, copies: readonly Copy[]): string {
  const savedAt = copies.find((one) => keyOf(one) === keyOf(copy))?.savedAt ?? (copy.kind === "day" ? `${copy.name}T12:00:00.000Z` : copy.name);
  return new Intl.DateTimeFormat(activeLocale(), { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(savedAt));
}

function refusal(why: string, name: string, stopped?: true): string {
  if (why === "unknown" || why === "outcome unknown") return t(stopped ? "botSettings.computer.copies.unsureStopped" : "botSettings.computer.copies.unsure", { name });
  if (why === "could not set the copy") return t(stopped ? "botSettings.computer.copies.checkFilesStopped" : "botSettings.computer.copies.checkFiles", { name });
  if (stopped) return t("botSettings.computer.copies.notStopped", { name });
  if (why === "working") return t("botSettings.computer.copies.notWorking", { name });
  if (why === "changed") return t("botSettings.computer.copies.notChanged", { name });
  if (why === "no such copy" || why === "copy not sound") return t("botSettings.computer.copies.notKept");
  return t("botSettings.computer.copies.notOther", { name });
}

export function ComputerCopies({ bot }: { bot: Pick<Bot, "id" | "name"> }) {
  const [view, setView] = useState<CopiesView | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const path = `/api/bots/${encodeURIComponent(bot.id)}/computer`;

  const load = useCallback(async (signal?: AbortSignal) => {
    const loaded = viewIn(await api<unknown>(`${path}/copies`, { signal }).catch(() => null));
    if (loaded && !signal?.aborted) setView(loaded);
    return loaded;
  }, [path]);

  useEffect(() => {
    const leaving = new AbortController();
    setView(null);
    setAsking(null);
    setRefused(null);
    void load(leaving.signal);
    return () => leaving.abort();
  }, [load]);

  const going = view?.going ?? null;
  useEffect(() => {
    if (!going) return;
    setRefused(null);
    const leaving = new AbortController();
    const timer = setInterval(() => void load(leaving.signal), GOING_POLL_MS);
    return () => {
      clearInterval(timer);
      leaving.abort();
    };
  }, [going !== null, load]);

  if (!view || (view.copies.length === 0 && !going && !view.last)) return null;

  const goBack = async (copy: CopyName) => {
    setSending(true);
    setRefused(null);
    try {
      await api(`${path}/go-back`, { method: "POST", body: JSON.stringify({ copy: { kind: copy.kind, name: copy.name } }) });
      setAsking(null);
      if (!(await load())) setView((shown) => shown && { ...shown, going: { copy }, last: null });
    } catch (error) {
      const turnedAway = error instanceof ApiError && error.status < 500;
      const code = turnedAway ? error.body?.code : undefined;
      if (code !== "going") setRefused(refusal(!turnedAway ? "outcome unknown" : code === "working" ? "working" : "other", bot.name));
      if (!turnedAway || code === "going") {
        setAsking(null);
        const read = await load();
        if (code === "going" && !read) setRefused(t("botSettings.computer.copies.alreadyGoing", { name: bot.name }));
      }
    } finally {
      setSending(false);
    }
  };

  const last = going ? null : view.last;
  const outcome = last
    ? last.went.went === false
      ? refusal(last.went.why, bot.name, last.went.stopped)
      : t(last.went.went === true ? "botSettings.computer.copies.went" : "botSettings.computer.copies.wentNextUse", { name: bot.name, when: copyMoment(last.copy, view.copies) })
    : null;

  return (
    <section className="mt-7" aria-labelledby="computer-copies-title" data-computer-copies={going ? "going" : "resting"}>
      <h3 id="computer-copies-title" className="text-[14px] font-medium text-ink">{t("botSettings.computer.copies.title")}</h3>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("botSettings.computer.copies.hint", { name: bot.name })}</p>
      {going && (
        <p role="status" className="mt-3 flex items-center gap-2 text-[13px] leading-relaxed text-ink">
          <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
          {t("botSettings.computer.copies.going", { when: copyMoment(going.copy, view.copies) })}
        </p>
      )}
      {(refused ?? outcome) && (
        <p role={refused || (last && last.went.went === false) ? "alert" : "status"} className="mt-3 text-[13px] leading-relaxed text-ink">{refused ?? outcome}</p>
      )}
      <ul className="mt-3 divide-y divide-hairline/40">
        {view.copies.map((copy) => {
          const key = keyOf(copy);
          const when = copyMoment(copy, view.copies);
          return (
            <li key={key} className="py-2.5" data-computer-copy={key}>
              <div className="flex items-center gap-3">
                <span className="min-w-0 flex-1 text-[13px] leading-snug text-ink">
                  {copy.kind === "before" ? t("botSettings.computer.copies.before", { when }) : when}
                </span>
                {asking !== key && (
                  <button type="button" className={pill} disabled={going !== null || sending} onClick={() => { setRefused(null); setAsking(key); }}>
                    {t("botSettings.computer.copies.goBack")}
                  </button>
                )}
              </div>
              {asking === key && (
                <div className="mt-2">
                  <p className="text-[13px] leading-relaxed text-ink-secondary">{t("botSettings.computer.copies.confirm", { name: bot.name })}</p>
                  <div className="mt-2.5 flex gap-2">
                    <button type="button" className={strongPill} disabled={sending || going !== null} onClick={() => void goBack(copy)}>
                      {sending && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
                      {t("botSettings.computer.copies.goBack")}
                    </button>
                    <button type="button" className={pill} disabled={sending} onClick={() => setAsking(null)}>{t("botSettings.computer.copies.cancel")}</button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
