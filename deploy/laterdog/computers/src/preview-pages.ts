import { PREVIEW_START_PATH } from "./preview-links";
import { STYLE, escapeHtml, messagePage, newNonce } from "./viewer";

export const STARTING_WORDS = {
  waking: "Waking the computer. This can take a minute.",
  starting: "Starting the page…",
  answering: "Opening…",
  failed: "This page didn't start. Ask the dog that shared it to take a look.",
  stopped: "Starting the page…",
  ended: "This link has ended. Ask whoever sent it for a new one.",
  offline: "Can't reach later.dog right now. Trying again…",
  slow: "This is taking longer than it should. Reload the page to try again.",
} as const;

export const DROPPED_MESSAGE = "The page's server closed the connection before it answered. Reload to try again.";
export const ENDED_TITLE = "This link has ended";
export const ENDED_MESSAGE = "Ask whoever sent it for a new one.";

export function previewPageHeaders(nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-robots-tag": "noindex, nofollow",
    "content-security-policy": [
      "default-src 'none'",
      "frame-ancestors 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; "),
  };
}

export function startingPage(options: { name?: string; nonce: string }): string {
  const { nonce } = options;
  const name = options.name ?? "Your page";
  const words = JSON.stringify(STARTING_WORDS).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(name)} · starting</title>
<style nonce="${nonce}">${STYLE}
  main { position: fixed; inset: 0; display: grid; place-items: center; padding: 16px; text-align: center; }
  h1 { font-size: 17px; font-weight: 600; margin: 0 0 14px; }
  .pill { justify-content: center; max-width: min(36em, calc(100vw - 32px)); }
  #label { white-space: normal; }
  .again { margin-top: 18px; }
</style>
</head>
<body><main><div>
<h1>${escapeHtml(name)}</h1>
<div class="pill" id="status" data-state="wait" role="status" aria-live="polite"><span class="dot"></span><span id="label">${escapeHtml(STARTING_WORDS.starting)}</span></div>
<p class="again"><button type="button" id="again" hidden>Try again</button></p>
</div></main>
<script nonce="${nonce}">
const WORDS = ${words};
const pill = document.getElementById("status");
const label = document.getElementById("label");
const again = document.getElementById("again");
const began = Date.now();
let timer = 0;
function show(state, message) {
  pill.dataset.state = state === "answering" ? "live" : ["failed", "unavailable", "asleep", "ended", "slow"].includes(state) ? "stop" : "wait";
  label.textContent = message || WORDS[state] || WORDS.starting;
  again.hidden = !["failed", "asleep"].includes(state);
}
async function ask(wake, fresh) {
  window.clearTimeout(timer);
  let answer = { state: "offline" };
  try {
    const response = await fetch(${JSON.stringify(PREVIEW_START_PATH)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wake, again: fresh }), credentials: "omit", cache: "no-store" });
    answer = await response.json();
  } catch {}
  if (answer.state === "answering") { show("answering"); location.reload(); return; }
  if (Date.now() - began > 10 * 60 * 1000) { show("slow"); return; }
  show(answer.state, answer.message);
  if (["ended", "unavailable", "asleep"].includes(answer.state)) return;
  timer = window.setTimeout(() => ask(false, false), answer.state === "failed" ? 5000 : Date.now() - began > 60 * 1000 ? 3000 : 1500);
}
again.addEventListener("click", () => { show("starting"); ask(true, true); });
ask(true, false);
</script>
</body>
</html>
`;
}

export function endedPage(nonce: string): string {
  return messagePage({ title: ENDED_TITLE, message: ENDED_MESSAGE, nonce });
}

export function previewPage(status: number, body: (nonce: string) => string, headers: Record<string, string> = {}): Response {
  const nonce = newNonce();
  return new Response(body(nonce), { status, headers: { ...previewPageHeaders(nonce), ...headers } });
}

export function endedResponse(navigation: boolean): Response {
  if (navigation) return previewPage(404, endedPage);
  return new Response(JSON.stringify({ state: "ended", message: ENDED_TITLE }), { status: 404, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" } });
}
