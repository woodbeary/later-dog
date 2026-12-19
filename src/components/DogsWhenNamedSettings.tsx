import { useState } from "react";

import { t } from "@/lib/i18n";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { SettingRow, Switch } from "./SettingsPrimitives";

export function DogsWhenNamedRow() {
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
    <SettingRow
      title={t("dogsWhenNamed.switch")}
      subtitle={t("dogsWhenNamed.hint")}
      message={failed && <span role="alert" className="text-danger">{t("dogsWhenNamed.saveFailed")}</span>}
    >
      <Switch checked={on} aria-label={t("dogsWhenNamed.switch")} data-dogs-when-named={on ? "on" : "off"} onClick={() => void set(!on)} />
    </SettingRow>
  );
}
