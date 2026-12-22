export const DAY_MS = 24 * 60 * 60_000;
export const CHECK_KINDS = ["push.", "phone.pings", "turn.failed", "timing.loop-held", "account.sign-in-checked", "computer.left-running", "nudge", "folder.", "timing.reply", "timing.server-start"];
export const FOLDER_DOWN_MS = 10 * 60_000;
export const UNDELIVERED = new Set(["no-device", "failed"]);
export const FREEZE_SECONDS = 1;
export const FREEZES_A_DAY = 20;
export const IDLE = "no turn starting";
export const SIGN_IN_FAILS_IN_A_ROW = 3;
export const LEFT_RUNNING_MS = DAY_MS;
export const SHOWN = 5;
export const PROMPT_SENT_SECONDS = 0.5;
export const RECENT_CHAT_MS = 10 * 60_000;
export const REPLIES_TO_JUDGE = 10;

const pass = (name, summary, evidence = []) => ({ name, status: "pass", summary, evidence });
const fail = (name, summary, evidence) => ({ name, status: "fail", summary, evidence });
const unmeasured = (name, summary) => ({ name, status: "not measured", summary, evidence: [] });
const reported = (name, summary, evidence) => ({ name, status: "report", summary, evidence });

const time = (entry) => Date.parse(entry.at);
const oldestFirst = (entries) => [...entries].sort((a, b) => time(a) - time(b));
const newestFirst = (entries) => [...entries].sort((a, b) => time(b) - time(a));
const stamp = (entry) => entry.at.replace(/\.\d{3}Z$/, "Z");
const short = (id) => (id ? id.slice(0, 8) : "");

function line(entry, parts) {
  const who = [entry.botId ? `dog ${short(entry.botId)}` : "", entry.threadId ? `chat ${short(entry.threadId)}` : ""];
  return [stamp(entry), ...parts, ...who].filter((part) => part !== "" && part !== undefined && part !== null).join("  ");
}

function counted(entries, keyOf) {
  const counts = new Map();
  for (const entry of entries) counts.set(keyOf(entry), (counts.get(keyOf(entry)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => `${count}× ${key}`);
}

export function phoneGetsPings(report) {
  const fields = report.fields ?? {};
  if (typeof fields.getsPings === "boolean") return fields.getsPings;
  if (typeof fields.homeApp === "string") return fields.homeApp === "later.dog";
  return null;
}

export function pingsCheck(entries) {
  const decisions = entries.filter((entry) => entry.kind === "push.decision");
  const undelivered = newestFirst(decisions.filter((entry) => UNDELIVERED.has(String(entry.fields?.outcome))));
  const confirmedAt = Math.max(-Infinity, ...entries
    .filter((entry) => entry.kind === "push.device" && entry.fields?.app === "later.dog" && entry.fields?.kept === true)
    .map(time));
  const report = newestFirst(entries.filter((entry) => entry.kind === "phone.pings"))[0];
  const unheard = report && phoneGetsPings(report) === false && time(report) > confirmedAt ? report : null;
  const evidence = [];
  if (undelivered.length) {
    evidence.push(...counted(undelivered, (entry) => [entry.fields?.outcome, entry.fields?.why ?? entry.fields?.error].filter(Boolean).join(": ")));
    for (const entry of undelivered.slice(0, SHOWN)) evidence.push(line(entry, [entry.fields?.pushKind, entry.fields?.outcome]));
  }
  if (unheard) {
    const fields = unheard.fields ?? {};
    evidence.push(line(unheard, ["phone reported in, and no phone gets pings:", `permission=${fields.permission ?? "?"}`, `switchedOff=${fields.switchedOff ?? "?"}`, fields.status ? `shows "${fields.status}"` : "", fields.reason ? `because ${fields.reason}` : ""]));
  }
  if (evidence.length) {
    const parts = [undelivered.length ? `${undelivered.length} of ${decisions.length} pings reached no phone` : "", unheard ? "the phone says it gets no pings" : ""].filter(Boolean);
    return fail("pings", parts.join("; "), evidence);
  }
  if (!decisions.length) return pass("pings", report ? "no pings to send; the phone gets pings" : "no pings to send in this window");
  return pass("pings", `${decisions.length} ping decisions, none undelivered`);
}

export function turnsCheck(entries) {
  const failed = newestFirst(entries.filter((entry) => entry.kind === "turn.failed"));
  if (!failed.length) return pass("turns", "no failed replies");
  const evidence = counted(failed, (entry) => [entry.fields?.stopReason, entry.fields?.errorClass, entry.fields?.account].filter(Boolean).join(" "));
  for (const entry of failed.slice(0, SHOWN)) evidence.push(line(entry, [entry.fields?.stopReason, entry.fields?.model]));
  return fail("turns", `${failed.length} failed ${failed.length === 1 ? "reply" : "replies"}`, evidence);
}

export function freezesCheck(entries, now) {
  const long = newestFirst(entries.filter((entry) => entry.kind === "timing.loop-held" && Number(entry.fields?.held) >= FREEZE_SECONDS));
  const starting = long.filter((entry) => entry.fields?.during && entry.fields.during !== IDLE);
  const days = new Map();
  for (const entry of long) {
    const day = Math.floor((now - time(entry)) / DAY_MS);
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  const busiest = Math.max(0, ...days.values());
  const longest = Math.max(0, ...long.map((entry) => Number(entry.fields.held)));
  const rule = `none of ${FREEZE_SECONDS} s or more while a turn starts, fewer than ${FREEZES_A_DAY} a day`;
  if (!starting.length && busiest < FREEZES_A_DAY) {
    return pass("freezes", long.length ? `${long.length} holds of ${FREEZE_SECONDS} s or more, none while a turn started, at most ${busiest} in a day (${rule})` : `no hold of ${FREEZE_SECONDS} s or more`);
  }
  const evidence = [`rule: ${rule}`, `holds of ${FREEZE_SECONDS} s or more by day, newest first: ${[...days].sort((a, b) => a[0] - b[0]).map(([, count]) => count).join(", ")}; longest ${longest} s`];
  for (const entry of starting.slice(0, SHOWN)) evidence.push(line(entry, [`held ${entry.fields.held} s`, `during ${entry.fields.during}`]));
  const parts = [starting.length ? `${starting.length} while a turn started` : "", busiest >= FREEZES_A_DAY ? `${busiest} in one day` : ""].filter(Boolean);
  return fail("freezes", `${parts.join(", ")}`, evidence);
}

export function signInsCheck(entries) {
  const byAccount = new Map();
  for (const entry of oldestFirst(entries.filter((entry) => entry.kind === "account.sign-in-checked"))) {
    const account = String(entry.fields?.account ?? "?");
    const state = byAccount.get(account) ?? { checks: 0, streak: 0, longest: 0, last: null };
    state.checks += 1;
    state.streak = entry.fields?.ok === false ? state.streak + 1 : 0;
    state.longest = Math.max(state.longest, state.streak);
    state.last = entry;
    byAccount.set(account, state);
  }
  const failing = [...byAccount].filter(([, state]) => state.longest >= SIGN_IN_FAILS_IN_A_ROW).sort((a, b) => b[1].longest - a[1].longest);
  if (!byAccount.size) return pass("sign-ins", "no sign-in checks in this window");
  if (!failing.length) return pass("sign-ins", `${byAccount.size} accounts checked, none failing ${SIGN_IN_FAILS_IN_A_ROW} times in a row`);
  const evidence = failing.map(([account, state]) => {
    const fields = state.last.fields ?? {};
    const now = state.streak ? `still failing, last ${stamp(state.last)}: found ${fields.found ?? "?"}` : `passing again since ${stamp(state.last)}`;
    const expiry = typeof fields.expiresInMinutes === "number" && fields.expiresInMinutes < 0 ? `, sign-in expired ${Math.round(-fields.expiresInMinutes / 60)} h ago` : "";
    return `${account}: ${state.longest} failed checks in a row; ${now}${state.streak ? expiry : ""}`;
  });
  return fail("sign-ins", `${failing.map(([account]) => account).join(", ")} failing its sign-in check`, evidence);
}

export function leftRunningCheck(entries, now, windowMs) {
  const left = newestFirst(entries.filter((entry) => entry.kind === "computer.left-running"));
  const old = left.filter((entry) => now - time(entry) > LEFT_RUNNING_MS);
  const limit = "the journal records when a command left processes running, not when they stopped";
  const narrow = windowMs !== undefined && windowMs <= LEFT_RUNNING_MS ? "; this window is a day or less, so it holds nothing older: use --since 2d or more" : "";
  if (!old.length) {
    const evidence = left.slice(0, SHOWN).map((entry) => line(entry, [entry.fields?.computer, entry.fields?.names]));
    return pass("left running", `${left.length ? `${left.length} left running in the last day` : "nothing left running"}, none older than a day (${limit}${narrow})`, evidence);
  }
  const evidence = [`${limit}`];
  for (const entry of old.slice(0, SHOWN)) evidence.push(line(entry, [entry.fields?.computer, entry.fields?.names]));
  return fail("left running", `${old.length} left running more than a day ago`, evidence);
}

export function nudgesCheck(entries) {
  const nudges = newestFirst(entries.filter((entry) => entry.kind === "nudge"));
  if (!nudges.length) return unmeasured("nudges", "no nudge entries: none were sent, or this home is older than the nudge journal (Dec 7), so this is not a count of zero");
  const quiet = nudges.map((entry) => entry.fields?.quietMs).filter((ms) => typeof ms === "number").sort((a, b) => a - b);
  const middle = quiet.length ? ` the dog had been quiet ${Math.round(quiet[Math.floor(quiet.length / 2)] / 60_000)} min at the middle one` : "";
  const unasked = nudges.filter((entry) => entry.fields?.dogAsked !== true).length;
  const evidence = [
    counted(nudges, (entry) => String(entry.fields?.ask ?? "?")).join(", "),
    `by dog: ${counted(nudges, (entry) => short(entry.botId) || "(none)").join(", ")}`,
  ];
  for (const entry of nudges.slice(0, SHOWN)) evidence.push(line(entry, [entry.fields?.ask, entry.fields?.words ? `"${entry.fields.words}"` : "", typeof entry.fields?.quietMs === "number" ? `quiet ${Math.round(entry.fields.quietMs / 60_000)} min` : ""]));
  return reported("nudges", `${nudges.length} ${nudges.length === 1 ? "nudge" : "nudges"}, ${unasked} when the dog had not asked a question;${middle}`, evidence);
}

export function foldersCheck(entries, now) {
  const changes = oldestFirst(entries.filter((entry) => ["folder.trouble", "folder.answers", "folder.unwatched"].includes(entry.kind)));
  const rule = `no dog's folder out of reach ${FOLDER_DOWN_MS / 60_000} min or more`;
  const unsaved = oldestFirst(entries.filter((entry) => entry.kind === "folder.stuck"));
  if (!changes.length && !unsaved.length) return pass("folders", "no folder stopped answering in this window");
  const open = new Map();
  const long = [];
  for (const entry of changes) {
    const folder = String(entry.fields?.folder ?? "?");
    if (entry.kind === "folder.trouble") { if (!open.has(folder)) open.set(folder, entry); continue; }
    const downMs = Number(entry.fields?.downSeconds) * 1000;
    if (entry.kind === "folder.answers") open.delete(folder);
    if (downMs >= FOLDER_DOWN_MS) long.push(line(entry, [folder, entry.kind === "folder.answers" ? `answered again after ${Math.round(downMs / 60_000)} min` : `out of reach ${Math.round(downMs / 60_000)} min, then no longer rechecked: its computer is ${entry.fields?.computer ?? "?"}`, entry.fields?.trouble]));
  }
  const stuck = [...open].filter(([, entry]) => now - time(entry) >= FOLDER_DOWN_MS)
    .map(([folder, entry]) => line(entry, [folder, `not answering since then (${entry.fields?.trouble ?? "?"}: ${entry.fields?.detail ?? "?"}), with no answer recorded`]));
  const troubles = changes.filter((entry) => entry.kind === "folder.trouble").length;
  const notSaved = [...new Map(unsaved.map((entry) => [`${entry.botId ?? ""} ${entry.fields?.folder ?? ""} ${entry.fields?.at ?? ""}`, line(entry, [entry.fields?.folder ?? "a working folder", `not being saved: ${entry.fields?.reason ?? "?"} at ${entry.fields?.at || "the folder itself"}`])])).values()];
  if (!long.length && !stuck.length && !notSaved.length) return pass("folders", `${troubles} ${troubles === 1 ? "time" : "times"} a folder stopped answering, each back within ${FOLDER_DOWN_MS / 60_000} min (${rule})`);
  const evidence = [`rule: ${rule}`, ...notSaved, ...stuck, ...long.reverse()].slice(0, SHOWN + 1);
  return fail("folders", [notSaved.length ? `${notSaved.length} not being saved` : "", stuck.length ? `${stuck.length} still not answering` : "", long.length ? `${long.length} out of reach ${FOLDER_DOWN_MS / 60_000} min or more` : ""].filter(Boolean).join(", "), evidence);
}

const median = (values) => {
  const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};
const askedAt = (entry) => time(entry) - Number(entry.fields?.done ?? 0) * 1000;
const promptRestart = (entry) => /^changed .*\bsystem\b/.test(String(entry.fields?.restart ?? ""));

export function replySpeedCheck(entries) {
  const replies = oldestFirst(entries.filter((entry) => entry.kind === "timing.reply"));
  const marked = replies.filter((entry) => typeof entry.fields?.promptSent === "number");
  const starts = entries.filter((entry) => entry.kind === "timing.server-start").map(time);
  const rule = `message to prompt sent ${PROMPT_SENT_SECONDS} s or less at the median, no cold engine on a chat that replied in the last ${RECENT_CHAT_MS / 60_000} min, no restart for a changed prompt`;
  const cold = [];
  for (const [index, entry] of marked.entries()) {
    if (entry.fields.warm !== false || !entry.threadId) continue;
    const asked = askedAt(entry);
    const before = marked.slice(0, index).filter((other) => other.threadId === entry.threadId && time(other) <= asked).at(-1);
    if (!before || asked - time(before) >= RECENT_CHAT_MS) continue;
    const restartedHome = starts.some((at) => at > time(before) && at < asked);
    cold.push(line(entry, [`cold engine ${Math.round((asked - time(before)) / 60_000)} min after the chat's last reply`, restartedHome ? "the home restarted in between" : ""]));
  }
  const restarts = marked.filter(promptRestart).map((entry) => line(entry, [`engine restarted: ${entry.fields.restart}`]));
  const sent = median(marked.map((entry) => entry.fields.promptSent));
  const modelOwn = median(marked.map((entry) => {
    const from = entry.fields.engineReady ?? entry.fields.promptSent;
    return typeof entry.fields.modelAnswered === "number" && typeof from === "number" ? entry.fields.modelAnswered - from : null;
  }));
  const judged = marked.length >= REPLIES_TO_JUDGE;
  const slow = judged && sent !== null && sent > PROMPT_SENT_SECONDS;
  const model = modelOwn === null ? "" : `; the model itself took ${modelOwn.toFixed(1)} s to answer at the median (reported, not judged)`;
  const unmarked = replies.length - marked.length;
  const older = unmarked ? `; ${unmarked} older ${unmarked === 1 ? "reply has" : "replies have"} no reply marks` : "";
  const measured = `${marked.length} ${marked.length === 1 ? "reply" : "replies"}, message to prompt sent ${sent === null ? "not measured" : `${sent.toFixed(1)} s`} at the median${model}${older}`;
  if (slow || cold.length || restarts.length) {
    const parts = [slow ? `message to prompt sent ${sent.toFixed(1)} s at the median` : "", cold.length ? `${cold.length} cold ${cold.length === 1 ? "engine" : "engines"} on a chat that had just replied` : "", restarts.length ? `${restarts.length} ${restarts.length === 1 ? "restart" : "restarts"} for a changed prompt` : ""].filter(Boolean);
    return fail("reply speed", parts.join(", "), [`rule: ${rule}`, measured, ...cold.slice(-SHOWN).reverse(), ...restarts.slice(-SHOWN).reverse()]);
  }
  if (!judged) return unmeasured("reply speed", `too few replies to judge: ${measured}; the median needs ${REPLIES_TO_JUDGE} or more`);
  return pass("reply speed", `${measured} (${rule})`);
}

export function checkReport(entries, now, windowMs) {
  return [
    pingsCheck(entries),
    turnsCheck(entries),
    freezesCheck(entries, now),
    signInsCheck(entries),
    leftRunningCheck(entries, now, windowMs),
    nudgesCheck(entries),
    foldersCheck(entries, now),
    replySpeedCheck(entries),
  ];
}

const LABEL = { pass: "PASS", fail: "FAIL", report: "INFO", "not measured": "----" };

export function checkLines(report, heading) {
  const lines = heading ? [heading] : [];
  const width = Math.max(...report.map((check) => check.name.length));
  for (const check of report) {
    lines.push(`${LABEL[check.status]}  ${check.name.padEnd(width)}  ${check.summary}`);
    for (const evidence of check.evidence) lines.push(`      ${" ".repeat(width)}  ${evidence}`);
  }
  const failed = report.filter((check) => check.status === "fail");
  lines.push(failed.length ? `${failed.length} of ${report.length} checks failed: ${failed.map((check) => check.name).join(", ")}` : `no check failed (${report.filter((check) => check.status === "pass").length} passed)`);
  return lines;
}
