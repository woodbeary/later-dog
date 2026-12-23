import { useState } from "react";
import type { CloudAccountBridge, CloudPlanBridge } from "../../electron/cloud-account.mjs";
import { cloudAccountBridge, cloudCard, useCloudAccount } from "@/lib/cloud-account-view";
import { cloudPlanBridge, summaryFromCard, useCloudPagePlan, type CloudPlanSummary } from "@/lib/cloud-plan-summary";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { planSubtitle } from "./CloudAccountSettings";
import { CloudPlanMeterRow, CloudTrialRow, onPlan, useCloudTrial } from "./CloudTrial";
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

function ThisMacPlan({ bridge, noComputersPlan }: { bridge: CloudAccountBridge; noComputersPlan: boolean }) {
  const { account, failed } = useCloudAccount(bridge);
  const card = !failed && account ? cloudCard(account) : null;
  const summary = card ? summaryFromCard(card) : null;
  const reasons = noComputersPlan && (card?.kind === "signed-out" || lacksPlan(summary));
  const row = summary || failed;
  if (!row && !reasons) return null;
  return (
    <SettingsGroup label={t("billing.title")} testId="plan">
      {row && <PlanRow summary={summary} failed={failed} manage={() => bridge.openDashboard()} />}
      {reasons && <PlanReasons />}
    </SettingsGroup>
  );
}

function CloudPagePlan({ bridge, noComputersPlan }: { bridge: CloudPlanBridge; noComputersPlan: boolean }) {
  const { summary, failed } = useCloudPagePlan(bridge);
  return (
    <SettingsGroup label={t("billing.title")} testId="plan">
      <PlanRow summary={summary} failed={failed} manage={() => bridge.manage()} />
      {noComputersPlan && lacksPlan(summary) && <PlanReasons />}
    </SettingsGroup>
  );
}

export function PlanBilling() {
  const { state } = useStore();
  const trial = useCloudTrial();
  const noComputersPlan = trial.status !== null && !onPlan(trial.status);
  const account = cloudAccountBridge();
  const page = account ? undefined : cloudPlanBridge();
  return (
    <>
      {account ? <ThisMacPlan bridge={account} noComputersPlan={noComputersPlan} />
        : page ? <CloudPagePlan bridge={page} noComputersPlan={noComputersPlan} /> : null}
      {state.config?.cloudHome ? <CloudPlanMeterRow status={trial.status} /> : (
        <SettingsRows data-cloud-trial-rows="" className="empty:hidden">
          <CloudTrialRow trial={trial} />
        </SettingsRows>
      )}
    </>
  );
}
