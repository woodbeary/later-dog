import { useState } from "react";
import { Loader2, LockKeyhole, Monitor } from "lucide-react";

import type { TakeoverPlace, TakeoverStatus } from "../../shared/takeover";
import { t } from "@/lib/i18n";
import { api, type Message } from "@/state/store";
import { useStoreDispatch, useStoreReader } from "@/state/store-selectors";
import { LiveLine, REQUEST_PRIMARY, REQUEST_QUIET, REQUEST_SECONDARY, RequestCard } from "./RequestCard";
import { SettledRequest, type SettledLine } from "./SettledRequest";
import { SiteIcon } from "./SiteIcon";

type TakeoverAction = "take" | "done" | "skip";

export function takeoverPlaceName(place: TakeoverPlace | undefined, name: string): string {
  switch (place) {
    case "cloud":
      return t("takeover.place.cloud", { name });
    case "vm":
      return t("takeover.place.vm", { name });
    case "local":
      return t("takeover.place.local");
    case "browser":
      return t("takeover.place.browser", { name });
    default:
      return t("takeover.place.other", { name });
  }
}

function sentenceStart(words: string): string {
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

export function takeoverSettledLine(status: TakeoverStatus, step: string): SettledLine | null {
  switch (status) {
    case "done":
      return { outcome: "went-through", text: t("takeover.settled.done", { step }) };
    case "skipped":
      return { outcome: "did-not", text: t("takeover.settled.skipped", { step }) };
    case "replied":
      return { outcome: "did-not", text: t("takeover.settled.replied", { step }) };
    default:
      return null;
  }
}

export function TakeoverCard({
  botId,
  botName,
  threadId,
  message,
}: {
  botId: string;
  botName: string;
  threadId: string;
  message: Message;
}) {
  const dispatch = useStoreDispatch();
  const readStore = useStoreReader();
  const request = message.card!.takeoverRequest!;
  const [busy, setBusy] = useState<TakeoverAction | null>(null);
  const [failed, setFailed] = useState(false);
  const waiting = request.status === "waiting";
  const inControl = request.status === "in-control";

  const showComputer = (handOver: boolean) => {
    if (readStore().selectedId !== botId) dispatch({ type: "select", id: botId });
    dispatch({ type: "takeoverIntent", intent: handOver ? { botId, at: Date.now() } : null });
    dispatch({ type: "toggleSettings", open: true, section: "access" });
  };

  const act = async (action: TakeoverAction) => {
    if (busy) return;
    setBusy(action);
    setFailed(false);
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}/takeover-cards/${encodeURIComponent(message.id)}/${action}`, {
        method: "POST",
        body: JSON.stringify({ threadId }),
      });
      if (action === "take") showComputer(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  const spinner = (action: TakeoverAction) => busy === action && <Loader2 size={13} className="animate-spin" aria-hidden="true" />;

  const site = request.site ? { host: request.site } : null;
  const settled = takeoverSettledLine(request.status, request.step);
  if (settled) return <SettledRequest line={settled} site={site} glyph={Monitor} data={{ "data-takeover-card": request.status }} />;
  const signIn = request.reason === "sign-in";

  return (
    <RequestCard
      label={t("takeover.aria", { name: botName })}
      data={{ "data-takeover-card": request.status }}
      media={<SiteIcon site={site} size={40} glyph={Monitor} />}
      title={request.step}
      subtitle={inControl ? <LiveLine>{t("takeover.inControl")}</LiveLine> : sentenceStart(takeoverPlaceName(request.place, botName))}
      active
    >
      {signIn && (
        <p className="mb-3 flex items-start gap-1.5 text-[12px] leading-4 text-ink-tertiary">
          <LockKeyhole size={11} className="mt-[2.5px] shrink-0" aria-hidden="true" />
          {t("takeover.signInLine")}
        </p>
      )}
      {failed && <p role="alert" className="mb-2.5 text-[13px] leading-[18px] text-danger">{t("takeover.failed")}</p>}
      <div data-takeover-actions="" className="flex flex-wrap items-center gap-2">
        {waiting && (
          <>
            <button type="button" onClick={() => void act("take")} disabled={busy !== null} className={REQUEST_PRIMARY}>
              {spinner("take")}
              {t("computer.takeOver")}
            </button>
            <button type="button" onClick={() => void act("done")} disabled={busy !== null} className={REQUEST_SECONDARY}>
              {spinner("done")}
              {t("computer.handBack")}
            </button>
            <button type="button" onClick={() => void act("skip")} disabled={busy !== null}
              title={t("takeover.skipTitle", { name: botName })} className={REQUEST_QUIET}>
              {spinner("skip")}
              {t("computer.skip")}
            </button>
          </>
        )}
        {inControl && (
          <>
            <button type="button" onClick={() => showComputer(true)} disabled={busy !== null} className={REQUEST_PRIMARY}>
              {t("takeover.openComputer")}
            </button>
            <button type="button" onClick={() => void act("done")} disabled={busy !== null} className={REQUEST_SECONDARY}>
              {spinner("done")}
              {t("computer.handBack")}
            </button>
          </>
        )}
      </div>
    </RequestCard>
  );
}
