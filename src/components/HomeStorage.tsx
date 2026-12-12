import { useRef, useState } from "react";
import type { HomeSpaceChat, HomeSpaceLevel, HomeSpaceState } from "../../shared/home-space";
import { areasToShow, cleanHomeSpace, sizeLabel, useHomeSpace } from "@/lib/home-space-view";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { SettingRow } from "./SettingsPrimitives";

const LEVEL: Record<HomeSpaceLevel, LocaleKey> = {
  room: "homeSpace.level.room",
  tight: "homeSpace.level.tight",
  full: "homeSpace.level.full",
};

type CleanNote = { kind: "freed"; bytes: number } | { kind: "running" } | { kind: "failed" };

const time = (value: number) => new Intl.DateTimeFormat(activeLocale(), { timeStyle: "short" }).format(new Date(value));

function chatLine(chat: HomeSpaceChat): string {
  const title = chat.title ?? t("homeSpace.untitledChat");
  const size = sizeLabel(chat.bytes);
  return chat.dogName ? t("homeSpace.dogChat", { title, dog: chat.dogName, size }) : t("homeSpace.chat", { title, size });
}

function details(space: HomeSpaceState): string[] {
  const lines = [t("homeSpace.reserve", { reserve: sizeLabel(space.reserve.bytes), total: sizeLabel(space.totalBytes) })];
  const areas = areasToShow(space.areas);
  if (areas.length) {
    lines.push(areas.map((area) => t("homeSpace.area", { label: area.label, used: sizeLabel(area.bytes), budget: sizeLabel(area.budgetBytes) })).join(" · "));
  } else if (space.measuredAt === null) lines.push(t("homeSpace.notMeasured"));
  if (space.topDogs.length) {
    lines.push(t("homeSpace.topDogs", { dogs: space.topDogs.map((dog) => `${dog.name ?? t("homeSpace.removedDog")} ${sizeLabel(dog.bytes)}`).join(", ") }));
  }
  if (space.topChats.length) {
    lines.push(t("homeSpace.topChats", { quota: sizeLabel(space.chatQuotaBytes), chats: space.topChats.map(chatLine).join(", ") }));
  }
  const last = space.lastUpkeep;
  if (last) {
    lines.push(last.evicted
      ? t("homeSpace.lastCleanup", { time: time(last.at), freed: sizeLabel(last.freedBytes) })
      : t("homeSpace.lastCheck", { time: time(last.at) }));
  }
  if (space.lastDay.refusals || space.lastDay.stops) {
    lines.push(t("homeSpace.lastDay", { refusals: space.lastDay.refusals, stops: space.lastDay.stops }));
  }
  return lines;
}

export function HomeStorage() {
  const { space, level, cleaning, refresh } = useHomeSpace();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<CleanNote | null>(null);
  const pending = useRef(false);
  if (!space || !level) return null;
  const clean = () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNote(null);
    void cleanHomeSpace()
      .then((answer) => setNote(answer.running || !answer.run ? { kind: "running" } : { kind: "freed", bytes: answer.run.freedBytes }))
      .catch(() => setNote({ kind: "failed" }))
      .finally(() => {
        pending.current = false;
        setBusy(false);
        refresh();
      });
  };
  const working = busy || cleaning;
  const message = note && (note.kind === "failed"
    ? <p role="alert" className="text-danger">{t("homeSpace.cleanFailed")}</p>
    : <p role="status" className="text-ink-secondary">{note.kind === "freed" ? t("homeSpace.freed", { freed: sizeLabel(note.bytes) }) : t("homeSpace.stillCleaning")}</p>);
  return (
    <div data-home-storage={level} className="border-t border-hairline/40">
      <SettingRow title={t("homeSpace.title")}
        subtitle={<>
          <span className={`block font-medium ${level === "full" ? "text-danger" : "text-ink"}`}>
            {t(LEVEL[level])} · {t("homeSpace.summary", { left: sizeLabel(space.allowanceLeft), work: sizeLabel(space.workBytes) })}
          </span>
          {details(space).map((line) => <span key={line} className="mt-0.5 block">{line}</span>)}
        </>}
        message={message || undefined}>
        <button type="button" disabled={working} className="ui-button" onClick={clean}>{t(working ? "homeSpace.cleaning" : "homeSpace.clean")}</button>
      </SettingRow>
    </div>
  );
}
