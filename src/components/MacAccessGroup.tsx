import { useEffect, useState } from "react";
import { Monitor } from "lucide-react";
import { ApiError, api } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { macScreenViewerUrl } from "./mac-screen-join";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

export type MacChoice = "always" | "ask" | "never";

export interface MacAccessMac {
  id: string;
  name: string;
  online: boolean;
  mode: MacChoice;
}

export interface MacAccessView {
  mode: MacChoice;
  macs: MacAccessMac[];
}

export const MAC_CHOICES: ReadonlyArray<{ mode: MacChoice; label: LocaleKey }> = [
  { mode: "always", label: "settings.mac.always" },
  { mode: "ask", label: "settings.mac.ask" },
  { mode: "never", label: "settings.mac.never" },
];

interface MacScreens {
  macs?: Array<{ id: string; online: boolean; here?: boolean }>;
}

export function MacAccessGroup() {
  const [view, setView] = useState<MacAccessView | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [screens, setScreens] = useState<ReadonlySet<string>>(new Set());
  const [opening, setOpening] = useState<string | null>(null);
  const [screenProblem, setScreenProblem] = useState<{ id: string; words: string } | null>(null);

  useEffect(() => {
    let alive = true;
    void api<MacAccessView>("/api/mac-access", { timeoutMs: 5_000 }).then((next) => { if (alive) setView(next); }).catch(() => {});
    void api<MacScreens>("/api/computer-screens", { timeoutMs: 5_000 })
      .then((next) => { if (alive) setScreens(new Set((next.macs ?? []).filter((mac) => mac.online && !mac.here).map((mac) => mac.id))); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const openScreen = async (mac: MacAccessMac) => {
    if (opening) return;
    const viewer = window.laterdog?.desktopViewer?.openMac;
    const tab = viewer ? null : window.open("", "_blank");
    if (tab) tab.opener = null;
    setOpening(mac.id);
    setScreenProblem(null);
    try {
      const joined = await api<{ joinUrl?: unknown }>(`/api/computer-screens/${mac.id}/join`, { method: "POST", body: "{}", timeoutMs: 20_000 });
      const url = typeof joined.joinUrl === "string" ? macScreenViewerUrl(joined.joinUrl, mac.name) : null;
      if (!url) throw new Error(t("settings.mac.screenError"));
      if (viewer) {
        if (!(await viewer(url, mac.name))) throw new Error(t("settings.mac.screenError"));
      } else if (tab) {
        tab.location.replace(url);
      } else {
        const opened = window.open(url, "_blank");
        if (!opened) throw new Error(t("settings.mac.screenError"));
        opened.opener = null;
      }
    } catch (error) {
      tab?.close();
      setScreenProblem({ id: mac.id, words: error instanceof ApiError && error.message ? error.message : t("settings.mac.screenError") });
    } finally {
      setOpening(null);
    }
  };

  const choose = async (mac: MacAccessMac, mode: MacChoice) => {
    if (saving || mac.mode === mode) return;
    setSaving(mac.id);
    setFailed(null);
    try {
      setView(await api<MacAccessView>("/api/mac-access", { method: "PUT", body: JSON.stringify({ computers: { [mac.id]: mode } }) }));
    } catch {
      setFailed(mac.id);
    } finally {
      setSaving(null);
    }
  };

  if (!view || view.macs.length === 0) return null;
  return (
    <SettingsGroup label={t("settings.group.macs")} testId="your-macs">
      <SettingsRows>
        {view.macs.map((mac) => (
          <SettingRow
            key={mac.id}
            title={mac.name}
            subtitle={
              <>
                {t(mac.online ? "settings.mac.hint" : "settings.mac.offline")}
                {mac.online && screens.has(mac.id) && (
                  <button
                    type="button"
                    data-mac-screen={mac.id}
                    aria-label={t("settings.mac.screenLabel", { name: mac.name })}
                    disabled={opening !== null}
                    onClick={() => void openScreen(mac)}
                    className="mt-2 flex w-fit items-center gap-1.5 rounded-full bg-control px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-control-hover disabled:cursor-wait disabled:opacity-45"
                  >
                    <Monitor size={14} aria-hidden="true" />
                    {t("settings.mac.screen")}
                  </button>
                )}
              </>
            }
            message={
              (failed === mac.id && <span role="alert" className="text-danger">{t("settings.mac.error")}</span>)
              || (screenProblem?.id === mac.id && <span role="alert" className="text-danger">{screenProblem.words}</span>)
            }
          >
            <div role="radiogroup" aria-label={t("settings.mac.choice", { name: mac.name })} data-mac-access={mac.mode} className="inline-flex shrink-0 rounded-full bg-inset p-1">
              {MAC_CHOICES.map((choice) => (
                <button
                  key={choice.mode}
                  type="button"
                  role="radio"
                  aria-checked={mac.mode === choice.mode}
                  data-mac-choice={choice.mode}
                  disabled={saving !== null}
                  onClick={() => void choose(mac, choice.mode)}
                  className={cn(
                    "rounded-full px-3 py-1 text-[13px] font-medium transition-colors disabled:cursor-not-allowed",
                    mac.mode === choice.mode ? "bg-raised text-ink shadow-sm" : "text-ink-secondary enabled:hover:text-ink",
                  )}
                >
                  {t(choice.label)}
                </button>
              ))}
            </div>
          </SettingRow>
        ))}
      </SettingsRows>
    </SettingsGroup>
  );
}
