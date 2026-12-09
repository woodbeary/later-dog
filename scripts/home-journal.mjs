import { CHECK_KINDS, checkReport } from "./home-checks.mjs";

export const PAGE_LIMIT = 500;
export const MAX_PAGES = 40;
export const DIAGNOSTICS_READ = "/api/diagnostics";
export const HEALTH_SCHEME = "Health";

export function healthKeyHeaders(key) {
  return { authorization: `${HEALTH_SCHEME} ${key}` };
}

function errorText(text) {
  try {
    return JSON.parse(text).error ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

export async function readHome(home, path, query, fetchImpl = fetch) {
  const response = await fetchImpl(`${home.origin}${path}${query.size ? `?${query}` : ""}`, { headers: { ...home.headers, accept: "application/json, text/plain" } });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(response.status === 404 && path === DIAGNOSTICS_READ ? "this home keeps no diagnostics yet (it is older than the journal)" : `the home answered ${response.status}: ${errorText(text)}`);
  }
  return text;
}

export async function readAll(home, query, fetchImpl = fetch) {
  const kept = [];
  const seen = new Set();
  let page = new URLSearchParams(query);
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const { entries } = JSON.parse(await readHome(home, DIAGNOSTICS_READ, page, fetchImpl));
    let added = 0;
    for (const entry of entries) {
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(entry);
      added += 1;
    }
    if (entries.length < Number(page.get("limit") ?? PAGE_LIMIT) || added === 0) return { entries: kept, complete: true };
    page = new URLSearchParams(page);
    page.set("until", entries.at(-1).at);
  }
  return { entries: kept, complete: false };
}

export async function gatherChecks(home, { since, now, query = new URLSearchParams(), fetchImpl = fetch }) {
  const entries = [];
  let complete = true;
  for (const kind of CHECK_KINDS) {
    const asked = new URLSearchParams(query);
    if (!asked.has("since")) asked.set("since", since);
    asked.set("kind", kind);
    if (!asked.has("limit")) asked.set("limit", String(PAGE_LIMIT));
    const read = await readAll(home, asked, fetchImpl);
    entries.push(...read.entries);
    complete &&= read.complete;
  }
  return { entries, complete, report: checkReport(entries, now, now - Date.parse(since)) };
}
