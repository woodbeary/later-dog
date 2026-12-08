import type { WireMessage } from "../../shared/wire";

type NeedsYouStatus = NonNullable<WireMessage["needsYou"]>["status"];

export function needsYouWordsKey(status: NeedsYouStatus) {
  if (status === "waiting") return "chat.needsYou.proxy" as const;
  return status === "answered" ? "chat.needsYou.answered" as const : "chat.needsYou.closed" as const;
}
