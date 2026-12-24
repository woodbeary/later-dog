import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "@/state/store";
import { openExternalLink } from "@/lib/app-links";
import { dangerPillButton, pillButton } from "./LocalVmRows";
import { SettingRow, SettingsRows } from "./SettingsPrimitives";
import { plainClientError } from "@/lib/plain-client-error";
import { activeLocale, t } from "@/lib/i18n";
import { resetDistance } from "@/lib/reset-time";
import type { LocaleKey } from "@/locales";
import { usageLeft } from "./AccountCharge";
import { UsageBar } from "./PlanUsage";

export type PlanInfo = { status: "none" | "pending" | "active" | "canceled" | "ended"; periodEnd?: string };

type PlanLimits = {
  storage?: { used: number; limit: number };
  week?: { used: number; limit: number; resetsAt: string };
};

export type TrialStatus =
  | { state: "none" }
  | { state: "offered"; minutes: number; days: number; planOffered?: true; ai?: true }
  | { state: "pending"; url: string }
  | ({ state: "active"; minutes: number; minutesLeft: number; expiresAt: string; plan?: PlanInfo; planOffered?: true; ai?: true } & PlanLimits)
  | ({ state: "used_up"; minutes: number; expiresAt: string; plan?: PlanInfo; planOffered?: true; ai?: true } & PlanLimits)
  | { state: "ended"; planOffered?: true };

const PLAN_PATH = "/api/computers/plan";
const CHECKOUT_POLL_MS = 4_000;
const CHECKOUT_WAIT_MS = 15 * 60_000;

export const onPlan = (status: TrialStatus | null) =>
  (status?.state === "active" || status?.state === "used_up") && (status.plan?.status === "active" || status.plan?.status === "canceled");

export const mayBuyPlan = (status: TrialStatus | null) =>
  !onPlan(status)
  && (status?.state === "offered" || status?.state === "active" || status?.state === "used_up" || status?.state === "ended")
  && status.planOffered === true;

const TRIAL_PATH = "/api/computers/trial";
const POLL_MS: Partial<Record<TrialStatus["state"], number>> = { pending: 3_000, active: 30_000 };

const messageOf = (cause: unknown) => plainClientError(cause);
const planDate = (iso: string) => new Date(iso).toLocaleDateString(activeLocale(), { month: "short", day: "numeric" });

export function trialSubtitle(status: TrialStatus): string {
  if ((status.state === "active" || status.state === "used_up") && onPlan(status)) {
    const until = status.plan?.periodEnd ? planDate(status.plan.periodEnd) : "";
    if (status.plan?.status === "canceled") return t("vm.plan.until", { date: until });
    const hours = status.state === "active" ? Math.floor(status.minutesLeft / 60) : 0;
    return hours === 1 ? t("vm.plan.left.one") : t("vm.plan.left", { hours });
  }
  switch (status.state) {
    case "offered": return t("vm.trial.offer", { minutes: status.minutes, days: status.days });
    case "pending": return t("vm.trial.pending");
    case "active": return status.minutesLeft === 1 ? t("vm.trial.left.one") : t("vm.trial.left", { minutes: status.minutesLeft });
    case "used_up": return t("vm.trial.usedUp", { minutes: status.minutes });
    default: return "";
  }
}

function meter(id: "time" | "week" | "storage", name: LocaleKey, used: number, limit: number, note?: string) {
  if (!(limit > 0)) return null;
  const share = Math.floor((used * 100) / limit);
  const label = t(name);
  return (
    <div key={id} data-plan-meter={id}>
      <div className="mb-1 flex justify-between gap-3 text-ink-secondary">
        <span>{label}</span>
        <span>{t("planUsage.left", { left: usageLeft(share) })}</span>
      </div>
      <UsageBar used={share} label={label} className="h-1.5" />
      {note && <p className="mt-1 text-ink-secondary">{note}</p>}
    </div>
  );
}

function planMeters(status: TrialStatus) {
  if (status.state !== "active" && status.state !== "used_up") return null;
  const { plan, week, storage } = status;
  const reset = week ? resetDistance(week.resetsAt, Date.now()) : null;
  const meters = [
    onPlan(status) && meter("time", "vm.plan.meter.time",
      status.state === "active" ? status.minutes - status.minutesLeft : status.minutes, status.minutes,
      plan?.status === "active" && plan.periodEnd && Date.parse(plan.periodEnd) > Date.now() ? t("vm.plan.renews", { date: planDate(plan.periodEnd) }) : undefined),
    week && meter("week", "vm.plan.meter.week", week.used, week.limit, reset ? t("planUsage.resetsIn", { when: reset }) : undefined),
    storage && meter("storage", "vm.plan.meter.storage", storage.used, storage.limit),
  ].filter(Boolean);
  return meters.length ? <div className="flex flex-col gap-3">{meters}</div> : null;
}

export function CloudPlanMeterRow({ status }: { status: TrialStatus | null }) {
  if (!status || !onPlan(status)) return null;
  return (
    <SettingsRows data-cloud-plan-meter="">
      <SettingRow title={t("vm.plan.title")} subtitle={trialSubtitle(status)} message={planMeters(status)}>{null}</SettingRow>
    </SettingsRows>
  );
}

export function useCloudTrial({ cloudHome = false } = {}) {
  const [status, setStatus] = useState<TrialStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api<TrialStatus>(TRIAL_PATH, { signal: controller.signal })
      .then(setStatus, (cause) => { if (!controller.signal.aborted) setError(messageOf(cause)); });
    return () => controller.abort();
  }, []);

  const pollMs = status && (!cloudHome || onPlan(status)) ? POLL_MS[status.state] : undefined;

  useEffect(() => {
    if (!pollMs) return;
    const controller = new AbortController();
    let timer = window.setTimeout(function check() {
      void api<TrialStatus>(TRIAL_PATH, { signal: controller.signal })
        .then(setStatus, () => {})
        .finally(() => { if (!controller.signal.aborted) timer = window.setTimeout(check, pollMs); });
    }, pollMs);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [pollMs]);

  const [checkoutUntil, setCheckoutUntil] = useState(0);

  useEffect(() => {
    if (!checkoutUntil) return;
    if (onPlan(status) || Date.now() > checkoutUntil) {
      setCheckoutUntil(0);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<TrialStatus>(TRIAL_PATH, { signal: controller.signal }).then(setStatus, () => {});
    }, CHECKOUT_POLL_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [checkoutUntil, status]);

  const buy = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await api<TrialStatus | { state: "checkout"; url: string }>(PLAN_PATH, { method: "POST" });
      if (next.state === "checkout") {
        setCheckoutUntil(Date.now() + CHECKOUT_WAIT_MS);
        await openExternalLink(next.url);
      } else {
        setStatus(next);
      }
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const cancelPlan = async () => {
    if (!window.confirm(t("vm.plan.cancelConfirm"))) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(await api<TrialStatus>(PLAN_PATH, { method: "DELETE" }));
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const act = async (method: "POST" | "DELETE") => {
    setBusy(true);
    setError(null);
    try {
      const next = await api<TrialStatus>(TRIAL_PATH, { method });
      setStatus(next);
      if (method === "POST" && next.state === "pending") await openExternalLink(next.url);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const end = () => {
    if (window.confirm(t("vm.trial.endConfirm"))) void act("DELETE");
  };

  return {
    status, busy, error, checkingOut: checkoutUntil > 0,
    start: () => void act("POST"), cancel: () => void act("DELETE"), end,
    buy: () => void buy(), cancelPlan: () => void cancelPlan(),
  };
}

export function CloudTrialRow({ trial }: { trial: ReturnType<typeof useCloudTrial> }) {
  const { status, busy, error, start, cancel, end, buy, cancelPlan, checkingOut } = trial;
  const spinner = (busy || checkingOut) && <Loader2 size={12} className="animate-spin" />;
  const paid = onPlan(status);
  const buyButton = (
    <button type="button" onClick={buy} disabled={busy || checkingOut} className={`${pillButton} flex items-center gap-1.5`}>
      {spinner}
      {t("vm.plan.buy")}
    </button>
  );

  return (
    <>
      {status?.state === "ended" && !mayBuyPlan(status) ? (
        <p data-cloud-trial="ended" className="border-t border-hairline/40 py-4 text-[12px] text-ink-secondary">{t("vm.trial.ended")}</p>
      ) : status?.state === "ended" ? (
        <SettingRow title={t("vm.plan.title")} subtitle={checkingOut ? t("vm.plan.checkingOut") : t("vm.trial.ended")}>
          <div data-cloud-trial="ended" className="flex flex-wrap gap-2 sm:justify-end">{buyButton}</div>
        </SettingRow>
      ) : status?.state === "none" ? null : status && (
        <SettingRow title={paid ? t("vm.plan.title") : t("vm.trial.title")} subtitle={checkingOut ? t("vm.plan.checkingOut") : trialSubtitle(status)} message={planMeters(status)}>
          <div data-cloud-trial={paid ? "plan" : status.state} className="flex flex-wrap gap-2 sm:justify-end">
            {mayBuyPlan(status) && buyButton}
            {paid && "plan" in status && status.plan?.status === "active" && (
              <button type="button" onClick={cancelPlan} disabled={busy} className={`${pillButton} flex items-center gap-1.5`}>
                {busy && <Loader2 size={12} className="animate-spin" />}
                {t("vm.plan.cancel")}
              </button>
            )}
            {status.state === "offered" && (
              <button type="button" onClick={start} disabled={busy} className={`${pillButton} flex items-center gap-1.5`}>
                {spinner}
                {t("vm.trial.start")}
              </button>
            )}
            {status.state === "pending" && (
              <>
                <button type="button" onClick={() => void openExternalLink(status.url)} disabled={busy} className={pillButton}>
                  {t("vm.trial.open")}
                </button>
                <button type="button" onClick={cancel} disabled={busy} className={`${pillButton} flex items-center gap-1.5`}>
                  {spinner}
                  {t("common.cancel")}
                </button>
              </>
            )}
            {(status.state === "active" || status.state === "used_up") && !paid && (
              <button type="button" onClick={end} disabled={busy} className={`${dangerPillButton} flex items-center gap-1.5`}>
                {spinner}
                {t("vm.trial.end")}
              </button>
            )}
          </div>
        </SettingRow>
      )}
      {error && <p role="alert" className="border-t border-hairline/40 py-3 text-[12px] text-danger">{error}</p>}
    </>
  );
}
