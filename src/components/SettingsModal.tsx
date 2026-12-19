import { useEffect, useRef, useState, type ComponentType } from "react";
import { ChartColumn, Coins, KeyRound, Monitor, SlidersHorizontal, X } from "lucide-react";
import { useStore, type AppSettingsSection, type ConfigStatus } from "@/state/store";
import { analyticsEnabled, setAnalyticsEnabled } from "@/lib/analytics";
import { analyticsConfigured } from "@/lib/laterdog-analytics";
import { checklistHost, COMPUTER_PERMISSIONS, type DesktopPermission } from "@/lib/desktop-permissions";
import { useDesktopPermissions } from "@/lib/use-desktop-permissions";
import { localeChoices } from "@/locales";
import { activeLocale, t } from "@/lib/i18n";
import { useUpdaterState } from "@/lib/updater";
import { openExternalLink } from "@/lib/app-links";
import { brand } from "../lib/brand";
import { ReleaseCheckRow, releaseChecksOff, releaseOffer } from "./ReleaseCheck";
import { updateReceiptLine } from "./UpdateButton";
import { AboutMeSettings } from "./AboutMeSettings";
import { AccountsPanel, AccountsRefresh } from "./AccountsPanel";
import { SavedApiKeys, savedKeyEngines } from "./SavedApiKeys";
import { HelpRows } from "./SettingsHelp";
import { CloudComputerRows } from "./CloudComputerRows";
import { CloudAccountSettings, cloudAccountShown } from "./CloudAccountSettings";
import { ThisComputerRow } from "./ComputerSettings";
import { MachinesPanel } from "./MachinesPanel";
import { PermissionChecklist } from "./PermissionChecklist";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";
import { CloudLending } from "./CloudLending";
import { AutoReviewRow } from "./AutoReviewSettings";
import { AskFirstGroup } from "./AskFirstSettings";
import { DogsWhenNamedRow } from "./DogsWhenNamedSettings";
import { DefaultModelRow } from "./DefaultModelSettings";
import { CallButtonRow } from "./CallButtonSettings";
import { MacAccessGroup } from "./MacAccessGroup";
import { MacInternetGroup } from "./MacInternetGroup";
import { FullAccessAllGroup } from "./FullAccessAllGroup";
import { RecentlyDeletedGroup } from "./RecentlyDeletedGroup";
import { PhoneGroup } from "./PhoneGroup";
import { DevicesGroup } from "./DevicesGroup";
import { cloudLendingBridge } from "@/lib/cloud-plan-summary";
import { shortcutLabel } from "./ShortcutHint";
import { UsageSection } from "./UsageSection";
import { VaultSettings } from "./VaultSettings";
import { OwnerDashboard } from "./OwnerDashboard";
import { useIncludedUsage } from "@/lib/included-usage";
import { ThemeRow } from "./ThemeRow";
import { DictationLanguageRow } from "./DictationLanguageRow";
import { TimeZoneRow } from "./TimeZoneRow";
import { cn } from "@/lib/cn";
import { glassPopupFrameStyle } from "@/lib/glass-popup";
import { setNotificationSounds, useNotificationSounds } from "@/lib/notification-preferences";
import { effectiveLanguage, setLanguageChoice, useLanguageChoice } from "@/lib/language-preference";

export const SETTINGS_PAGES: ReadonlyArray<{ id: AppSettingsSection; labelKey: "settings.section.general" | "settings.section.computer" | "settings.section.vault" | "settings.section.usage" | "settings.section.dashboard"; icon: ComponentType<{ size?: number; className?: string }>; ownerOnly?: boolean }> = [
  { id: "general", labelKey: "settings.section.general", icon: SlidersHorizontal },
  { id: "computer", labelKey: "settings.section.computer", icon: Monitor },
  { id: "vault", labelKey: "settings.section.vault", icon: KeyRound },
  { id: "usage", labelKey: "settings.section.usage", icon: Coins },
  { id: "dashboard", labelKey: "settings.section.dashboard", icon: ChartColumn, ownerOnly: true },
];

function NameRow() {
  const { state, dispatch } = useStore();
  const [name, setName] = useState(state.config?.profile?.name ?? "");
  useEffect(() => {
    setName(state.config?.profile?.name ?? "");
  }, [state.config?.profile?.name]);

  const save = () => {
    const email = state.config?.profile?.email ?? "";
    void fetch("/api/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: { name: name.trim(), email } }),
    })
      .then((r) => { if (!r.ok) throw new Error("Profile save failed"); return r.json(); })
      .then((config: ConfigStatus) => {
        if (config.profile) dispatch({ type: "profileSaved", profile: { name: config.profile.name, email: config.profile.email } });
      })
      .catch(() => {});
  };

  return (
    <SettingRow title={t("settings.profile.name")} subtitle={t("settings.profile.subtitle")}>
      <input
        aria-label={t("settings.profile.name")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={save}
        placeholder={t("settings.profile.name")}
        className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
      />
    </SettingRow>
  );
}

export function UpdatesRow() {
  const s = useUpdaterState();
  const updater = window.laterdog?.updater;
  if (!s || !updater) return null;
  const statusLabel =
    s.status === "checking"
      ? t("settings.updates.checking")
      : s.status === "downloading"
        ? s.percent == null
          ? t("settings.updates.startingDownload")
          : t("settings.updates.downloading", { percent: Math.round(s.percent) })
        : s.status === "preparing"
          ? t("settings.updates.preparing")
          : s.status === "downloaded"
            ? s.installMode === "handoff"
              ? t("settings.updates.readyInstall", { app: brand().name, version: s.version ?? "" })
              : t("settings.updates.ready", { app: brand().name, version: s.version ?? "" })
            : s.status === "installing"
              ? s.message ||
                (s.installMode === "handoff"
                  ? t("settings.updates.openingTerminal")
                  : t("settings.updates.restarting"))
              : s.status === "handed-off"
                ? t("settings.updates.handedOff")
                : s.status === "error"
                  ? t("settings.updates.failed", { message: s.message ?? t("settings.updates.unknownError") })
                  : updateReceiptLine(s) ?? t("settings.updates.latest");
  const release = releaseOffer(s);
  const checksOff = releaseChecksOff(s);
  const label = release
    ? t("releaseCheck.available", { app: brand().name, version: release.version })
    : checksOff ? t("releaseCheck.off") : statusLabel;
  return (
    <SettingRow title={t("settings.updates.title")} subtitle={label}>
      <button
        onClick={() => {
          if (release) return void openExternalLink(release.url);
          if (s.status === "downloaded") return void updater.install(s.version);
          void updater.check();
        }}
        disabled={
          checksOff || s.status === "checking" || s.status === "downloading" || s.status === "preparing" ||
          s.status === "installing" || s.retryable === false
        }
        className="rounded-full bg-control px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-control-hover disabled:opacity-45"
      >
        {release ? t("releaseCheck.download") : s.retryable === false
          ? t("settings.updates.quitReopen")
          : s.status === "downloaded"
            ? s.installMode === "handoff"
              ? t("settings.updates.install")
              : t("settings.updates.restart")
            : s.status === "preparing"
              ? t("settings.updates.preparingShort")
              : s.status === "installing"
                ? s.installMode === "handoff"
                  ? t("settings.updates.opening")
                  : t("settings.updates.restartingShort")
                : t("settings.updates.check")}
      </button>
    </SettingRow>
  );
}

function AnalyticsRow() {
  const [on, setOn] = useState(analyticsEnabled);
  if (!analyticsConfigured()) return null;
  return (
    <SettingRow title={t("settings.analytics.title")} subtitle={t("settings.analytics.subtitle")}>
      <Switch
        checked={on}
        aria-label={t("settings.analytics.aria")}
        onClick={() => {
          const next = !on;
          setAnalyticsEnabled(next);
          setOn(next);
        }}
      />
    </SettingRow>
  );
}

function LanguageRow() {
  const { state } = useStore();
  const current = effectiveLanguage(useLanguageChoice(), state.config?.language);

  return (
    <SettingRow
      title={t("settings.language.title")}
      subtitle={activeLocale() === "en" ? undefined : t("settings.language.hint")}
    >
      <select
        value={current}
        aria-label={t("settings.language.aria")}
        onChange={(event) => setLanguageChoice(event.target.value)}
        className="min-h-8 w-full max-w-[240px] rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-[13px] text-ink focus:border-focus disabled:cursor-wait disabled:opacity-50"
      >
        <option value="">{t("settings.language.system")}</option>
        {localeChoices.map(({ code, label }) => (
          <option key={code} value={code}>
            {label}
          </option>
        ))}
      </select>
    </SettingRow>
  );
}

function NotificationSoundsRow() {
  const enabled = useNotificationSounds();
  return (
    <SettingRow title={t("settings.notificationSounds.title")} subtitle={t("settings.notificationSounds.hint")}>
      <Switch
        checked={enabled}
        aria-label={t("settings.notificationSounds.play")}
        onClick={() => setNotificationSounds(!enabled)}
      />
    </SettingRow>
  );
}

function MacPermissions({ permissions, intro }: { permissions: readonly DesktopPermission[]; intro?: string }) {
  const host = "mac" as const;
  const { checklist, busy, request, openSettings } = useDesktopPermissions();
  const relaunch = typeof window.laterdog?.relaunch === "function"
    ? () => void window.laterdog?.relaunch?.().catch(() => {})
    : undefined;
  return (
    <SettingsRows data-mac-permissions={permissions.join(" ")}>
      {intro && <p className="pt-3 text-[12px] leading-relaxed text-ink-secondary">{intro}</p>}
      <PermissionChecklist
        host={host}
        checklist={checklist}
        busy={busy}
        onRequest={request}
        onOpenSettings={openSettings}
        onRelaunch={relaunch}
        permissions={permissions}
      />
    </SettingsRows>
  );
}

function GeneralPage({ mac }: { mac: boolean }) {
  const { state } = useStore();
  const keyed = savedKeyEngines(state.instances);
  const analytics = analyticsConfigured();
  return (
    <>
      {cloudAccountShown() && (
        <SettingsGroup label={t("settings.section.cloudAccount")} testId="later-dog-cloud">
          <SettingsRows>
            <CloudAccountSettings />
          </SettingsRows>
        </SettingsGroup>
      )}
      <SettingsGroup label={t("settings.group.accounts")} testId="accounts" action={<AccountsRefresh />}>
        <AccountsPanel />
      </SettingsGroup>
      {keyed.length > 0 && (
        <SettingsGroup label={t("settings.group.apiKeys")} testId="api-keys">
          <SavedApiKeys instances={keyed} />
        </SettingsGroup>
      )}
      <SettingsGroup label={t("settings.profile.title")} testId="profile">
        <SettingsRows>
          <NameRow />
          <div className="border-t border-hairline/40 py-4">
            <AboutMeSettings />
          </div>
        </SettingsRows>
      </SettingsGroup>
      <SettingsGroup label={t("settings.group.dogs")} testId="dogs">
        <SettingsRows>
          <DefaultModelRow />
          <AutoReviewRow />
          <DogsWhenNamedRow />
        </SettingsRows>
      </SettingsGroup>
      <AskFirstGroup />
      <SettingsGroup label={t("settings.section.appearance")} testId="appearance">
        <SettingsRows>
          <ThemeRow />
          <LanguageRow />
          <DictationLanguageRow />
          <TimeZoneRow />
          <NotificationSoundsRow />
          <CallButtonRow />
        </SettingsRows>
      </SettingsGroup>
      {(mac || analytics) && (
        <SettingsGroup label={t("settings.group.system")} testId="system">
          {mac && <MacPermissions permissions={["microphone"]} />}
          {analytics && (
            <SettingsRows>
              <AnalyticsRow />
            </SettingsRows>
          )}
        </SettingsGroup>
      )}
      <SettingsGroup label={t("settings.group.help")} testId="help">
        <SettingsRows>
          <HelpRows />
          <UpdatesRow />
          <ReleaseCheckRow />
        </SettingsRows>
      </SettingsGroup>
    </>
  );
}

function ComputerPage({ mac }: { mac: boolean }) {
  const { state } = useStore();
  const desktop = Boolean(window.laterdog);
  const lending = cloudLendingBridge();
  return (
    <>
      {state.config?.cloudHome === true && <FullAccessAllGroup />}
      <RecentlyDeletedGroup />
      {state.config?.cloudHome === true && <MacAccessGroup />}
      {state.config?.cloudHome === true && <MacInternetGroup />}
      {state.config?.cloudHome === true && <PhoneGroup />}
      <DevicesGroup />
      {desktop && (
        <SettingsGroup label={t("settings.group.yourComputer")} testId="your-computer">
          <SettingsRows>
            <ThisComputerRow />
            {lending && <CloudLending bridge={lending} />}
          </SettingsRows>
          {mac && <MacPermissions permissions={COMPUTER_PERMISSIONS} intro={t("settings.computer.macIntro", { app: brand().name })} />}
        </SettingsGroup>
      )}
      <SettingsGroup label={t("vm.cloud.title")} testId="cloud-computers">
        <CloudComputerRows />
      </SettingsGroup>
      {state.config?.cloudHome === true && (
        <SettingsGroup label={t("machines.group")} testId="task-machines">
          <MachinesPanel />
        </SettingsGroup>
      )}
    </>
  );
}

export function SettingsModal() {
  const { state, dispatch } = useStore();
  const owner = useIncludedUsage().usage?.owner === true;
  const pages = SETTINGS_PAGES.filter((page) => !page.ownerOnly || owner);
  const section: AppSettingsSection = pages.some((page) => page.id === state.appSettingsSection) ? state.appSettingsSection : "general";
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mac = checklistHost(window.laterdog) === "mac";

  const asked = state.appSettingsSection;
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    const help = asked === "updates" ? box.querySelector<HTMLElement>("[data-settings-group=help]") : null;
    if (help) help.scrollIntoView({ block: "start" });
    else box.scrollTop = 0;
  }, [section, asked]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (dialog && [...dialog.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')]
        .some(child => child.getClientRects().length))) return;
      if ([...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')]
        .some(other => other !== dialog && !other.contains(dialog) && other.getClientRects().length)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dispatch({ type: "toggleAppSettings", open: false });
        return;
      }
      if (event.key !== "Tab" || !dialog) return;

      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.checkVisibility());
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
  }, [dispatch]);

  const openSection = (id: AppSettingsSection) => dispatch({ type: "toggleAppSettings", open: true, section: id });
  const current = pages.find((page) => page.id === section) ?? pages[0]!;

  return (
    <div
      className="glass-popup-frame"
      style={glassPopupFrameStyle()}
      onMouseDown={(e) => e.target === e.currentTarget && dispatch({ type: "toggleAppSettings", open: false })}
    >
      <div aria-hidden="true" className="glass-scrim pointer-events-none absolute inset-0" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-settings-title"
        tabIndex={-1}
        className="glass-surface glass-popup animate-sheet-in relative flex overflow-hidden rounded-sheet outline-none"
      >
        <span id="app-settings-title" className="sr-only">{t("settings.title")}</span>
        <nav className="glass-rail hidden min-h-0 w-[200px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-hairline/30 p-3 sm:flex">
          <div className="shrink-0 px-2 py-3 text-[15px] font-semibold text-ink">
            {t("settings.title")}
          </div>
          <div className="flex flex-col gap-0.5 pb-2">
            {pages.map(({ id, labelKey, icon: Icon }) => (
              <button
                key={id}
                data-settings-page={id}
                onClick={() => openSection(id)}
                aria-current={section === id ? "page" : undefined}
                className={cn(
                  "flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors motion-reduce:transition-none",
                  section === id ? "bg-control text-ink" : "text-ink-secondary hover:bg-control/50 hover:text-ink",
                )}
              >
                <Icon size={15} className="shrink-0" />
                {t(labelKey)}
              </button>
            ))}
          </div>
        </nav>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline/30 px-3 py-3 sm:px-5">
            <select
              aria-label={t("settings.title")}
              value={section}
              onChange={(event) => openSection(event.target.value as AppSettingsSection)}
              className="min-w-0 rounded-lg bg-control px-3 py-2 text-[14px] text-ink sm:hidden"
            >
              {pages.map(({ id, labelKey }) => (
                <option key={id} value={id}>{t(labelKey)}</option>
              ))}
            </select>
            <span className="hidden text-[15px] font-semibold text-ink sm:block">
              {t(current.labelKey)}
            </span>
            <button
              onClick={() => dispatch({ type: "toggleAppSettings", open: false })}
              aria-label={t("settings.close")}
              title={`${t("settings.close")} (${shortcutLabel("close-panel")})`}
              className="ui-icon-button shrink-0"
            >
              <X size={18} />
            </button>
          </div>
          <div ref={scrollRef} data-settings-content={section} className="flex flex-1 flex-col gap-6 overflow-y-auto px-3 py-4 sm:px-5 sm:pb-5">
            {section === "general" && <GeneralPage mac={mac} />}
            {section === "computer" && <ComputerPage mac={mac} />}
            {section === "vault" && <VaultSettings />}
            {section === "usage" && <UsageSection />}
            {section === "dashboard" && <OwnerDashboard />}
          </div>
        </div>
      </div>
    </div>
  );
}
