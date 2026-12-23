export const PAGE_SCREEN_TAB_SOURCE = String.raw`
const within = (ms, work) => new Promise((settle, reject) => {
  const late = setTimeout(() => reject(new Error("no answer")), ms);
  work.then((value) => { clearTimeout(late); settle(value); }, (error) => { clearTimeout(late); reject(error); });
});

async function showing(target) {
  let cdp;
  try {
    cdp = await within(2000, connect(target.webSocketDebuggerUrl));
    const [state, focused] = await within(1500, evaluate(cdp, "[document.visibilityState, document.hasFocus()]"));
    return state === "visible" ? { target, focused } : null;
  } catch {
    return { target, silent: true };
  } finally {
    if (cdp) cdp.close();
  }
}

async function windowTitles() {
  try {
    const { execFileSync } = await import("node:child_process");
    const ask = (args) => execFileSync("xprop", args, { timeout: 1500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C.UTF-8" } });
    const topFirst = (ask(["-root", "_NET_CLIENT_LIST_STACKING"]).match(/0x[0-9a-f]+/gi) || []).reverse();
    return topFirst.slice(0, 12).map((id) => {
      try {
        const named = /=\s*"([\s\S]*)"\s*$/.exec(ask(["-id", id, "_NET_WM_NAME"]));
        return named ? named[1].replace(/\\(["\\])/g, "$1") : "";
      } catch {
        return "";
      }
    });
  } catch {
    return [];
  }
}

async function onScreen(list) {
  if (list.length < 2) return list[0];
  const answers = (await Promise.all(list.slice(0, 40).map(showing))).filter(Boolean);
  const shown = answers.filter((each) => !each.silent);
  if (shown.length < 2) return shown.length ? shown[0].target : answers.length ? answers[0].target : list[0];
  for (const title of await windowTitles()) {
    const found = shown.find((each) => each.target.title && (title === each.target.title || title.startsWith(each.target.title + " - ")));
    if (found) return found.target;
  }
  return (shown.find((each) => each.focused) || shown[0]).target;
}
`;
