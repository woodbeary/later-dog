import { useState } from "react";

import { t } from "@/lib/i18n";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

export function DogsWhenNamedGroup() {
  const { state, dispatch } = useStore();
  const on = state.config?.profile?.dogsWhenNamed === true;
  const [failed, setFailed] = useState(false);

  const set = async (next: boolean) => {
    setFailed(false);
    try {
      const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ profile: { dogsWhenNamed: next } }), timeoutMs: 10_000 });
      dispatch({ type: "profileSaved", profile: { dogsWhenNamed: config.profile?.dogsWhenNamed === true } });
    } catch {
      setFailed(true);
    }
  };

  return (
    <SettingsGroup label={t("dogsWhenNamed.title")} testId="dogs-when-named">
      <SettingsRows>
        <div className="flex items-center justify-between gap-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[13px] text-ink">{t("dogsWhenNamed.switch")}</div>
            <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("dogsWhenNamed.hint")}</p>
          </div>
          <Switch checked={on} onClick={() => void set(!on)} aria-label={t("dogsWhenNamed.switch")} data-dogs-when-named={on ? "on" : "off"} />
        </div>
      </SettingsRows>
      {failed && <p role="alert" className="px-4 text-[12px] text-danger">{t("dogsWhenNamed.saveFailed")}</p>}
    </SettingsGroup>
  );
}
