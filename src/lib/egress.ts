import type { EgressView, EgressWhy } from "../../shared/egress";
import type { LocaleKey } from "@/locales";
import { t } from "./i18n";

export type { EgressView, EgressWhy };

const WHY: Readonly<Record<Exclude<EgressWhy, "off">, LocaleKey>> = {
  "no-mac": "settings.egress.why.noMac",
  "mac-offline": "settings.egress.why.offline",
  "mac-needs-update": "settings.egress.why.update",
  "mac-never": "settings.egress.why.never",
};

export function egressWhyKey(why: string | undefined): LocaleKey | null {
  return why && Object.hasOwn(WHY, why) ? WHY[why as keyof typeof WHY] : null;
}

export function egressWhyWords(view: EgressView): string | null {
  if (!view.on || view.via !== "cloud") return null;
  const key = egressWhyKey(view.why);
  return key ? t(key, { name: view.mac?.name || t("settings.egress.yourMac"), setting: t("lending.title") }) : null;
}

export function egressLine(view: EgressView): string {
  if (!view.on) return t("settings.egress.off");
  if (view.via === "mac") return t("settings.egress.mac", { name: view.mac?.name || t("settings.egress.yourMac") });
  const why = egressWhyWords(view);
  return why ? t("settings.egress.cloudWhy", { why }) : t("settings.egress.cloud");
}
