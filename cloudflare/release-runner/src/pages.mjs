const STYLE = "body{font:16px/1.45 -apple-system,system-ui,sans-serif;margin:0 auto;max-width:640px;padding:20px;color:#111}input,button{font:inherit;padding:10px 12px;border-radius:10px;border:1px solid #bbb}button{background:#111;color:#fff;border-color:#111}pre{white-space:pre-wrap;word-break:break-word;font:12px/1.4 ui-monospace,monospace;background:#f4f4f4;padding:12px;border-radius:10px}a{color:#111}li{margin:6px 0}.quiet{color:#666}";

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

const WORDS = { asking: "waiting for a machine", booting: "starting its machine", running: "running", landed: "landed", failed: "not landed" };

function page(title, body, refresh = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="20">' : ""}<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

export function listPage(runs, problem = "") {
  const items = runs.map((run) => `<li><a href="/runs/${escapeHtml(run.id)}">${run.prs.map((pr) => `#${pr}`).join(", ")}</a> ${escapeHtml(WORDS[run.state] ?? run.state)}${run.verdict ? `: ${escapeHtml(run.verdict)}` : ""} <span class="quiet">${escapeHtml(run.createdAt.slice(0, 16).replace("T", " "))} UTC</span></li>`).join("");
  return page("Trains", `<h1>Trains</h1><form method="post" action="/runs"><p><input name="prs" inputmode="numeric" placeholder="Pull requests, e.g. 510 511" required> <button>Start</button></p></form>${problem ? `<p><strong>${escapeHtml(problem)}</strong></p>` : ""}<p class="quiet">A train gates the pull requests together on main and moves main to them only on a pass. The merge then releases itself to your home once you are away.</p><ul>${items}</ul>`);
}

export function runPage(run) {
  const active = ["asking", "booting", "running"].includes(run.state);
  const head = `<p><a href="/">Trains</a></p><h1>${run.prs.map((pr) => `#${pr}`).join(", ")}</h1><p><strong>${escapeHtml(WORDS[run.state] ?? run.state)}</strong>${run.verdict ? `: ${escapeHtml(run.verdict)}` : ""}</p><p class="quiet">From main ${escapeHtml(run.commit.slice(0, 12))}, started by ${escapeHtml(run.by)} at ${escapeHtml(run.createdAt.slice(0, 16).replace("T", " "))} UTC${active ? "; this page refreshes itself" : ""}.</p>`;
  return page(`Train ${run.prs.join(" ")}`, `${head}<pre>${escapeHtml(run.log.split("\n").slice(-120).join("\n"))}</pre>`, active);
}
