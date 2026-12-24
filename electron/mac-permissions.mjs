
export const DESKTOP_PERMISSIONS = Object.freeze(["microphone", "accessibility", "screen"]);

const UNAVAILABLE = Object.freeze({ microphone: "unavailable", accessibility: "unavailable", screen: "unavailable" });

export function permissionStatus(raw) {
  switch (raw) {
    case "granted":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    case "not-determined":
      return "notDetermined";
    default:
      return "unavailable";
  }
}

function mediaStatus(systemPreferences, mediaType) {
  try {
    return permissionStatus(systemPreferences?.getMediaAccessStatus?.(mediaType));
  } catch {
    return "unavailable";
  }
}

export function accessibilityStatus(systemPreferences) {
  try {
    if (typeof systemPreferences?.isTrustedAccessibilityClient !== "function") return "unavailable";
    return systemPreferences.isTrustedAccessibilityClient(false) === true ? "granted" : "denied";
  } catch {
    return "unavailable";
  }
}

export function directCaptureStatus(screen, directCapture) {
  if (!directCapture?.needed) return "granted";
  if (screen !== "granted") return "notDetermined";
  return directCapture.verified() ? "granted" : "notDetermined";
}

export function permissionChecklist({ platform, systemPreferences, everGrantedSpeech, directCapture }) {
  if (platform !== "darwin") return { ...UNAVAILABLE };
  const microphone = mediaStatus(systemPreferences, "microphone");
  const accessibility = accessibilityStatus(systemPreferences);
  const screen = mediaStatus(systemPreferences, "screen");
  return {
    microphone: microphone === "granted" || everGrantedSpeech === true ? "granted" : microphone,
    accessibility,
    screen,
    ...(directCapture?.needed ? { directCapture: directCaptureStatus(screen, directCapture) } : {}),
  };
}

export async function requestPermission(permission, host) {
  if (!DESKTOP_PERMISSIONS.includes(permission)) throw new Error("Unknown permission");
  if (host.platform !== "darwin") return { ...UNAVAILABLE };
  const { systemPreferences, desktopCapturer } = host;
  try {
    if (permission === "microphone") await systemPreferences.askForMediaAccess("microphone");
    else if (permission === "accessibility") systemPreferences.isTrustedAccessibilityClient(true);
    else {
      await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } });
      if (host.directCapture?.needed && mediaStatus(systemPreferences, "screen") === "granted") await host.directCapture.verify();
    }
  } catch {}
  return permissionChecklist(host);
}
