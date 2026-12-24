import { useEffect, useId, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, type InstanceInfo, type Message } from "@/state/store";
import { dogIn, sameFields, useStoreSelector } from "@/state/store-selectors";
import { t } from "@/lib/i18n";
import { dogTint } from "@/lib/mascot";
import { failedTurnCause } from "@/lib/failed-turn";
import { restingFor } from "@/lib/account-rests";
import { requestAccountSignIn, requestAddAccount } from "@/lib/add-account-request";
import { Switch } from "./SettingsPrimitives";
import { signedIn, subscriptionAccounts, useCarryOn } from "./AccountsPanel";
import { pill } from "./account-pill";
import { reloadPlanUsage, resetClock, resetDistance, usePlanUsage, warmPlanUsage } from "./PlanUsage";
import { ClaudeResetLink, LimitReset } from "./LimitReset";
import { rechargeProgress, RechargeLine, recharging, restNeedsSignIn, SignInMark, SleepingDog } from "./AccountCharge";
import { DogAvatar } from "./Avatar";

function limitHeadline(kind: string | undefined, name: string): string {
  switch (kind) {
    case "session": return t("chat.limit.session", { name });
    case "daily": return t("chat.limit.daily", { name });
    case "weekly": return t("chat.limit.weekly", { name });
    case "monthly": return t("chat.limit.monthly", { name });
    case "opus": return t("chat.limit.opus", { name });
    case "sonnet": return t("chat.limit.sonnet", { name });
    default: return t("chat.limit.out", { name });
  }
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export function LimitRow({ tool, onRetry, botId, threadId }: {
  tool: NonNullable<Message["tool"]>;
  onRetry?: () => void;
  botId?: string;
  threadId?: string;
}) {
  const state = useStoreSelector((store) => ({
    config: store.config,
    instances: store.instances,
    bot: botId ? dogIn(store, botId) : undefined,
    waiting: threadId ? store.pendingQueued[threadId]?.length ?? 0 : 0,
  }), sameFields);
  const now = useNow();
  const carryOn = useCarryOn();
  const pickId = useId();
  const [pick, setPick] = useState<string>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const quota = tool.quota ?? {};
  const battery = state.config?.accountBattery;
  const instance = state.instances.find((candidate) => candidate.instanceId === quota.instanceId);
  const accounts = subscriptionAccounts(state.instances, battery);
  const limited = accounts.find((account) => account.instanceId === quota.instanceId);
  const bot = state.bot;
  const model = bot?.modelSelection.model;
  const restsNow = restingFor(battery, model, now);
  const held = quota.instanceId ? restsNow[quota.instanceId] : undefined;
  const signsIn = Boolean(held && Date.parse(held.until) > now && restNeedsSignIn(held));
  const rest = recharging(held) ? held : undefined;
  const until = rest ? (rest.estimated ? undefined : rest.until) : quota.resetsAt;
  const over = !signsIn && (rest ? !(Date.parse(rest.until) > now) : battery && limited ? true : Boolean(until && !(Date.parse(until) > now)));
  const cause = failedTurnCause(tool.name) ?? tool.name;
  const actionable = Boolean(onRetry && botId && threadId);

  const recharge = rest && !rest.estimated && !over ? rechargeProgress(rest, now) : null;
  const offers = (account: InstanceInfo) => !model || !limited?.models.options.some((option) => option.id === model)
    || account.models.options.some((option) => option.id === model);
  const resting = (account: InstanceInfo) => {
    const other = restsNow[account.instanceId];
    return Boolean(other && Date.parse(other.until) > now);
  };
  const others = limited ? accounts.filter((account) => account !== limited) : [];
  const free = others.filter((account) => signedIn(account) && (account.driverKind !== limited?.driverKind || offers(account)) && !resting(account));
  const suggested = free.find((account) => account.driverKind === limited?.driverKind);
  const chosen = free.find((account) => account.instanceId === pick) ?? suggested;
  const waiting = state.waiting;
  const picksUpAt = threadId ? battery?.waiting?.[threadId] : undefined;
  const automaticPickup = carryOn.on && limited ? picksUpAt : undefined;
  const offersReset = actionable && !over && !signsIn;
  const codexOffersReset = offersReset && limited?.driverKind === "codex";
  const planUsage = usePlanUsage({ enabled: false });
  useEffect(() => {
    if (codexOffersReset) warmPlanUsage();
  }, [codexOffersReset, limited?.instanceId]);

  const continueOn = async (account: InstanceInfo) => {
    if (sending || !botId || !threadId) return;
    setSending(true);
    setError(null);
    try {
      const { continued } = await api<{ continued: boolean }>(`/api/bots/${botId}/continue-on`, {
        method: "POST",
        body: JSON.stringify({ threadId, instanceId: account.instanceId, byHand: true }),
      });
      if (!continued) onRetry?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("chat.limit.continueError"));
    } finally {
      setSending(false);
    }
  };


  return (
    <div className="flex justify-start" data-limit-row="">
      <div className="w-fit max-w-[min(42rem,78%)] rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-[13.5px] text-ink">
        <div className="flex items-start gap-2">
          {signsIn ? <SignInMark size={20} /> : over ? (
            <span aria-hidden="true" className="shrink-0"><DogAvatar color={dogTint(bot?.color)} bodyId={bot?.mascotBody ?? undefined} state="waking" size={20} trackPointer={false} /></span>
          ) : <SleepingDog size={20} color={dogTint(bot?.color)} bodyId={bot?.mascotBody ?? undefined} />}
          <div className="min-w-0 flex-1">
            <p className="break-words font-medium">{rest?.label
              ? t("chat.limit.model", { name: instance?.displayName || t("chat.limit.thisAccount"), limit: rest.label })
              : limitHeadline(quota.kind, instance?.displayName || t("chat.limit.thisAccount"))}</p>
            {actionable && (
              <p className="text-[12.5px] text-ink-secondary">
                {signsIn ? t("accounts.needsSignIn") : over ? t("chat.limit.resetDone")
                  : until ? t("chat.limit.resets", { time: resetClock(until, now), when: resetDistance(until, now) ?? t("planUsage.lessThanMinute") })
                  : t("chat.limit.resetUnknown")}
              </p>
            )}
            {actionable && !over && !signsIn && <div className="mt-2 flex items-center gap-2"><RechargeLine progress={recharge} /><span className="text-[12px] text-ink-secondary">{t("accounts.recharging")}</span></div>}
            {actionable && signsIn && quota.instanceId && (
              <button type="button" data-limit-sign-in onClick={() => requestAccountSignIn(quota.instanceId!)} className={`${pill} mt-2`}>{t("accounts.signIn")}</button>
            )}
          </div>
        </div>
        {actionable && automaticPickup && <p role="status" className="mt-2 text-[12.5px] text-ink-secondary">{
          t("chat.limit.carriesOn", { time: resetClock(automaticPickup, now) })
        }</p>}
        {actionable && automaticPickup && !chosen && <button type="button" onClick={() => requestAddAccount()} className={`${pill} mt-2`}>{t("accounts.add")}</button>}
        {actionable && !automaticPickup && (over || !limited ? (
          <button type="button" onClick={onRetry} className={`mt-2.5 flex items-center gap-1.5 ${pill}`}>
            <RefreshCw size={12} /> {t("chat.retry")}
          </button>
        ) : chosen ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {free.length > 1 ? (
              <>
                <label htmlFor={pickId} className="text-[12.5px] text-ink-secondary">{t("chat.limit.continueOn")}</label>
                <select id={pickId} value={chosen.instanceId} disabled={sending} onChange={(event) => setPick(event.target.value)}
                  className="min-w-0 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-[13px] text-ink disabled:opacity-50">
                  {free.map((account) => <option key={account.instanceId} value={account.instanceId}>{account.displayName}</option>)}
                </select>
                <button type="button" disabled={sending} onClick={() => void continueOn(chosen)} className={pill}>
                  {sending ? t("chat.limit.continuing") : t("chat.limit.continue")}
                </button>
              </>
            ) : (
              <button type="button" disabled={sending} onClick={() => void continueOn(chosen)} className={pill}>
                {sending ? t("chat.limit.continuing") : t("chat.limit.continueOnName", { name: chosen.displayName })}
              </button>
            )}
          </div>
        ) : (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <span className="text-[12.5px] text-ink-secondary">
              {free.length > 0 ? t("chat.limit.staysOnEngine") : others.length > 0 ? t("chat.limit.noneFree") : t("chat.limit.noOther")}
            </span>
            {free.length > 0 && (
              <select aria-label={t("chat.limit.continueOn")} value="" onChange={(event) => setPick(event.target.value)}
                className="min-w-0 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-[13px] text-ink">
                <option value="" disabled>{t("chat.limit.continueOn")}</option>
                {free.map((account) => <option key={account.instanceId} value={account.instanceId}>{account.displayName}</option>)}
              </select>
            )}
            <button type="button" onClick={() => requestAddAccount()} className={pill}>{t("accounts.add")}</button>
          </div>
        ))}
        {codexOffersReset && (
          <LimitReset key={limited?.instanceId} provider={planUsage.report?.providers.find((provider) => provider.id === limited?.instanceId)}
            onRedeemed={() => void reloadPlanUsage(true)} className="mt-2.5" />
        )}
        {offersReset && limited?.driverKind === "claudeAgent" && <ClaudeResetLink onReturn={() => void reloadPlanUsage(true)} className="mt-2.5" />}
        {actionable && limited && (
          <div className="mt-2.5 flex items-center justify-between gap-3">
            <span className="text-[12.5px] text-ink-secondary">{t("accounts.carryOn")}</span>
            <Switch checked={carryOn.on} disabled={carryOn.saving} aria-label={t("accounts.carryOn")} onClick={() => void carryOn.set(!carryOn.on)} />
          </div>
        )}
        {actionable && waiting > 0 && <p className="mt-2 text-[12.5px] text-ink-secondary">{t("chat.limit.waiting", { count: waiting })}</p>}
        {(error ?? carryOn.error) && <p role="alert" className="mt-2 text-[12px] text-danger">{error ?? carryOn.error}</p>}
        <details className="mt-2 text-[12px] text-ink-secondary">
          <summary className="cursor-pointer">{t("chat.error.details")}</summary>
          <p className="mt-1 break-words">{cause}</p>
        </details>
      </div>
    </div>
  );
}
