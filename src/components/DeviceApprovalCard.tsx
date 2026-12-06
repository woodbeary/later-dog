import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, KeyRound, Loader2, RotateCw } from "lucide-react";

import {
  deviceApprovalActionPath,
  shownDeviceApprovalStatus,
  type DeviceApprovalAction,
  type DeviceApprovalCardData,
} from "../../shared/device-approval";
import { openExternalLink } from "@/lib/app-links";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { api, type Message } from "@/state/store";
import { REQUEST_PRIMARY, REQUEST_QUIET, REQUEST_SECONDARY, RequestCard } from "./RequestCard";
import { SettledRequest, type SettledLine } from "./SettledRequest";
import { SiteIcon } from "./SiteIcon";

export function deviceApprovalRenewable(card: Pick<DeviceApprovalCardData, "status" | "renew">): boolean {
  return card.status === "expired" && card.renew === "offered";
}

export function deviceApprovalCountdown(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function deviceApprovalSettledLine(card: Pick<DeviceApprovalCardData, "service" | "status" | "expiresAt" | "endedBy" | "renew">, now: number): SettledLine | null {
  const service = card.service;
  const status = shownDeviceApprovalStatus(card, now);
  if (status === "waiting" || deviceApprovalRenewable({ status, renew: card.renew })) return null;
  if (status === "approved") return { outcome: "went-through", text: t("deviceApproval.settled.approved", { service }) };
  if (status === "expired") {
    return card.renew === "asked"
      ? { outcome: "busy", text: t("deviceApproval.settled.renewing", { service }) }
      : { outcome: "did-not", text: t("deviceApproval.settled.expired", { service }) };
  }
  if (card.endedBy === "replaced") return { outcome: "did-not", text: t("deviceApproval.state.replaced") };
  if (card.endedBy === "dismissed") return { outcome: "did-not", text: t("deviceApproval.settled.dismissed", { service }) };
  return { outcome: "did-not", text: t("deviceApproval.settled.ended", { service }) };
}

function useSecondClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return now;
}

export function DeviceApprovalCard({ botId, threadId, message }: { botId: string; threadId: string; message: Message }) {
  const card = message.card!.deviceApproval!;
  const now = useSecondClock(card.status === "waiting");
  const [sending, setSending] = useState<DeviceApprovalAction | null>(null);
  const [failed, setFailed] = useState(false);
  const { state: copied, copy } = useCopyFeedback(card.code ?? "");
  const status = shownDeviceApprovalStatus(card, now);
  const waiting = status === "waiting";
  const renewable = deviceApprovalRenewable({ status, renew: card.renew });
  const renewing = card.status === "expired" && card.renew === "asked";
  const settled = deviceApprovalSettledLine(card, now);
  const act = async (action: DeviceApprovalAction) => {
    if (sending) return;
    setSending(action);
    setFailed(false);
    try {
      await api(deviceApprovalActionPath(botId, message.id, action), { method: "POST", body: JSON.stringify({ threadId }) });
    } catch {
      setFailed(true);
    } finally {
      setSending(null);
    }
  };

  const spinner = (action: DeviceApprovalAction) => sending === action && <Loader2 size={13} className="animate-spin" aria-hidden="true" />;

  const site = { host: card.url };
  if (settled) return <SettledRequest line={settled} site={site} glyph={KeyRound} data={{ "data-device-approval": renewing ? "renewing" : status }} />;

  return (
    <RequestCard
      label={t("deviceApproval.aria", { service: card.service })}
      data={{ "data-device-approval": status }}
      media={<SiteIcon site={site} size={40} glyph={KeyRound} />}
      title={t("deviceApproval.title", { service: card.service })}
      aside={waiting && (
        <span data-request-status="live" className="shrink-0 text-[12px] font-medium tabular-nums text-ink-tertiary">
          {t("deviceApproval.left", { time: deviceApprovalCountdown(card.expiresAt, now) })}
        </span>
      )}
      subtitle={waiting ? t(card.code ? "deviceApproval.steps.code" : "deviceApproval.steps.noCode") : t("deviceApproval.state.expired")}
      active
    >
      {(waiting || renewable || failed) && (
        <>
          {waiting && card.code && (
            <div className="mb-3 flex items-center gap-2 rounded-[14px] bg-app py-1.5 pl-3.5 pr-1.5 ring-[0.5px] ring-ink/10">
              <span data-device-code className="min-w-0 flex-1 select-all truncate font-mono text-[20px] font-semibold tabular-nums tracking-[0.12em] text-ink">{card.code}</span>
              <button type="button" onClick={copy} className={REQUEST_QUIET}>
                {copied === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                {t(copied === "copied" ? "deviceApproval.copied" : copied === "failed" ? "common.copyFailed" : "deviceApproval.copy")}
              </button>
            </div>
          )}
          {renewable && <p className="mb-3 text-[13px] leading-[18px] text-ink-secondary">{t("deviceApproval.renewHint")}</p>}
          {failed && <p role="alert" className="mb-2.5 text-[13px] leading-[18px] text-danger">{t("deviceApproval.failed")}</p>}
          {(waiting || renewable) && (
            <div className="flex flex-wrap items-center gap-2">
              {waiting && (
                <>
                  <button type="button" onClick={() => void openExternalLink(card.url)} className={REQUEST_PRIMARY}>
                    {t("deviceApproval.open")}
                    <ExternalLink size={12} aria-hidden="true" />
                  </button>
                  <button type="button" onClick={() => void act("done")} disabled={sending !== null} className={REQUEST_SECONDARY}>
                    {spinner("done")}
                    {t("deviceApproval.approved")}
                  </button>
                  <button type="button" onClick={() => void act("dismiss")} disabled={sending !== null} className={REQUEST_QUIET}>
                    {spinner("dismiss")}
                    {t("deviceApproval.dismiss")}
                  </button>
                </>
              )}
              {renewable && (
                <button type="button" onClick={() => void act("renew")} disabled={sending !== null} className={REQUEST_PRIMARY}>
                  {sending === "renew" ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RotateCw size={13} aria-hidden="true" />}
                  {t("deviceApproval.renew")}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </RequestCard>
  );
}
