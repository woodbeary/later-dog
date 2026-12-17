import { anyDraftAttachmentPending } from "./drafts";
import { isLiveCallRunning, liveMedia } from "./live-call-media";
import { reloadsHeld } from "./reload-guard";
import { speaker } from "./tts";

export function reloadWouldCut(): boolean {
  return reloadsHeld() || anyDraftAttachmentPending() || speaker.voiceInUse || isLiveCallRunning(liveMedia().phase);
}
