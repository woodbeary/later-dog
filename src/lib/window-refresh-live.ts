import { api } from "./api";
import { appVersion } from "./app-links";
import { DIAGNOSTICS_REPORT_PATH } from "./desktop-errors";
import { anyDraftAttachmentPending } from "./drafts";
import { isLiveCallRunning, liveMedia } from "./live-call-media";
import { reloadsHeld } from "./reload-guard";
import { speaker } from "./tts";
import type { WindowArrival } from "./window-refresh";

export const WINDOW_REFRESHED_KIND = "window.refreshed";

export interface WindowRefreshedReport {
  source: "desktop";
  kind: typeof WINDOW_REFRESHED_KIND;
  app: string;
  note: string;
  fields: Record<string, string | number | boolean>;
}

export function reloadWouldCut(): boolean {
  return reloadsHeld() || anyDraftAttachmentPending() || speaker.voiceInUse || isLiveCallRunning(liveMedia().phase);
}

export function refreshedReport(arrival: WindowArrival, app = appVersion(), inApp = typeof window !== "undefined" && Boolean(window.laterdog)): WindowRefreshedReport {
  return {
    source: "desktop",
    kind: WINDOW_REFRESHED_KIND,
    app: app.slice(0, 80),
    note: arrival.reached ? "an open window reloaded itself onto newer window code" : "an open window reloaded itself and still runs older window code",
    fields: {
      from: arrival.from.slice(-160),
      to: arrival.to.slice(-160),
      why: arrival.why,
      waitedSeconds: Math.round(arrival.waitedMs / 1000),
      reached: arrival.reached,
      shell: inApp ? "app" : "browser",
    },
  };
}

export function reportRefreshed(arrival: WindowArrival): void {
  void api(DIAGNOSTICS_REPORT_PATH, { method: "POST", body: JSON.stringify(refreshedReport(arrival)), timeoutMs: 10_000, rideWake: false }).catch(() => {});
}
