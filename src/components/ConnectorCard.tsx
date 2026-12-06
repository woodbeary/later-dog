import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, PlugZap, RefreshCw, X } from "lucide-react";

import { api, type Message } from "@/state/store";
import { brandMark } from "@/lib/brand-icons";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { reserveConnectionPage, reusableConnectionUrl, type PendingAuthorization } from "@/lib/connector-oauth";
import { mcpSignInLink } from "@/lib/mcp-sign-in";
import { BrandIcon } from "./BrandIcon";
import { cn } from "@/lib/cn";
import { REQUEST_PRIMARY, REQUEST_QUIET, RequestCard } from "./RequestCard";
import { SettledRequest } from "./SettledRequest";
import { plainClientError } from "@/lib/plain-client-error";

export function ConnectorCard({ botId, threadId, message }: { botId: string; threadId: string; message: Message }) {
  const connector = message.connector!;
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | { key: LocaleKey } | null>(null);
  const [authorization, setAuthorization] = useState<(PendingAuthorization & { target: string }) | null>(null);
  const polling = useRef(false);
  const opening = useRef<ReturnType<typeof reserveConnectionPage> | null>(null);

  const endpoint = `/api/bots/${encodeURIComponent(botId)}/connector-cards/${encodeURIComponent(message.id)}`;
  const target = `${endpoint}?threadId=${encodeURIComponent(threadId)}`;
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const pendingAuthorization = authorization?.target === target && connector.status !== "failed" && connector.status !== "connected" && !connector.dismissed
    ? authorization : null;
  const authorizationUrl = reusableConnectionUrl(pendingAuthorization);
  useEffect(() => {
    setBusy(false);
    setLocalError(null);
    setAuthorization(null);
    return () => {
      opening.current?.cancel();
      opening.current = null;
    };
  }, [target, connector.dismissed]);
  const checkStatus = useCallback(async () => {
    const result = await api(`${endpoint}/status?threadId=${encodeURIComponent(threadId)}`);
    return Boolean(result.connected);
  }, [endpoint, threadId]);

  useEffect(() => {
    if (connector.status !== "authorizing" || connector.dismissed) return;
    polling.current = true;
    let tries = 0;
    const timer = setInterval(() => {
      if (!polling.current) return;
      void checkStatus()
        .then((connected) => {
          tries += 1;
          if (connected || tries >= 75) {
            polling.current = false;
            clearInterval(timer);
          }
        })
        .catch(() => {
          tries += 1;
          if (tries >= 75) clearInterval(timer);
        });
    }, 4_000);
    return () => {
      polling.current = false;
      clearInterval(timer);
    };
  }, [checkStatus, connector.dismissed, connector.status]);

  if (connector.dismissed) return null;

  const connect = async () => {
    if (busy || opening.current) return;
    const launch = reserveConnectionPage();
    opening.current = launch;
    const isCurrent = () => opening.current === launch && currentTarget.current === target;
    setBusy(true);
    setLocalError(null);
    try {
      const reusableUrl = reusableConnectionUrl(pendingAuthorization);
      const createdAt = reusableUrl ? pendingAuthorization!.createdAt : Date.now();
      const result = reusableUrl ? { url: reusableUrl } : await api(`${endpoint}/authorize`, {
          method: "POST",
          body: JSON.stringify({ threadId }),
        });
      if (!isCurrent()) return;
      const url = mcpSignInLink(typeof result.url === "string" ? result.url : null);
      if (!url) throw new Error(t("connectors.invalidAuthorizationUrl"));
      setAuthorization({ target, url, createdAt });
      if (!await launch.open(url) && isCurrent()) {
        setLocalError({ key: "connectors.card.popupBlocked" });
      }
    } catch (error) {
      if (isCurrent()) setLocalError(plainClientError(error));
    } finally {
      launch.cancel();
      if (isCurrent()) {
        opening.current = null;
        setBusy(false);
      }
    }
  };

  const resume = async () => {
    setBusy(true);
    setLocalError(null);
    try {
      await api(`${endpoint}/resume`, { method: "POST", body: JSON.stringify({ threadId }) });
    } catch (error) {
      setLocalError(plainClientError(error));
    } finally {
      setBusy(false);
    }
  };

  const dismiss = () => {
    opening.current?.cancel();
    opening.current = null;
    setBusy(false);
    setAuthorization(null);
    void api(`${endpoint}/dismiss`, { method: "POST", body: JSON.stringify({ threadId }) }).catch(() => {});
  };

  const connected = connector.status === "connected";
  const authorizing = connector.status === "authorizing";
  const error = localError ?? connector.error;

  if (connected && connector.resumed) {
    return <SettledRequest line={{ outcome: "went-through", text: t("connectors.card.settled", { label: connector.label }) }} data={{ "data-connector-card": "connected" }} />;
  }

  return (
    <RequestCard
      label={connected ? t("connectors.card.connectedTitle", { label: connector.label }) : t("connectors.card.title", { label: connector.label })}
      data={{ "data-tour": "connector", "data-connector-card": connector.status }}
      media={brandMark(connector.slug)
        ? <BrandIcon brand={connector.slug} name={connector.label} size={36} decorative />
        : <span className="text-[14px] font-semibold">{connector.label.slice(0, 1).toUpperCase() || <PlugZap size={17} aria-hidden="true" />}</span>}
      title={connected ? t("connectors.card.connectedTitle", { label: connector.label }) : t("connectors.card.title", { label: connector.label })}
      subtitle={authorizing ? t("connectors.card.waiting") : undefined}
      active
      trailing={connected ? undefined : (
        <button type="button" onClick={dismiss} aria-label={t("connectors.card.notNow")} title={t("connectors.card.notNow")} className={cn(REQUEST_QUIET, "w-8 justify-center px-0")}>
          <X size={15} aria-hidden="true" />
        </button>
      )}
    >
      <div className="px-3.5 pb-3">
        <p className="text-[13px] leading-[18px] text-ink-secondary">
          {connected ? t("connectors.card.pausedLine") : connector.description}
        </p>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{typeof error === "string" ? error : t(error.key)}</p>}
        {!connected && authorizationUrl && (
          <a href={authorizationUrl} target="_blank" rel="noopener noreferrer" onClick={(event) => {
            if (!reusableConnectionUrl(pendingAuthorization)) {
              event.preventDefault();
              void connect();
            }
          }} className="mt-2 inline-block text-[12px] text-ink-secondary underline underline-offset-2 transition-opacity hover:opacity-80">
            {t("connectors.openAuthorizationPage")}
          </a>
        )}
        <div className="mt-2.5 flex items-center gap-2">
          {connected ? (
            <button type="button" onClick={() => void resume()} disabled={busy} className={REQUEST_PRIMARY}>
              {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
              {t("connectors.card.continueTask")}
            </button>
          ) : (
            <button type="button" onClick={() => void connect()} disabled={busy} className={REQUEST_PRIMARY}>
              {(busy || authorizing) && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
              {authorizing
                ? t("connectors.card.openAgain")
                : connector.status === "failed"
                  ? t("connectors.card.tryAgain")
                  : t("connectors.card.connectSecurely")}
            </button>
          )}
        </div>
      </div>
    </RequestCard>
  );
}
