import { undoLine } from "./runs.mjs";

const STYLE = "body{font:16px/1.45 -apple-system,system-ui,sans-serif;margin:0 auto;max-width:640px;padding:20px;color:#111}input,button,select{font:inherit;padding:10px 12px;border-radius:10px;border:1px solid #bbb}button{background:#111;color:#fff;border-color:#111}pre{white-space:pre-wrap;word-break:break-word;font:12px/1.4 ui-monospace,monospace;background:#f4f4f4;padding:12px;border-radius:10px}a{color:#111}li{margin:6px 0}.quiet{color:#666}";

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

const WORDS = { asking: "waiting for a machine", booting: "starting its machine", running: "running", landed: "done", failed: "not done" };

export function runTitle(run) {
  if (run.program === "phone-ota") return `Phone update: ${run.message}`;
  return `${run.program === "phone-train" ? "Phone train" : "Train"} ${run.prs.map((pr) => `#${pr}`).join(", ")}`;
}

function page(title, body, refresh = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="20">' : ""}<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

const WATCH_WORDS = { waiting: "released, waiting for the home to take it", checking: "running; its checks come 30 min in", healthy: "running and its checks pass", "put-back": "taken back", moved: "the pointer moved before it could be taken back", "not-taken": "not taken yet", "before-watching": "released before the watch began", restored: "the release it replaced is back", gone: "the pointer was removed", stuck: "could not be taken back" };

export function watchLine(watch) {
  if (!watch) return "";
  return `<p>Home release: <strong>${escapeHtml(watch.id ?? "")}</strong> ${escapeHtml(WATCH_WORDS[watch.state] ?? watch.state)}${watch.reason ? `: ${escapeHtml(watch.reason)}` : ""}</p>`;
}

export function listPage(runs, problem = "", watch = null) {
  const items = runs.map((run) => `<li><a href="/runs/${escapeHtml(run.id)}">${escapeHtml(runTitle(run))}</a> ${escapeHtml(WORDS[run.state] ?? run.state)}${run.verdict ? `: ${escapeHtml(run.verdict)}` : ""} <span class="quiet">${escapeHtml(run.createdAt.slice(0, 16).replace("T", " "))} UTC</span></li>`).join("");
  const forms = `<h2>Train</h2><form method="post" action="/runs"><p><select name="program"><option value="train">later.dog</option><option value="phone-train">Phone</option></select> <input name="prs" inputmode="numeric" placeholder="Pull requests, e.g. 510 511" required> <button>Start</button></p></form><h2>Phone update</h2><form method="post" action="/runs"><input type="hidden" name="program" value="phone-ota"><p><input name="message" maxlength="200" placeholder="What it changes" required> <button>Publish</button></p></form>`;
  return page("Releases", `<h1>Releases</h1>${watchLine(watch)}${problem ? `<p><strong>${escapeHtml(problem)}</strong></p>` : ""}${forms}<p class="quiet">A train gates the pull requests together on main and moves main to them only on a pass. A later.dog merge then releases itself to your home once you are away. A phone update publishes phone main after its full check.</p><ul>${items}</ul>`);
}

export function runPage(run) {
  const active = ["asking", "booting", "running"].includes(run.state);
  const head = `<p><a href="/">Releases</a></p><h1>${escapeHtml(runTitle(run))}</h1><p><strong>${escapeHtml(WORDS[run.state] ?? run.state)}</strong>${run.verdict ? `: ${escapeHtml(run.verdict)}` : ""}</p>${active ? "" : `<p>${escapeHtml(undoLine(run))}</p>`}<p class="quiet">From main ${escapeHtml(run.commit.slice(0, 12))}, started by ${escapeHtml(run.by)} at ${escapeHtml(run.createdAt.slice(0, 16).replace("T", " "))} UTC${active ? "; this page refreshes itself" : ""}.</p>`;
  return page(runTitle(run), `${head}<pre>${escapeHtml(run.log.split("\n").slice(-120).join("\n"))}</pre>`, active);
}
