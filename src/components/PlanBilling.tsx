import { useState } from "react";
import type { CloudAccountBridge, CloudPlanBridge } from "../../electron/cloud-account.mjs";
import { cloudAccountBridge, cloudCard, useCloudAccount } from "@/lib/cloud-account-view";
import { cloudPlanBridge, summaryFromCard, useCloudPagePlan, type CloudPlanSummary } from "@/lib/cloud-plan-summary";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { planSubtitle } from "./CloudAccountSettings";
import { CloudPlanMeterRow, CloudTrialRow, mayBuyPlan, onPlan, useCloudTrial } from "./CloudTrial";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const PLAN_REASONS = ["billing.why.macOff", "billing.why.phone", "billing.why.computer"] as const;

const lacksPlan = (summary: CloudPlanSummary | null) => summary?.line === "inactive" || summary?.line === "full";

function PlanRow({ summary, failed, manage }: { summary: CloudPlanSummary | null; failed: boolean; manage: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const open = () => {
    if (busy) return;
    setBusy(true); setRefused(false);
    void manage().catch(() => setRefused(true)).finally(() => setBusy(false));
  };
  return (
    <SettingsRows data-plan-row={summary?.line ?? "none"}>
      <SettingRow title={planSubtitle(summary, failed)} subtitle={t("billing.onWeb")}
        message={refused ? <p role="alert" className="text-danger">{t("cloudAccount.actionFailed")}</p> : undefined}>
        <button type="button" disabled={busy} className="ui-button" onClick={open}>{t("cloudAccount.manage")}</button>
      </SettingRow>
    </SettingsRows>
  );
}

function PlanReasons() {
  return (
    <SettingsRows data-plan-reasons="">
      <ul className="flex flex-col gap-1.5 py-4 text-[12px] leading-relaxed text-ink-secondary">
        {PLAN_REASONS.map((key) => <li key={key}>{t(key)}</li>)}
      </ul>
    </SettingsRows>
  );
}

function ThisMacPlan({ bridge, reasonsFit }: { bridge: CloudAccountBridge; reasonsFit: boolean }) {
  const { account, failed } = useCloudAccount(bridge);
  const card = !failed && account ? cloudCard(account) : null;
  const summary = card ? summaryFromCard(card) : null;
  const reasons = reasonsFit && (card?.kind === "signed-out" || lacksPlan(summary));
  const row = summary || failed;
  if (!row && !reasons) return null;
  return (
    <SettingsGroup label={t("billing.title")} testId="plan">
      {row && <PlanRow summary={summary} failed={failed} manage={() => bridge.openDashboard()} />}
      {reasons && <PlanReasons />}
    </SettingsGroup>
  );
}

function CloudPagePlan({ bridge, reasonsFit }: { bridge: CloudPlanBridge; reasonsFit: boolean }) {
  const { summary, failed } = useCloudPagePlan(bridge);
  return (
    <SettingsGroup label={t("billing.title")} testId="plan">
      <PlanRow summary={summary} failed={failed} manage={() => bridge.manage()} />
      {reasonsFit && lacksPlan(summary) && <PlanReasons />}
    </SettingsGroup>
  );
}

export function PlanBilling() {
  const { state } = useStore();
  const trial = useCloudTrial({ cloudHome: state.config?.cloudHome });
  const reasonsFit = trial.status !== null && !onPlan(trial.status) && !mayBuyPlan(trial.status);
  const account = cloudAccountBridge();
  const page = account ? undefined : cloudPlanBridge();
  return (
    <>
      {account ? <ThisMacPlan bridge={account} reasonsFit={reasonsFit} />
        : page ? <CloudPagePlan bridge={page} reasonsFit={reasonsFit} /> : null}
      {state.config?.cloudHome ? <CloudPlanMeterRow status={trial.status} /> : (
        <SettingsRows data-cloud-trial-rows="" className="empty:hidden">
          <CloudTrialRow trial={trial} />
        </SettingsRows>
      )}
    </>
  );
}
