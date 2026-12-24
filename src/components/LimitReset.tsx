import { useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { api } from "@/state/store";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { pill } from "./account-pill";
import type { PlanProvider } from "./PlanUsage";
import type { UsageResetOutcome } from "../../shared/usage-reset";

export const CLAUDE_RESET_URL = "https://claude.ai/settings/usage";
export const CONFIRM_SETTLE_MS = 600;

const OUTCOME_LINES = {
  reset: "limitReset.done",
  nothingToReset: "limitReset.nothing",
  noCredit: "limitReset.none",
  alreadyRedeemed: "limitReset.already",
} as const satisfies Record<UsageResetOutcome, string>;

export function ClaudeResetLink({ onReturn, className }: { onReturn: () => void; className?: string }) {
  return (
    <a
      data-limit-reset="claude"
      href={CLAUDE_RESET_URL}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        window.addEventListener("focus", () => onReturn(), { once: true });
        if (!window.laterdog?.openExternal) return;
        event.preventDefault();
        void openExternalLink(CLAUDE_RESET_URL);
      }}
      className={cn("inline-flex items-center gap-1 self-start text-[12px] text-accent hover:underline", className)}
    >
      {t("limitReset.claude")}
      <ExternalLink size={11} aria-hidden="true" />
    </a>
  );
}

export function LimitReset({ provider, onRedeemed, className }: { provider: PlanProvider | undefined; onRedeemed: () => void; className?: string }) {
  const attempt = useRef<string | null>(null);
  const askedAt = useRef(0);
  const [asking, setAsking] = useState(false);
  const [using, setUsing] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (provider?.ok && provider.driver === "claude") return <ClaudeResetLink onReturn={onRedeemed} className={className} />;

  const available = provider?.ok && provider.driver === "codex" ? provider.resets?.available ?? 0 : 0;
  if (!provider || (!available && !said && !error)) return null;

  const use = async () => {
    if (Date.now() - askedAt.current < CONFIRM_SETTLE_MS) return;
    attempt.current ??= crypto.randomUUID();
    setUsing(true);
    setError(null);
    try {
      const { outcome } = await api<{ outcome: UsageResetOutcome }>("/api/plan-usage/reset", {
        method: "POST",
        body: JSON.stringify({ instanceId: provider.id, attemptId: attempt.current }),
      });
      attempt.current = null;
      setAsking(false);
      setSaid(t(OUTCOME_LINES[outcome]));
      onRedeemed();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t("limitReset.failed"));
      onRedeemed();
    } finally {
      setUsing(false);
    }
  };

  return (
    <div data-limit-reset="codex" className={cn("flex flex-col items-start gap-1.5 text-[12px]", className)}>
      {said && <p role="status" className="text-ink-secondary">{said}</p>}
      {asking ? (
        <>
          <p className="text-ink">{t("limitReset.confirm")}</p>
          <div className="flex gap-2">
            <button type="button" disabled={using} onClick={() => { setAsking(false); setError(null); }} className={pill}>{t("common.cancel")}</button>
            <button type="button" data-limit-reset-confirm disabled={using} onClick={() => void use()} className={pill}>
              {using ? t("limitReset.using") : t("limitReset.confirmButton")}
            </button>
          </div>
        </>
      ) : available ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-limit-reset-ask onClick={() => { askedAt.current = Date.now(); setSaid(null); setError(null); setAsking(true); }} className={pill}>{t("limitReset.use")}</button>
          <span className="text-ink-secondary">{t("limitReset.available", { count: available })}</span>
        </div>
      ) : null}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  );
}
