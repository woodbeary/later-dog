const { desktopViewerUrl } = require("./desktop-viewer.cjs");

const SCREEN_LINK_PATH = /^\/api\/computer-screens\/desktop\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/\d{1,12}\.[A-Za-z0-9_-]{43}\/$/;
const BOX_LINK_PATH = /^\/api\/box-screens\/desktop\/([\w-]{1,64})\/\d{1,12}\.[A-Za-z0-9_-]{43}\/$/;
const NOT_A_SCREEN = "This is not a screen link from later.dog";

function macScreenViewerTarget(rawUrl, pageUrl) {
  const url = desktopViewerUrl(rawUrl);
  let page;
  try {
    page = new URL(pageUrl);
  } catch {
    throw new Error("This window can't open a Mac's screen");
  }
  if (url.origin !== page.origin) throw new Error("A Mac's screen opens only from the later.dog Cloud it is lent to");
  if (url.pathname !== "/desktop-viewer" || url.search) throw new Error(NOT_A_SCREEN);
  const params = new URLSearchParams(url.hash.slice(1));
  const screen = params.get("screen") ?? "";
  const mac = SCREEN_LINK_PATH.exec(screen);
  const dog = mac ? null : BOX_LINK_PATH.exec(screen);
  if ((!mac && !dog) || params.has("target")) throw new Error(NOT_A_SCREEN);
  return { url: url.toString(), contextId: mac ? `mac-screen:${mac[1]}` : dog[1] };
}

module.exports = { macScreenViewerTarget };
