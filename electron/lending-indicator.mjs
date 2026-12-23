const LINGER_MS = 8000;
export const LENDING_TRAY_GUID = "7b0d5a1e-3c42-4f9a-9d86-2f1c6b8e4a53";

export function createLendingIndicator({
  Tray, Menu, nativeImage, iconPath, onStop, onOpen, onShare, onShow, onQuit,
  device = "computer", pinned = false, lingerMs = LINGER_MS,
}) {
  let tray = null;
  let hide = null;
  let doing = null;
  let using = false;
  let connected = true;
  let sendingPictures = false;
  let screen = null;
  let drawn = null;
  const live = () => Boolean(tray) && !tray.isDestroyed();
  const draw = () => {
    if (!live()) return;
    const viewers = screen?.viewers ?? [];
    const person = viewers.some(viewer => viewer.controlling) ? "Controlled" : viewers.length ? "Watched" : "";
    const title = [person, using ? doing?.name ?? "In use" : ""].filter(Boolean).join(" \u00b7 ") || (sendingPictures ? "Live picture" : "");
    const lines = viewers.map(viewer => `${viewer.by} is ${viewer.controlling ? "controlling" : "watching"} this ${device}`);
    if (using) lines.push(doing ? `${doing.name} \u00b7 ${doing.step}` : `My Cloud is using this ${device}`);
    if (sendingPictures) lines.push(`My Cloud is getting a live picture of this ${device}'s screen`);
    if (!lines.length) lines.push(connected ? `No one is watching or using this ${device}` : "Not connected to My Cloud");
    if (screen && !screen.shared) lines.push("Screen sharing is off");
    const actions = [
      screen && { label: screen.shared ? "Stop screen sharing" : "Allow screen sharing", click: () => onShare(!screen.shared) },
      { label: `Turn off for this ${device}`, click: () => onStop() },
      pinned && { type: "separator" },
      pinned && { label: "Open later.dog", click: () => onShow() },
      { label: "later.dog Cloud settings\u2026", click: () => onOpen() },
      pinned && { label: "Quit later.dog", click: () => onQuit() },
    ].filter(Boolean);
    const showing = JSON.stringify([title, lines, actions.map(item => item.label)]);
    if (showing === drawn) return;
    drawn = showing;
    tray.setToolTip(`later.dog: ${lines.join(". ")}`);
    tray.setTitle?.(title);
    tray.setContextMenu(Menu.buildFromTemplate([...lines.map(label => ({ label, enabled: false })), { type: "separator" }, ...actions]));
  };
  const drop = () => {
    drawn = null;
    if (live()) tray.destroy();
    tray = null;
  };
  const remove = () => {
    clearTimeout(hide);
    hide = null;
    doing = null;
    using = false;
    sendingPictures = false;
    drop();
  };
  const show = () => {
    if (!pinned && !using) { drop(); return; }
    if (!live()) {
      const image = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
      tray = pinned ? new Tray(image, LENDING_TRAY_GUID) : new Tray(image);
      tray.on("click", () => tray?.popUpContextMenu?.());
    }
    draw();
  };
  return {
    update(next) {
      if (!next.lending) { remove(); return; }
      connected = next.connected !== false;
      sendingPictures = next.sendingPictures === true;
      screen = next.screen ?? null;
      if (next.busy) {
        clearTimeout(hide);
        hide = null;
        using = true;
      } else if (using && !hide) {
        hide = setTimeout(() => {
          hide = null;
          using = false;
          doing = null;
          show();
        }, lingerMs);
        hide.unref?.();
      }
      show();
    },
    describe(state) {
      const next = state && typeof state.name === "string" && typeof state.step === "string" ? { name: state.name, step: state.step } : null;
      if (next?.name === doing?.name && next?.step === doing?.step) return;
      doing = next;
      draw();
    },
    destroy: remove,
  };
}
