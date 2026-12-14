import { useState } from "react";
import { t } from "@/lib/i18n";

export function MacPasswordForm({ user, wrong = false, onSend }: { user: string; wrong?: boolean; onSend: (password: string) => void }) {
  const [password, setPassword] = useState("");
  const heading = t(wrong ? "desktopViewer.macWrong" : "desktopViewer.macPassword");
  return (
    <form
      aria-label={heading}
      className="absolute inset-x-3 top-1/2 z-20 mx-auto w-[min(340px,calc(100%-24px))] -translate-y-1/2 rounded-2xl border border-hairline bg-panel p-4 shadow-2xl"
      onSubmit={event => {
        event.preventDefault();
        if (!password) return;
        onSend(password);
        setPassword("");
      }}
    >
      <h1 className="font-medium">{heading}</h1>
      <p className="mt-1 text-xs leading-relaxed text-ink-secondary">{t("desktopViewer.macPasswordHint", { user })}</p>
      <input type="text" name="username" autoComplete="username" value={user} readOnly hidden />
      <input
        id="mac-password" type="password" name="password" autoComplete="current-password" autoFocus required
        aria-label={t("desktopViewer.macPassword")} value={password} onChange={event => setPassword(event.target.value)}
        className="mt-3 w-full rounded-xl border border-hairline bg-inset p-3 text-base text-ink outline-none focus:border-focus"
      />
      <button id="mac-password-send" type="submit" disabled={!password} className="mt-3 flex min-h-11 w-full items-center justify-center rounded-xl bg-accent px-3 font-medium text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-focus">
        {t("desktopViewer.macOpen")}
      </button>
    </form>
  );
}
