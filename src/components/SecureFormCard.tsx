import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Eye, EyeOff, Globe, Loader2, LockKeyhole, TriangleAlert, UserRound, X } from "lucide-react";

import { asksForDetails, SECURE_VALUE_CHARS, secureFormReady, shownSecureFormStatus, type SecureFormCardData, type SecureFormField, type SecureFormStatus } from "../../shared/secure-form";
import { detailsFill, oneRowPerAccount, savesAsLogin, vaultFieldPlan, type VaultDetailsView, type VaultLogin, type VaultOffers } from "../../shared/vault";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { asksForPassword, firstEmpty, firstPhase, keptValues, monogram, saveAtFirst, savesOverAccount, type SignInPhase } from "@/lib/sign-in-choices";
import { api, ApiError, type Message } from "@/state/store";
import { REQUEST_PRIMARY, REQUEST_QUIET, RequestCard } from "./RequestCard";
import { SettledRequest, type SettledLine } from "./SettledRequest";
import { SiteIcon } from "./SiteIcon";

export function secureFormSettledLine(card: Pick<SecureFormCardData, "host" | "saved" | "outcome" | "vault">, status: SecureFormStatus): SettledLine | null {
  const host = card.host;
  if (status === "open") return null;
  if (status === "superseded") return { outcome: "did-not", text: t("secureForm.settled.replaced") };
  if (status === "dismissed") return { outcome: "did-not", text: t("secureForm.settled.dismissed") };
  if (status === "replied") return { outcome: "did-not", text: t("secureForm.settled.replied") };
  if (card.outcome === "signed-in") {
    const signedIn = t("secureForm.settled.signedIn", { host });
    return { outcome: "went-through", text: card.vault === "saved" ? `${signedIn} · ${t("secureForm.vaultSaved")}` : signedIn };
  }
  if (card.outcome === "next-step") return { outcome: "went-through", text: t("secureForm.settled.nextStep", { host }) };
  if (status === "sending") return { outcome: "busy", text: t(card.saved ? "secureForm.settled.typingSaved" : "secureForm.settled.typing", { host }) };
  if (status === "expired") return { outcome: "did-not", text: t("secureForm.settled.expired") };
  const typed = t("secureForm.settled.typed", { host });
  const vault = card.vault === "saved" ? t("secureForm.vaultSaved") : card.vault === "unsure" ? t("secureForm.vaultNot") : null;
  return { outcome: "went-through", text: vault ? `${typed} · ${vault}` : typed };
}

export { secureFormReady };

function useShownStatus(card: SecureFormCardData): SecureFormStatus {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (card.status !== "sending" || card.until === undefined) return;
    const wait = card.until - Date.now();
    if (wait <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(wait + 50, 2_000_000_000));
    return () => window.clearTimeout(timer);
  }, [card.status, card.until]);
  return shownSecureFormStatus(card, now);
}

export function SecureFormCard({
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
  const card = message.secureForm!;
  const status = useShownStatus(card);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeFailed, setCloseFailed] = useState(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const fillable = status === "open";
  const offers = useVaultOffers(fillable ? card.host : null);
  const details = useVaultDetails(fillable && asksForDetails(card.fields));
  const rejected = fillable && card.tried?.rejected === true;
  const settled = secureFormSettledLine(card, status);
  const site = { host: card.host };
  if (settled) return <SettledRequest line={settled} site={site} glyph={Globe} data={{ "data-secure-form": status }} />;
  const named = card.title.toLowerCase().includes(card.host.toLowerCase());
  const where = card.saved ? `${card.host} · ${card.saved.username || t("secureForm.noUsername")}` : card.account ? `${card.host} · ${card.account}` : named ? undefined : card.host;
  const subtitle = rejected
    ? <span data-secure-form-rejected="" className="text-danger">{card.account ? `${where} · ${t("secureForm.rejected")}` : t("secureForm.rejected")}</span>
    : where;
  const notNow = async () => {
    if (closing) return;
    setClosing(true);
    setCloseFailed(false);
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}/secure-forms/${encodeURIComponent(message.id)}/dismiss`, {
        method: "POST",
        body: JSON.stringify({ threadId }),
      });
    } catch {
      setCloseFailed(true);
    } finally {
      setClosing(false);
    }
  };

  return (
    <RequestCard
      label={t("secureForm.aria", { name: botName })}
      data={{ "data-secure-form": status }}
      media={<SiteIcon site={site} size={40} glyph={Globe} />}
      title={card.title}
      subtitle={subtitle}
      active
      onActivate={() => setOpen(true)}
      trailing={(
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-secure-form-not-now=""
            onClick={() => void notNow()}
            disabled={closing}
            aria-label={t("secureForm.notNow")}
            title={t("secureForm.notNow")}
            className={cn(REQUEST_QUIET, "size-8 px-0")}
          >
            {closing ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <X size={15} aria-hidden="true" />}
          </button>
          <button
            ref={openButton}
            type="button"
            onClick={() => setOpen(true)}
            aria-label={t("secureForm.openAria", { title: card.title })}
            aria-haspopup="dialog"
            className={cn(REQUEST_PRIMARY, "group-hover/request:bg-ink/85")}
          >
            {t(rejected ? "secureForm.tryAgain" : "secureForm.open")}
          </button>
        </div>
      )}
    >
      {closeFailed && <p role="alert" data-secure-form-close-failed="" className="text-[12.5px] leading-[17px] text-danger">{t("secureForm.failed")}</p>}
      {open && (
        <SecureFormDialog
          botId={botId}
          threadId={threadId}
          messageId={message.id}
          card={card}
          offers={offers}
          details={details}
          onClose={() => {
            setOpen(false);
            openButton.current?.focus();
          }}
        />
      )}
    </RequestCard>
  );
}

const INPUT_TYPE: Record<SecureFormField["type"], { type: string; autoComplete: string; inputMode?: "email" | "text" }> = {
  text: { type: "text", autoComplete: "off" },
  email: { type: "email", autoComplete: "off", inputMode: "email" },
  password: { type: "password", autoComplete: "new-password" },
  code: { type: "text", autoComplete: "one-time-code", inputMode: "text" },
};

function useVaultDetails(wanted: boolean): VaultDetailsView | null {
  const [details, setDetails] = useState<VaultDetailsView | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    api<VaultDetailsView>("/api/vault/details", { timeoutMs: 10_000 })
      .then((next) => { if (active) setDetails(next); })
      .catch(() => {});
    return () => { active = false; };
  }, [wanted]);
  return details;
}

function useVaultOffers(host: string | null): VaultOffers | null {
  const [offers, setOffers] = useState<VaultOffers | null>(null);
  useEffect(() => {
    if (!host) return;
    let active = true;
    api<VaultOffers>(`/api/vault/offers?host=${encodeURIComponent(host)}`, { timeoutMs: 10_000 })
      .then((next) => { if (active) setOffers(next); })
      .catch(() => {});
    return () => { active = false; };
  }, [host]);
  return offers;
}

export function SecureFormDialog({
  botId,
  threadId,
  messageId,
  card,
  offers,
  details = null,
  onClose,
}: {
  botId: string;
  threadId: string;
  messageId: string;
  card: SecureFormCardData;
  offers: VaultOffers | null;
  details?: VaultDetailsView | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [values, setValues] = useState<Record<string, string>>(() => keptValues(card));
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveChoice, setSaveChoice] = useState<boolean | undefined>(undefined);
  const save = saveChoice ?? saveAtFirst(card);
  const [chosen, setChosen] = useState<SignInPhase | null>(null);
  useModalDialog(dialogRef, onClose);
  const ready = secureFormReady(card.fields, values);
  const saved = offers && vaultFieldPlan(card.fields) ? oneRowPerAccount(offers.logins) : [];
  const phase = chosen ?? firstPhase(card, saved);
  const forDetails = asksForDetails(card.fields);
  const fromDetails = details?.available ? detailsFill(card.fields, details.details) : {};
  const canUseDetails = Object.keys(fromDetails).length > 0;
  const savable = forDetails ? details?.available === true : offers?.available === true && !offers.lookalike && savesAsLogin(card.fields, card.account);
  const tried = card.tried?.rejected ? card.tried : undefined;
  const focusAt = firstEmpty(card.fields, keptValues(card));
  const saveAction = forDetails ? t("secureForm.saveDetails") : savesOverAccount(card, saved, values) ? t("secureForm.saveUpdate") : t("secureForm.saveNew");
  const saveLabel = !forDetails && card.account ? `${saveAction} · ${card.account}` : saveAction;
  const submitLabel = tried ? t("secureForm.tryAgain") : asksForPassword(card.fields) ? t("secureForm.signIn") : t("secureForm.continue");

  const send = async (body: Record<string, unknown>) => {
    setSending(typeof body.login === "string" ? body.login : "typed");
    setError(null);
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}/secure-forms/${encodeURIComponent(messageId)}/submit`, {
        method: "POST",
        body: JSON.stringify({ threadId, ...body }),
      });
      setValues({});
      onClose();
    } catch (failure) {
      setSending(null);
      setError(failure instanceof ApiError && failure.status === 400 && !("login" in body) ? t("secureForm.invalid") : t("secureForm.failed"));
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || sending !== null) return;
    await send({
      values: Object.fromEntries(card.fields.map((field) => [field.id, values[field.id] ?? ""])),
      ...(savable && save ? { save: true } : {}),
      ...(!forDetails && savable && saveChoice !== undefined ? { saveChoice } : {}),
    });
  };

  const fillFromVault = (login: VaultLogin) => {
    if (sending === null) void send({ login: login.id });
  };

  const busy = sending !== null;
  const linkClass = "mx-auto mt-2 flex h-8 items-center rounded-full px-3 text-[13px] font-medium text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 motion-reduce:transition-none";

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      aria-busy={busy || undefined}
      data-secure-form-dialog=""
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 outline-none sm:items-center"
    >
      <form
        onSubmit={(event) => void submit(event)}
        autoComplete="off"
        className="relative w-full max-w-sm rounded-2xl bg-panel p-5 text-ink shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t("secureForm.close")}
          className="absolute right-3 top-3 flex size-8 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none"
        >
          <X size={16} aria-hidden="true" />
        </button>
        <h2 id={titleId} className="pr-9 text-[16px] font-semibold leading-snug">{card.title}</h2>
        {card.account && <p data-secure-form-account="" className="mt-1 break-words text-[13px] text-ink-secondary">{card.account}</p>}
        {tried && (
          <div role="alert" data-secure-form-retry="" className="mt-1.5 text-[13px] leading-[18px]">
            <p className="font-medium text-danger">{tried.login && tried.username ? t("secureForm.rejectedSaved", { username: tried.username }) : t("secureForm.rejected")}</p>
            <p className="text-ink-secondary">{tried.said ? t("secureForm.siteSaid", { host: card.host, said: tried.said }) : t(tried.login ? "secureForm.typeCurrent" : "secureForm.checkDetails")}</p>
          </div>
        )}
        {phase === "pick" ? (
          <div data-vault-offers="" className="mt-4 flex flex-col">
            <div className="overflow-hidden rounded-xl bg-composer">
              {saved.map((login, index) => {
                const username = login.username || t("secureForm.noUsername");
                return (
                  <button
                    key={login.id}
                    type="button"
                    data-vault-login={login.id}
                    disabled={busy}
                    onClick={() => fillFromVault(login)}
                    aria-label={t("secureForm.pickAria", { host: card.host, username })}
                    aria-busy={sending === login.id || undefined}
                    className={cn(
                      "flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus disabled:cursor-default motion-reduce:transition-none",
                      index > 0 && "border-t-[0.5px] border-ink/10",
                      busy && sending !== login.id && "opacity-40",
                    )}
                  >
                    <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-full bg-control text-[12.5px] font-semibold text-ink-secondary">{login.username ? monogram(login.username) : "•"}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13.5px] text-ink">{username}</span>
                      {login.note && <span className="block truncate text-[12px] text-ink-tertiary">{login.note}</span>}
                    </span>
                    {sending === login.id ? <Loader2 size={14} className="shrink-0 animate-spin text-ink-secondary" aria-hidden="true" /> : <ChevronRight size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
            <button type="button" data-vault-type="" disabled={busy} onClick={() => setChosen("type")} className={linkClass}>{t("secureForm.differentLogin")}</button>
          </div>
        ) : (
          <>
            {offers?.lookalike && (
              <p role="alert" data-vault-lookalike="" className="mt-4 flex items-start gap-2 rounded-xl bg-danger/10 px-3 py-2.5 text-[12.5px] leading-[17px] text-danger">
                <TriangleAlert size={14} className="mt-[1px] shrink-0" aria-hidden="true" />
                {t("secureForm.lookalike", { host: card.host, site: offers.lookalike })}
              </p>
            )}
            {canUseDetails && (
              <button
                type="button"
                disabled={busy}
                data-use-details=""
                onClick={() => setValues((current) => ({ ...current, ...fromDetails }))}
                className="mt-4 inline-flex h-9 items-center gap-2 rounded-full bg-composer px-3.5 text-[13px] font-medium text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 motion-reduce:transition-none"
              >
                <UserRound size={14} aria-hidden="true" />
                {t("secureForm.useDetails")}
              </button>
            )}
            <div className="mt-4 flex flex-col gap-3.5">
              {card.fields.map((field, index) => {
                const inputId = `${titleId}-${field.id}`;
                const secret = field.type === "password";
                const visible = secret && shown[field.id] === true;
                const kind = INPUT_TYPE[field.type];
                return (
                  <div key={field.id} className="flex flex-col gap-1.5">
                    <label htmlFor={inputId} className="text-[12.5px] font-medium text-ink-secondary">
                      {field.label}
                      {field.optional && <span className="font-normal text-ink-tertiary"> · {t("secureForm.optional")}</span>}
                    </label>
                    <div className="relative">
                      <input
                        id={inputId}
                        data-secure-field={field.id}
                        type={visible ? "text" : kind.type}
                        inputMode={kind.inputMode}
                        autoComplete={kind.autoComplete}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        autoFocus={index === focusAt}
                        maxLength={SECURE_VALUE_CHARS}
                        value={values[field.id] ?? ""}
                        readOnly={busy}
                        onChange={(event) => {
                          const next = event.target.value;
                          setChosen((current) => current ?? "type");
                          setValues((current) => ({ ...current, [field.id]: next }));
                        }}
                        className={cn(
                          "h-10 w-full rounded-xl border-[0.5px] border-ink/15 bg-composer px-3 text-[14px] text-ink outline-none transition-colors placeholder:text-ink-tertiary focus:border-accent read-only:opacity-60 motion-reduce:transition-none",
                          secret && "pr-10",
                        )}
                      />
                      {secret && (
                        <button
                          type="button"
                          onClick={() => setShown((current) => ({ ...current, [field.id]: !visible }))}
                          aria-label={t(visible ? "secureForm.hide" : "secureForm.show", { label: field.label })}
                          aria-pressed={visible}
                          aria-controls={inputId}
                          className="absolute right-1 top-1 flex size-8 items-center justify-center rounded-lg text-ink-tertiary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none"
                        >
                          {visible ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {savable && (
              <label className="mt-3.5 flex items-center gap-2 text-[12.5px] text-ink-secondary">
                <input type="checkbox" checked={save} onChange={(event) => setSaveChoice(event.target.checked)} data-vault-save="" className="size-3.5 accent-[var(--color-accent)]" />
                {saveLabel}
              </label>
            )}
          </>
        )}
        <p className="mt-4 flex items-start gap-1.5 text-[12px] leading-[17px] text-ink-tertiary">
          <LockKeyhole size={12} className="mt-[2px] shrink-0" aria-hidden="true" />
          {t("secureForm.lock", { host: card.host })}
        </p>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
        {phase === "type" && (
          <button
            type="submit"
            disabled={!ready}
            aria-busy={sending === "typed" || undefined}
            className="mt-4 flex h-10 w-full items-center justify-center gap-1.5 rounded-full bg-ink text-[14px] font-medium text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-1 disabled:opacity-40 disabled:hover:opacity-40 motion-reduce:transition-none"
          >
            {sending === "typed" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {submitLabel}
          </button>
        )}
        {phase === "type" && saved.length > 0 && !tried && (
          <button type="button" data-vault-pick="" disabled={busy} onClick={() => setChosen("pick")} className={linkClass}>{t("secureForm.backToSaved")}</button>
        )}
      </form>
    </div>,
    document.body,
  );
}
