import { useEffect, useState, type FormEvent } from "react";
import { ExternalLink, KeyRound, Loader2, LockKeyhole, RefreshCw, X } from "lucide-react";

import { credentialConfigPatch, credentialResumeOutcome, VAULT_SECRET_TARGET } from "../../shared/credential-request";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api, type ConfigStatus, type Message } from "@/state/store";
import { useStoreDispatch } from "@/state/store-selectors";
import { REQUEST_FIELD, REQUEST_PRIMARY, REQUEST_QUIET, REQUEST_SECONDARY, RequestCard } from "./RequestCard";
import { SettledRequest } from "./SettledRequest";
import { SiteIcon } from "./SiteIcon";
import { plainClientError } from "@/lib/plain-client-error";

export function SecretRequestCard({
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
  const secret = message.secret!;
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedLocally, setSavedLocally] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [savedOnMac, setSavedOnMac] = useState<Array<{ id: string; label: string; hint: string | null }>>([]);
  const endpoint = `/api/bots/${encodeURIComponent(botId)}/secret-cards/${encodeURIComponent(message.id)}`;
  const error = localError ?? secret.error;
  const outcome = credentialResumeOutcome(secret);
  const provided = outcome === "provided";
  const declined = outcome === "dismissed";
  const superseded = secret.superseded === true;
  const pending = !provided && !declined && !superseded;
  const vaultTarget = secret.target === VAULT_SECRET_TARGET ? null : secret.target;
  useEffect(() => {
    const find = window.laterdog?.findSavedCredential;
    if (!pending || !find || !vaultTarget) return;
    let live = true;
    void find(vaultTarget).then((found) => {
      if (live) setSavedOnMac(found);
    });
    return () => {
      live = false;
    };
  }, [pending, vaultTarget]);

  const site = secret.helpUrl ? { host: secret.helpUrl } : null;
  if (declined && (secret.resumed || !error)) return null;
  if (superseded) return <SettledRequest line={{ outcome: "did-not", text: t("secretCard.replaced") }} site={site} glyph={KeyRound} data={{ "data-secret-card": "superseded" }} />;
  if (provided && (secret.resumed || !error)) return <SettledRequest line={{ outcome: "went-through", text: t("secretCard.saved", { label: secret.label }) }} site={site} glyph={KeyRound} data={{ "data-secret-card": "provided" }} />;

  const notifyProvided = async () => {
    await api(`${endpoint}/provided`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    });
  };

  const retryResume = async () => {
    if (saving) return;
    setSaving(true);
    setLocalError(null);
    try {
      await api(`${endpoint}/resume`, {
        method: "POST",
        body: JSON.stringify({ threadId }),
      });
    } catch (error) {
      setLocalError(plainClientError(error));
    } finally {
      setSaving(false);
    }
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || (!value.trim() && !savedLocally)) return;
    setSaving(true);
    setLocalError(null);
    let saved = savedLocally;
    try {
      if (!vaultTarget) {
        await api(`${endpoint}/vault`, {
          method: "POST",
          body: JSON.stringify({ threadId, value: value.trim() }),
        });
        setValue("");
        return;
      }
      if (!savedLocally) {
        const next = value.trim();
        const status: ConfigStatus = window.laterdog?.setCredential
          ? await window.laterdog.setCredential(vaultTarget, next)
          : await api("/api/config", {
              method: "PUT",
              body: JSON.stringify(credentialConfigPatch(vaultTarget, next)),
            });
        dispatch({ type: "configStatus", config: status });
        setValue("");
        setSavedLocally(true);
        saved = true;
      }
      await notifyProvided();
    } catch (error) {
      setLocalError(saved || !vaultTarget ? plainClientError(error) : t("credentialStore.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const useSaved = async (id: string) => {
    const use = window.laterdog?.useSavedCredential;
    if (saving || !use || !vaultTarget) return;
    setSaving(true);
    setLocalError(null);
    try {
      if (!savedLocally) {
        dispatch({ type: "configStatus", config: await use(vaultTarget, id) });
        setSavedLocally(true);
      }
      await notifyProvided();
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : t("credentialStore.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const dismiss = () => {
    void api(`${endpoint}/dismiss`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }).catch(() => {});
  };

  if (!pending) {
    return (
      <RequestCard
        label={secret.label}
        data={{ "data-secret-card": provided ? "provided" : "declined" }}
        media={<SiteIcon site={site} size={40} glyph={KeyRound} />}
        title={secret.label}
        subtitle={provided ? t("secretCard.savedShort") : undefined}
        active
      >
        <p role="alert" className="text-[13px] leading-[18px] text-danger">
          {localError ?? t(provided ? "secretCard.resumeFailed" : "secretCard.continueFailed", { name: botName })}
        </p>
        <div className="mt-3 flex items-center gap-2">
          <button type="button" onClick={() => void retryResume()} disabled={saving} className={REQUEST_PRIMARY}>
            {saving ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
            {t("secretCard.tryAgain")}
          </button>
        </div>
      </RequestCard>
    );
  }

  const offered = savedOnMac.length > 0 && !savedLocally;
  return (
    <RequestCard
      label={secret.label}
      data={{ "data-secret-card": "pending" }}
      media={<SiteIcon site={site} size={40} glyph={KeyRound} />}
      title={secret.label}
      subtitle={secret.description}
      active
      trailing={(
        <button type="button" onClick={dismiss} aria-label="Not now" title="Not now" className={cn(REQUEST_QUIET, "size-8 px-0")}>
          <X size={15} aria-hidden="true" />
        </button>
      )}
    >
      {error && <p role="alert" className="mb-2.5 text-[13px] leading-[18px] text-danger">{error}</p>}
      {offered && (
        <div className="mb-2.5 flex flex-col gap-1.5" data-saved-keys="">
          {savedOnMac.map((found) => (
            <div key={found.id} className="flex items-center gap-2 rounded-[18px] bg-app py-1 pl-3.5 pr-1 ring-[0.5px] ring-ink/10">
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
                {found.label}
                {found.hint && <span className="ml-1.5 font-mono text-ink-tertiary">{found.hint}</span>}
              </span>
              <button type="button" onClick={() => void useSaved(found.id)} disabled={saving} className={REQUEST_PRIMARY}>
                {saving && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
                Use this key
              </button>
            </div>
          ))}
          <p className="text-[12px] leading-4 text-ink-tertiary">Found on this Mac. Your dog never sees it.</p>
        </div>
      )}
      <form onSubmit={(event) => void save(event)} className="flex items-center gap-2">
        <input
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={secret.placeholder}
          disabled={saving || savedLocally}
          aria-label={secret.label}
          className={cn(REQUEST_FIELD, "font-mono placeholder:font-sans")}
        />
        <button type="submit" disabled={saving || (!value.trim() && !savedLocally)} className={offered ? REQUEST_SECONDARY : REQUEST_PRIMARY}>
          {saving && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
          {savedLocally ? "Continue" : localError ? t("chat.retry") : "Save"}
        </button>
      </form>
      <p className="mt-2.5 flex flex-wrap items-center gap-x-1.5 text-[12px] leading-4 text-ink-tertiary">
        <LockKeyhole size={11} aria-hidden="true" />
        <span>Never shown in chat</span>
        {secret.helpUrl && (
          <>
            <span aria-hidden="true">·</span>
            <a
              href={secret.helpUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 rounded-sm text-ink-secondary underline-offset-2 transition-colors hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none"
            >
              Where to get this key <ExternalLink size={10} aria-hidden="true" />
            </a>
          </>
        )}
      </p>
    </RequestCard>
  );
}
