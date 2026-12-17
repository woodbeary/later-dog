import { anyDraftAttachmentPending } from "./drafts";
import { isLiveCallRunning, liveMedia } from "./live-call-media";
import { reloadsHeld } from "./reload-guard";
import { speaker } from "./tts";
import { browserPlatform, createWindowRefresh, type WindowRefresh } from "./window-refresh";

export function reloadWouldCut(): boolean {
  return reloadsHeld() || anyDraftAttachmentPending() || speaker.voiceInUse || isLiveCallRunning(liveMedia().phase);
}

let own: WindowRefresh | null | undefined;

export function windowRefresh(): WindowRefresh | null {
  if (own !== undefined) return own;
  own = typeof window === "undefined" || typeof document === "undefined" ? null : createWindowRefresh(browserPlatform(window, document, reloadWouldCut));
  return own;
}
