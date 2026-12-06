import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, PlugZap, RefreshCw } from "lucide-react";

import { api, type Message } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { reserveConnectionPage, reusableConnectionUrl, type PendingAuthorization } from "@/lib/connector-oauth";
import { mcpSignInLink } from "@/lib/mcp-sign-in";
import { REQUEST_PRIMARY, REQUEST_QUIET, RequestCard } from "./RequestCard";
import { SettledRequest } from "./SettledRequest";
import { SiteIcon } from "./SiteIcon";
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

  const app = { app: connector.slug };
  if (connected && connector.resumed) {
    return <SettledRequest line={{ outcome: "went-through", text: t("connectors.card.settled", { label: connector.label }) }} site={app} glyph={PlugZap} data={{ "data-connector-card": "connected" }} />;
  }

  const title = connected ? t("connectors.card.connectedTitle", { label: connector.label }) : t("connectors.card.title", { label: connector.label });
  return (
    <RequestCard
      label={title}
      data={{ "data-tour": "connector", "data-connector-card": connector.status }}
      media={<SiteIcon site={app} size={40} glyph={PlugZap} />}
      title={title}
      subtitle={authorizing ? t("connectors.card.waiting") : connected ? t("connectors.card.pausedLine") : connector.description}
      active
    >
      {error && <p role="alert" className="mb-2.5 text-[13px] leading-[18px] text-danger">{typeof error === "string" ? error : t(error.key)}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {connected ? (
          <button type="button" onClick={() => void resume()} disabled={busy} className={REQUEST_PRIMARY}>
            {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
            {t("connectors.card.continueTask")}
          </button>
        ) : (
          <>
            <button type="button" onClick={() => void connect()} disabled={busy} className={REQUEST_PRIMARY}>
              {(busy || authorizing) && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
              {authorizing
                ? t("connectors.card.openAgain")
                : connector.status === "failed"
                  ? t("connectors.card.tryAgain")
                  : t("connectors.card.connectSecurely")}
            </button>
            <button type="button" onClick={dismiss} className={REQUEST_QUIET}>
              {t("connectors.card.notNow")}
            </button>
          </>
        )}
      </div>
      {!connected && authorizationUrl && (
        <a href={authorizationUrl} target="_blank" rel="noopener noreferrer" onClick={(event) => {
          if (!reusableConnectionUrl(pendingAuthorization)) {
            event.preventDefault();
            void connect();
          }
        }} className="mt-2 inline-block text-[12px] text-ink-tertiary underline-offset-2 transition-colors hover:text-ink hover:underline motion-reduce:transition-none">
          {t("connectors.openAuthorizationPage")}
        </a>
      )}
    </RequestCard>
  );
}
