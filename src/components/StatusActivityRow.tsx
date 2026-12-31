import { Activity, ArrowRight, Info, RefreshCw } from "lucide-react";
import { statusRow } from "@/lib/row-shape";
import { useEffect, useState } from "react";
import { api, type Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-selectors";
import { t } from "@/lib/i18n";
import { restingFor } from "@/lib/account-rests";

import { RechargeLine, SignInMark, SleepingDog, rechargeProgress, restNeedsSignIn } from "./AccountCharge";
import { InstanceProviderMark } from "./ProviderIcons";
import { plainClientError } from "@/lib/plain-client-error";
import { WentAheadLine } from "./WentAheadLine";

function CarriedAccount({ from, to, text, model }: { from: string; to: string; text: string; model?: string }) {
  const battery = useStoreSelector((state) => state.config?.accountBattery);
  const active = useStoreSelector((state) => state.instances.find((instance) => instance.instanceId === to));
  const [now, setNow] = useState(Date.now);
  const rest = restingFor(battery, model, now)[from];
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  return <div role="status" data-account-carry className="flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
    {rest && Date.parse(rest.until) > now && (restNeedsSignIn(rest)
      ? <SignInMark size={20} />
      : <><SleepingDog size={20} /><RechargeLine progress={rest.estimated ? null : rechargeProgress(rest, now)} /></>)}
    <ArrowRight size={13} aria-hidden="true" />{active && <InstanceProviderMark instance={active} size={15} />}
    <span className="min-w-0 break-words">{text}</span>
  </div>;
}

function ContinueWork({ handoffId, text }: { handoffId: string; text: string }) {
  const [state, setState] = useState<{ phase: "ready" | "sending" | "failed"; error?: string }>({ phase: "ready" });
  const send = () => {
    setState({ phase: "sending" });
    api(`/api/handoffs/${handoffId}/continue`, { method: "POST" })
      .catch((cause: unknown) => setState({ phase: "failed", error: plainClientError(cause) }));
  };
  return (
    <div role="status" data-continue-work className="flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
      <Info size={13} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 break-words">{text.replace(/\s*Continue\?$/, "")}</span>
      <button
        type="button"
        data-continue-work-button
        disabled={state.phase === "sending"}
        onClick={send}
        className="rounded-full bg-control px-3 py-1 text-[13px] text-ink hover:bg-control-hover disabled:opacity-60"
      >
        {state.phase === "sending" ? t("chat.handoff.continuing") : t("chat.handoff.continue")}
      </button>
      {state.phase === "failed" && <span data-continue-work-error className="min-w-0 basis-full break-words">{state.error}</span>}
    </div>
  );
}

export function StatusActivityRow({ message, model }: { message: Message; model?: string }) {
  const row = statusRow(message);
  if (!row) return null;
  switch (row.shape) {
    case "went-ahead":
      return <WentAheadLine view={row.view} />;
    case "carried":
      return <CarriedAccount {...row.carry} text={row.text} model={model} />;
    case "continue":
      return <ContinueWork handoffId={row.handoffId} text={row.text} />;
    case "line": {
      const Icon = row.kind === "recovery" ? RefreshCw : row.kind === "progress" ? Activity : Info;
      return (
        <div role="status" data-status-line={row.kind === "progress" ? "" : undefined} className="flex w-fit max-w-full items-start gap-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
          <Icon size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{row.text}</span>
        </div>
      );
    }
    default:
      return row satisfies never;
  }
}
