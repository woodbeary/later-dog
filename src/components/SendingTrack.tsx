import { useState } from "react";
import { PROGRESS_AFTER_MS } from "@/lib/outbox";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";

const SEND_ROW = "mt-1 flex h-4 items-center text-[11px] leading-4 text-ink-tertiary";

export function SendingTrack({ at, held = false, holdsRow = false }: { at: number; held?: boolean; holdsRow?: boolean }) {
  const [wait] = useState(() => Math.max(0, PROGRESS_AFTER_MS - (Date.now() - at)));
  if (held) {
    return <div data-send-held role="status" className={cn(holdsRow ? SEND_ROW : "mt-1 text-[11px] text-ink-tertiary", "pr-1")}>{t("chat.queued.waiting")}</div>;
  }
  const track = (
    <div
      data-sending-track
      role="status"
      aria-label={t("chat.sending")}
      className={cn("sending-track h-[2px] w-12 overflow-hidden rounded-full bg-ink-tertiary/25", !holdsRow && "mt-1")}
      style={{ animationDelay: `${wait}ms` }}
    >
      <div className="sending-track-bar h-full w-1/3 rounded-full bg-ink-tertiary" />
    </div>
  );
  return holdsRow ? <div data-send-row className={SEND_ROW}>{track}</div> : track;
}

export function ReadReceipt({ readAt, working, name }: { readAt?: number; working: boolean; name: string }) {
  const read = readAt !== undefined;
  if (!read && !working) return null;
  return (
    <div
      data-receipt={read ? "read" : "sent"}
      role="status"
      title={t(read ? "chat.receipt.readHint" : "chat.receipt.sentHint", { name })}
      className={cn(SEND_ROW, "pr-1")}
    >
      {t(read ? "chat.receipt.read" : "chat.receipt.sent")}
    </div>
  );
}
