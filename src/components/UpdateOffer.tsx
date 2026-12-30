import { useSyncExternalStore } from "react";

import { homeUpdate, type HomeUpdateStore } from "@/lib/home-update";
import { t } from "@/lib/i18n";
import { useUpdaterState } from "@/lib/updater";
import { brand } from "../lib/brand";
import { HomeUpdatePill, type AlongsideUpdate } from "./HomeUpdatePill";
import { UpdatePill, restartWarning, updateButtonPhase } from "./UpdateButton";

export function UpdateOffer({ compact = false, store = homeUpdate }: { compact?: boolean; store?: HomeUpdateStore }) {
  const home = useSyncExternalStore(store.subscribe, store.state, store.state);
  const app = useUpdaterState();
  const updater = window.laterdog?.updater;
  if (!home.waiting) return <UpdatePill compact={compact} />;
  let alongside: AlongsideUpdate | undefined;
  const phase = app ? updateButtonPhase(app) : null;
  if (app && updater && (phase === "downloaded" || phase === "installing") && app.installMode !== "handoff") {
    const name = brand().name;
    alongside = {
      title: t("homeUpdate.titleBoth", { app: name }),
      line: t("homeUpdate.alsoApp", { app: name }),
      warning: restartWarning(app, []),
      install: () => void updater.install(app.version).catch(() => undefined),
    };
  }
  return <HomeUpdatePill compact={compact} store={store} alongside={alongside} />;
}
