import { NOVNC_BASE, NOVNC_ENTRY, NOVNC_MODULES } from "./novnc";
import { NOTE_SHOWN_MS, VIEWER_CLIPBOARD_SOURCE } from "./viewer-clipboard";

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function pageHeaders(requestUrl: URL, nonce: string): Record<string, string> {
  const socketOrigin = `${requestUrl.protocol === "https:" ? "wss:" : "ws:"}//${requestUrl.host}`;
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": [
      "default-src 'none'",
      "frame-ancestors 'none'",
      `script-src 'self' 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "img-src 'self' data: blob:",
      `connect-src 'self' ${socketOrigin}`,
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; "),
  };
}

export const STYLE = `
  :root { color-scheme: dark; --bg: #0e1013; --glass: rgba(18, 20, 24, 0.84); --line: rgba(255, 255, 255, 0.14); --text: #eceef1; --muted: #9aa1ab; --live: #3ccf6e; --wait: #f2b33d; --stop: #ff6a5f; --accent: #3d7cf5; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); overflow: hidden; font: 13px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  #screen { position: fixed; inset: 0; }
  #bar { position: fixed; right: 12px; bottom: 12px; display: flex; gap: 8px; align-items: center; z-index: 10; max-width: calc(100vw - 24px); }
  .pill, button { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: 999px; background: var(--glass); border: 1px solid var(--line); color: inherit; font: inherit; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); }
  .pill { min-width: 0; }
  #label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .pill[data-state="live"] .dot { background: var(--live); }
  .pill[data-state="wait"] .dot { background: var(--wait); animation: pulse 1.1s ease-in-out infinite; }
  .pill[data-state="stop"] .dot { background: var(--stop); }
  button { cursor: pointer; }
  button:hover { border-color: rgba(255, 255, 255, 0.3); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); }
  button[hidden] { display: none; }
  @keyframes pulse { 50% { opacity: 0.3; } }
  @media (prefers-reduced-motion: reduce) { .pill[data-state="wait"] .dot { animation: none; } }
`;

export function viewerPage(options: { name: string; expiresAtMs: number; nonce: string }): string {
  const { name, expiresAtMs, nonce } = options;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(name)} · later.dog</title>
<style nonce="${nonce}">${STYLE}</style>
${NOVNC_MODULES.map((file) => `<link rel="modulepreload" href="${NOVNC_BASE}/${file}">`).join("\n")}
</head>
<body>
<div id="screen" role="application" aria-label="${escapeHtml(name)} desktop"></div>
<div id="bar">
  <div class="pill" id="status" data-state="wait" role="status" aria-live="polite"><span class="dot"></span><span id="label">Connecting…</span></div>
</div>
<script type="module" nonce="${nonce}">
import RFB from "${NOVNC_ENTRY}";
${VIEWER_CLIPBOARD_SOURCE}
const EXPIRES_AT = ${Math.floor(expiresAtMs)};
const screen = document.getElementById("screen");
const pill = document.getElementById("status");
const label = document.getElementById("label");
let rfb = null;
let live = false;
let failures = 0;
let finished = false;
let retry = 0;
let shownText = label.textContent;
let noteTimer = 0;

function show(state, text) {
  clearTimeout(noteTimer);
  shownText = text;
  pill.dataset.state = state;
  label.textContent = text;
}

function note(text) {
  if (finished) return;
  clearTimeout(noteTimer);
  label.textContent = text;
  noteTimer = setTimeout(() => { label.textContent = shownText; }, ${NOTE_SHOWN_MS});
}

const clipboard = createClipboardBridge({
  client: () => (live ? rfb : null),
  readText: () => navigator.clipboard.readText(),
  writeText: (text) => navigator.clipboard.writeText(text),
  focused: () => document.hasFocus(),
  note,
  later: (run, ms) => setTimeout(run, ms),
});
window.addEventListener("keydown", (event) => clipboard.keydown(event), true);
window.addEventListener("keyup", (event) => clipboard.keyup(event), true);
window.addEventListener("blur", () => clipboard.blur());

function finish(text) {
  finished = true;
  clearTimeout(retry);
  show("stop", text);
}

function socketUrl() {
  const url = new URL("websockify", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

// What the server says about this link and its computer once the connection drops.
async function linkState() {
  try {
    const response = await fetch("status", { cache: "no-store" });
    if (response.status === 403 || response.status === 404) return "ended";
    if (!response.ok) return "unknown";
    const body = await response.json();
    return body.state;
  } catch {
    return "unknown";
  }
}

function connect() {
  if (finished) return;
  if (Date.now() >= EXPIRES_AT) return finish("This link has expired. Open the desktop again from later.dog.");
  show("wait", failures ? "Reconnecting…" : "Connecting…");
  rfb = new RFB(screen, socketUrl(), { shared: true });
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.viewOnly = false;
  rfb.background = "#0e1013";
  rfb.qualityLevel = 6;
  rfb.compressionLevel = 2;
  rfb.addEventListener("connect", () => {
    failures = 0;
    live = true;
    show("live", "Live");
    rfb.focus();
  });
  rfb.addEventListener("clipboard", (event) => clipboard.heard(event.detail && event.detail.text));
  rfb.addEventListener("disconnect", async () => {
    live = false;
    rfb = null;
    if (finished) return;
    const state = await linkState();
    if (state === "ended") return finish("This link has ended. Open the desktop again from later.dog.");
    if (state === "sleeping" || state === "stopping") return finish("The computer is asleep. Wake it from later.dog, then open the desktop again.");
    if (state === "error") return finish("The computer stopped. Wake it from later.dog, then open the desktop again.");
    failures += 1;
    const delay = Math.min(15000, 600 * 2 ** Math.min(failures, 5));
    show("wait", state === "starting" ? "Starting…" : "Reconnecting…");
    retry = setTimeout(connect, delay);
  });
}

connect();
</script>
</body>
</html>
`;
}

export function messagePage(options: { title: string; message: string; nonce: string; openApp?: { href: string; label: string }; reloadMs?: number }): string {
  const { title, message, nonce, openApp, reloadMs } = options;
  const reload = typeof reloadMs === "number" && Number.isFinite(reloadMs) && reloadMs > 0
    ? `<script nonce="${nonce}">window.setTimeout(() => { location.reload(); }, ${Math.floor(reloadMs)});</script>`
    : "";
  const action = openApp
    ? `<p class="open"><a href="${escapeHtml(openApp.href)}">${escapeHtml(openApp.label)}</a></p><script nonce="${nonce}">window.setTimeout(() => { location.href = ${JSON.stringify(openApp.href).replace(/</g, "\\u003c")}; }, 400);</script>`
    : reload;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} · later.dog</title>
<style nonce="${nonce}">${STYLE}
  main { position: fixed; inset: 0; display: grid; place-items: center; padding: 16px; text-align: center; }
  h1 { font-size: 17px; font-weight: 600; margin: 0 0 6px; }
  p { margin: 0; color: var(--muted); max-width: 36em; }
  .open { margin-top: 18px; }
  .open a { display: inline-block; padding: 9px 16px; border-radius: 999px; background: var(--text); color: var(--bg); font-weight: 600; text-decoration: none; }
</style>
</head>
<body><main><div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${action}</div></main></body>
</html>
`;
}
