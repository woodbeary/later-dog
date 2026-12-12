import { useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { egressLine, type EgressView } from "@/lib/egress";
import { t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

export function MacInternetGroup() {
  return useOwnerOrAdmin() === true ? <MacInternetSwitch /> : null;
}

function MacInternetSwitch() {
  const [view, setView] = useState<EgressView | null>(null);
  const [asking, setAsking] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const alive = useRef(false);
  const heard = useRef(0);

  useEffect(() => {
    alive.current = true;
    const hear = (next: EgressView) => {
      if (!alive.current) return;
      heard.current += 1;
      setView(next);
      setFailed(false);
    };
    const load = () => {
      const before = heard.current;
      void api<EgressView>("/api/egress", { timeoutMs: 5_000 })
        .then((next) => { if (heard.current === before) hear(next); })
        .catch(() => {});
    };
    load();
    const stop = listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "egress") hear(frame.egress); },
      onMissedFrames: load,
    });
    return () => {
      alive.current = false;
      stop();
    };
  }, []);

  const toggle = async () => {
    if (!view || asking !== null) return;
    const next = !view.on;
    setAsking(next);
    setFailed(false);
    try {
      const saved = await api<EgressView>("/api/egress", { method: "PUT", body: JSON.stringify({ on: next }) });
      if (alive.current) {
        heard.current += 1;
        setView(saved);
      }
    } catch {
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setAsking(null);
    }
  };

  if (!view) return null;
  const on = asking ?? view.on;
  return (
    <SettingsGroup label={t("settings.group.egress")} testId="mac-internet">
      <SettingsRows>
        <SettingRow
          title={t("settings.egress.title")}
          subtitle={t("settings.egress.explain")}
          message={<>
            <p role="status" data-egress-via={view.via} data-egress-why={view.on && view.via === "cloud" ? view.why ?? "" : undefined}
              className={view.via === "mac" ? "text-[13px] text-ink" : "text-[13px] text-ink-secondary"}>
              {egressLine(view)}
            </p>
            {failed && <p role="alert" className="mt-1 text-danger">{t("settings.egress.failed")}</p>}
            {view.on && <p data-egress-limits className="mt-2 leading-relaxed text-ink-secondary">{view.limits}</p>}
          </>}
        >
          <Switch checked={on} disabled={asking !== null} aria-label={t("settings.egress.title")} data-mac-internet={on ? "on" : "off"} onClick={() => void toggle()} />
        </SettingRow>
      </SettingsRows>
    </SettingsGroup>
  );
}
