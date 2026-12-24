import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { accessibilityStatus } from "./mac-permissions.mjs";
import { createScreenMemoryReader } from "./screen-memory-reader.mjs";

export const READ_EVERY_MS = 15_000;
export const SCREEN_MEMORY_LIMITS = Object.freeze({ entries: 2000, bytes: 6 * 1024 * 1024, entryChars: 8000 });
const READ_LIMITS = Object.freeze({ nodes: 2500, depth: 40, chars: 16_000, value: 6000, milliseconds: 4000 });
const FINANCE_CATEGORY = "public.app-category.finance";

const MARKED_BROWSERS = Object.freeze([
  "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary", "org.chromium.Chromium",
  "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev", "com.microsoft.edgemac.Canary",
  "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly",
  "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "org.mozilla.nightly",
]);
const UNMARKED_BROWSERS = Object.freeze([
  "com.apple.Safari", "com.apple.SafariTechnologyPreview", "company.thebrowser.Browser", "company.thebrowser.dia",
  "com.operasoftware.Opera", "com.vivaldi.Vivaldi", "com.kagi.kagimacOS", "app.zen-browser.zen",
  "org.torproject.torbrowser", "com.duckduckgo.macos.browser",
]);

const PASSWORD_KEEPERS = "1password|agilebits|bitwarden|lastpass|dashlane|keepass|keychain|enpass|nordpass|roboform|strongbox|proton\\W?pass|passkey|authenticator|authy|outercorner|elpass|2fas|step\\W?two|ente\\W?auth|padloc|buttercup|safeincloud|msecure|macpass|keeweb|codebook|authpass|qtpass|raivo|gopass|passbolt|lesspass|psono|passwork";
const MONEY_NAMES = "paypal|venmo|revolut|brokerage|coinbase|schwab|fidelity|vanguard|robinhood|wells\\W{0,3}fargo|capital\\W{0,3}one|american\\W{0,3}express|ameritrade|binance|kraken|merrill|credit\\W{0,3}union";

export const SCREEN_RULES = Object.freeze({
  excluded: `^dog\\.later\\.|^com\\.github\\.electron$|${PASSWORD_KEEPERS}|keeper|password|wallet|bank|credit\\W?union|paypal|venmo|revolut|brokerage|quicken|moneymoney|ledger|coinbase|schwab|fidelity|vanguard|robinhood|wells\\W?fargo|capital\\W?one|\\bsecrets\\b|\\botp\\b`,
  privateWindow: "\\bincognito\\b|\\binprivate\\b|private browsing|private window|[([](private|guest)\\b[^)\\]]*[)\\]]|(^|[-\\u2013\\u2014|:]\\s*)private\\s*$",
  sensitiveTitle: `\\bpassword|\\bpasscode\\b|\\bbank(ing)?\\b|\\bkeeper\\b|\\bchase\\b|\\bamex\\b|\\bciti\\b|\\be\\W?trade\\b|\\bsofi\\b|\\busaa\\b|${MONEY_NAMES}|${PASSWORD_KEEPERS}`,
  sensitiveAddress: `bank|password|keeper|^pass\\.proton\\.|(^|\\.)(chase|citi|sofi|usaa|etrade|navyfederal|discover)\\.|${MONEY_NAMES}|${PASSWORD_KEEPERS}`,
  extensionAddress: "^[a-z-]*extension:",
  secure: "secure|password",
  sensitiveLabel: "password|passcode|passphrase|one.?time|verification code|security code|card number|\\bcvv\\b|\\bcvc\\b|\\bpin\\b|social security|\\bssn\\b|secret|api.?key|access.?key|private.?key|\\btoken\\b|recovery|seed phrase|mnemonic|account.?(number|no\\b)|routing|\\biban\\b|auth(entication)? code|back.?up.?codes?|\\d.?digit|\\b2fa\\b|\\bmfa\\b|two.?factor|passwort|kennwort|contrase|mot de passe|\\bsenha\\b|wachtwoord",
  englishMenus: Object.freeze(["File", "Edit", "History"]),
  markedBrowsers: MARKED_BROWSERS,
  knownBrowsers: Object.freeze([...MARKED_BROWSERS, ...UNMARKED_BROWSERS]),
});

const matches = (source, value) => new RegExp(source, "i").test(String(value ?? ""));

export function excludedApp({ bundleId = "", name = "", category = "" } = {}) {
  return !bundleId || category === FINANCE_CATEGORY || matches(SCREEN_RULES.excluded, bundleId) || matches(SCREEN_RULES.excluded, name);
}

export function unreadableBrowser({ bundleId = "", browser = false } = {}) {
  return !MARKED_BROWSERS.includes(bundleId) && (browser === true || UNMARKED_BROWSERS.includes(bundleId));
}

export function screenText(nodes, limit = SCREEN_MEMORY_LIMITS.entryChars) {
  const lines = new Set();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (matches(SCREEN_RULES.secure, node?.role) || matches(SCREEN_RULES.secure, node?.subrole)) continue;
    if (/^AX(TextField|TextArea|ComboBox|SearchField)$/.test(node?.role ?? "") && matches(SCREEN_RULES.sensitiveLabel, node?.label)) continue;
    for (const text of Array.isArray(node?.text) ? node.text : []) {
      for (const line of String(text).split("\n")) {
        const trimmed = line.replace(/\s+/g, " ").trim();
        if (trimmed && !/^[•●∙*]{3,}$/.test(trimmed)) lines.add(trimmed);
      }
    }
  }
  return [...lines].join("\n").slice(0, limit);
}

export function screenMemorySwitchedOn(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).features?.screenMemory === true;
  } catch {
    return false;
  }
}

export function screenMemoryFiles(directory) {
  return Object.freeze({
    directory,
    settings: path.join(directory, "settings.json"),
    database: path.join(directory, "memory.db"),
    connection: path.join(directory, "connection.json"),
  });
}

export function readScreenMemorySettings(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const allowed = (Array.isArray(raw.allowed) ? raw.allowed : [])
      .filter((entry) => typeof entry?.bundleId === "string" && entry.bundleId)
      .map((entry) => ({ bundleId: entry.bundleId, name: String(entry.name || entry.bundleId) }));
    return { enabled: raw.enabled === true, paused: raw.paused === true, allowed };
  } catch {
    return { enabled: false, paused: false, allowed: [] };
  }
}

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(next, file);
}

const damaged = (error) => [11, 26].includes(error?.errcode & 0xff);

export function createScreenStore({ file, limits = SCREEN_MEMORY_LIMITS }) {
  let database = null;
  const open = () => {
    if (database) return database;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const opening = new DatabaseSync(file);
    try {
      fs.chmodSync(file, 0o600);
      opening.exec(`
        PRAGMA secure_delete = ON;
        PRAGMA busy_timeout = 2000;
        CREATE TABLE IF NOT EXISTS entries (
          id INTEGER PRIMARY KEY,
          digest TEXT NOT NULL UNIQUE,
          bundle_id TEXT NOT NULL,
          app TEXT NOT NULL,
          window TEXT NOT NULL,
          content TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          first_seen INTEGER NOT NULL,
          last_seen INTEGER NOT NULL
        );
      `);
    } catch (error) {
      opening.close();
      throw error;
    }
    database = opening;
    return database;
  };
  const close = () => {
    database?.close();
    database = null;
  };
  const clear = () => {
    close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
  };
  const use = (work) => {
    try {
      work(open());
    } catch (error) {
      if (!damaged(error)) throw error;
      clear();
      work(open());
    }
  };
  return {
    add({ bundleId, app, window, content, at }) {
      const digest = createHash("sha256").update([bundleId, window, content].join("\0")).digest("hex");
      use((db) => {
        db.prepare(`
          INSERT INTO entries (digest, bundle_id, app, window, content, bytes, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(digest) DO UPDATE SET last_seen = excluded.last_seen
        `).run(digest, bundleId, app, window, content, Buffer.byteLength(window) + Buffer.byteLength(content), at, at);
        db.prepare(`
          DELETE FROM entries WHERE id IN (
            SELECT id FROM (
              SELECT id,
                ROW_NUMBER() OVER (ORDER BY last_seen DESC, id DESC) AS position,
                SUM(bytes) OVER (ORDER BY last_seen DESC, id DESC) AS total
              FROM entries
            ) WHERE position > ? OR total > ?
          )
        `).run(limits.entries, limits.bytes);
      });
    },
    forget(bundleId) {
      if (!database && !fs.existsSync(file)) return;
      use((db) => db.prepare("DELETE FROM entries WHERE bundle_id = ?").run(bundleId));
    },
    clear,
    close,
  };
}

export function createScreenMemory({
  files,
  reader,
  permitted,
  connection,
  available = () => true,
  limits = SCREEN_MEMORY_LIMITS,
  everyMs = READ_EVERY_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  changed = () => {},
  log = () => {},
}) {
  const settings = readScreenMemorySettings(files.settings);
  const store = createScreenStore({ file: files.database, limits });
  let timer = null;
  let reading = null;
  let generation = 0;
  let closed = false;
  let skipped = null;
  let failing = null;
  let shown = "";
  const away = new Set();

  const recording = () => !closed && settings.enabled && !settings.paused && !away.size;
  const policy = () => ({ ...SCREEN_RULES, allow: settings.allowed.map((entry) => entry.bundleId), limits: READ_LIMITS });
  const save = () => {
    try {
      writePrivate(files.settings, settings);
    } catch (error) {
      fs.rmSync(files.settings, { force: true });
      throw error;
    }
  };
  const publish = () => writePrivate(files.connection, connection);
  const unpublish = () => fs.rmSync(files.connection, { force: true });

  const cancelTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const halt = () => {
    generation += 1;
    skipped = null;
    failing = null;
    reading?.abort();
    reading = null;
    cancelTimer();
  };
  const schedule = () => {
    cancelTimer();
    if (!recording()) return;
    timer = setTimer(() => {
      timer = null;
      return tick();
    }, everyMs);
    timer?.unref?.();
  };

  const report = (failure, skip) => {
    if (failure && failure !== failing) log(`screen memory read failed: ${failure}`);
    failing = failure;
    skipped = skip;
    const status = JSON.stringify([Boolean(failing), skipped, permitted(), available()]);
    if (status === shown) return;
    shown = status;
    changed();
  };

  const keep = (seen) => {
    const allowed = settings.allowed.find((entry) => entry.bundleId === seen.bundleId);
    if (!allowed || seen.skipped || excludedApp(seen) || unreadableBrowser(seen)) return;
    const window = String(seen.window ?? "").slice(0, 300);
    if (matches(SCREEN_RULES.privateWindow, window) || matches(SCREEN_RULES.sensitiveTitle, window)) return;
    const content = screenText(seen.nodes, limits.entryChars);
    if (content) store.add({ bundleId: allowed.bundleId, app: allowed.name, window, content, at: now() });
  };

  const remember = (seen) => {
    if (seen?.failed) return report(String(seen.failed), null);
    if (!seen?.bundleId) return report(null, null);
    keep(seen);
    report(null, seen.skipped && seen.skipped !== "not-allowed" ? { name: seen.name, reason: seen.skipped } : null);
  };

  async function tick() {
    if (!recording() || reading) return;
    const turn = generation;
    const abort = new AbortController();
    reading = abort;
    try {
      if (!available()) {
        unpublish();
        return report(null, null);
      }
      if (!fs.existsSync(files.connection)) publish();
      if (!permitted()) return report(null, null);
      if (!settings.allowed.length) return report(null, null);
      const seen = await reader.read(policy(), abort.signal);
      if (turn === generation && recording() && available()) remember(seen);
    } catch (error) {
      if (turn === generation) report(String(error?.code ?? error?.name ?? "error"), null);
    } finally {
      if (reading === abort) reading = null;
      if (turn === generation) schedule();
    }
  }

  return {
    tick,
    state: () => ({
      available: available(),
      enabled: settings.enabled,
      paused: settings.paused,
      permitted: permitted(),
      allowed: settings.allowed.map((entry) => ({ ...entry })),
      skipped,
      failed: failing !== null,
      history: fs.existsSync(files.database),
    }),
    start() {
      if (!settings.enabled) return unpublish();
      if (available()) publish();
      else unpublish();
      schedule();
    },
    turnOn() {
      if (!available() || !permitted()) return false;
      Object.assign(settings, { enabled: true, paused: false });
      save();
      publish();
      schedule();
      changed();
      return true;
    },
    turnOff() {
      settings.enabled = false;
      halt();
      unpublish();
      save();
      changed();
    },
    pause() {
      settings.paused = true;
      halt();
      save();
      changed();
    },
    resume() {
      settings.paused = false;
      save();
      schedule();
      changed();
    },
    setAway(reason, gone) {
      if (gone) away.add(reason);
      else away.delete(reason);
      if (away.size) halt();
      else if (!reading) schedule();
    },
    async frontApp() {
      if (!settings.enabled || !available()) return null;
      const seen = await reader.frontApp(policy());
      if (seen?.failed) report(String(seen.failed), skipped);
      if (!seen?.bundleId) return null;
      return {
        bundleId: seen.bundleId,
        name: String(seen.name || seen.bundleId),
        category: seen.category ?? "",
        browser: seen.browser === true,
        blocked: excludedApp(seen) ? "excluded" : unreadableBrowser(seen) ? "browser" : null,
        allowed: settings.allowed.some((entry) => entry.bundleId === seen.bundleId),
      };
    },
    allow(app) {
      if (excludedApp(app) || unreadableBrowser(app) || settings.allowed.some((entry) => entry.bundleId === app.bundleId)) return false;
      settings.allowed.push({ bundleId: app.bundleId, name: String(app.name || app.bundleId) });
      save();
      changed();
      return true;
    },
    remove(bundleId) {
      settings.allowed = settings.allowed.filter((entry) => entry.bundleId !== bundleId);
      save();
      store.forget(bundleId);
      changed();
    },
    clear() {
      halt();
      store.clear();
      schedule();
      changed();
    },
    close() {
      halt();
      closed = true;
      store.close();
      unpublish();
    },
  };
}

const SKIPPED_BECAUSE = Object.freeze({
  browser: "private windows can't be told apart in it",
  "browser-language": "browsers are only remembered when they run in English",
  excluded: "it is always left out",
  "no-permission": "the reader was not allowed under Accessibility",
  private: "the window is private",
  sensitive: "the window looks sensitive",
  unchecked: "the window was too large to check",
});

const TURN_ON_TERMS = [
  "About every 15 seconds, later.dog reads the text of the front window, only in apps you allow. That can include text scrolled out of view. It is kept in a small database on this Mac, which is never synced or uploaded. The newest text stays there, up to 2,000 windows or 6 MB, until you clear it.",
  "A dog on this Mac can search it in any of its turns, including one started by someone else's message, a webhook or a routine. What it finds leaves this Mac: it is sent to that dog's AI model with its request, and stays in that conversation, which goes wherever your conversations go.",
  "Password managers, finance apps, private browser windows and password fields are left out. A banking or money website is left out only when its title or address names a bank or a service later.dog knows. Others are remembered. Private windows are recognised by the words an English-language browser puts on them. Some web browsers are not remembered at all. Other secrets in ordinary text are not detected.",
];

export function turnOnDetail({ allowed, history }) {
  return [
    ...TURN_ON_TERMS,
    allowed.length
      ? `Reading starts again, without asking, in the apps you allowed before: ${allowed.map((app) => app.name).join(", ")}.`
      : "Nothing is remembered until you allow an app from the Memory icon in the menu bar.",
    ...(history ? ["What was remembered before and not cleared can be searched by dogs again."] : []),
  ].join("\n\n");
}

export function createScreenMemoryMenu({ memory, Tray, Menu, nativeImage, dialog, iconPath, requestAccessibility, changed = () => {} }) {
  let tray = null;
  const note = (label) => ({ label, enabled: false });

  async function turnOn() {
    if (!memory.state().permitted) {
      const { response } = await dialog.showMessageBox({
        type: "info",
        message: "Screen memory needs the Accessibility permission",
        detail: "macOS asks for it before an app can read the text in a window. After you allow later.dog, choose Turn On again.",
        buttons: ["Ask macOS", "Cancel"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) await requestAccessibility();
      return;
    }
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: "Turn on screen memory?",
      detail: turnOnDetail(memory.state()),
      buttons: ["Cancel", "Turn On"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response === 1) memory.turnOn();
  }

  const frontItem = (front) => {
    if (!front) return note("Bring an app to the front to allow it");
    if (front.allowed) return { label: `Stop Remembering ${front.name} and Delete Its History`, click: () => memory.remove(front.bundleId) };
    if (front.blocked === "excluded") return note(`${front.name} is never remembered`);
    if (front.blocked === "browser") return note(`${front.name} is not remembered: ${SKIPPED_BECAUSE.browser}`);
    return { label: `Allow ${front.name}`, click: () => memory.allow(front) };
  };

  const items = (front) => {
    const state = memory.state();
    const clear = { label: "Clear History", click: () => memory.clear() };
    if (!state.available) return state.history ? [note("Off"), clear] : [];
    if (!state.enabled) return [note("Off"), { label: "Turn On…", click: () => void turnOn() }, ...(state.history ? [clear] : [])];
    return [
      note(!state.permitted ? "Waiting for the Accessibility permission" : state.paused ? "Paused" : state.failed ? "Reading failed, nothing is being remembered" : "On, kept on this Mac only"),
      note("What a dog finds here is sent to its AI model"),
      ...(state.skipped && SKIPPED_BECAUSE[state.skipped.reason] ? [note(`${state.skipped.name} was skipped: ${SKIPPED_BECAUSE[state.skipped.reason]}`)] : []),
      { type: "separator" },
      { label: "Turn Off", click: () => memory.turnOff() },
      state.paused ? { label: "Resume", click: () => memory.resume() } : { label: "Pause", click: () => memory.pause() },
      front === undefined ? note("Allow an app from the Memory icon while it is in front") : frontItem(front),
      {
        label: "Allowed Apps",
        submenu: state.allowed.length
          ? state.allowed.map((app) => ({ label: `Remove ${app.name} and Delete Its History`, click: () => memory.remove(app.bundleId) }))
          : [note("None yet")],
      },
      clear,
    ];
  };

  const open = async () => {
    const front = await memory.frontApp();
    if (tray) tray.popUpContextMenu(Menu.buildFromTemplate(items(front)));
  };

  const sync = () => {
    const state = memory.state();
    if (!state.enabled || !state.available) {
      tray?.destroy();
      tray = null;
      return;
    }
    if (!tray) {
      tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 }));
      tray.on("click", () => void open());
      tray.on("right-click", () => void open());
    }
    const stuck = !state.permitted || state.failed;
    tray.setTitle?.(state.paused ? "Memory paused" : stuck ? "Memory not reading" : "Memory");
    tray.setToolTip(`later.dog screen memory: ${state.paused ? "paused" : stuck ? "not reading" : "on"}`);
  };

  return {
    menuItems() {
      const submenu = items(undefined);
      return submenu.length ? [{ label: "Screen Memory", submenu }] : [];
    },
    refresh() {
      sync();
      changed();
    },
    sync,
    destroy() {
      tray?.destroy();
      tray = null;
    },
  };
}

export function createScreenMemoryFeature({
  app,
  Tray,
  Menu,
  nativeImage,
  dialog,
  powerMonitor,
  systemPreferences,
  iconPath,
  requestAccessibility,
  configFile,
  changed,
  log,
  platform = process.platform,
  reader = createScreenMemoryReader(),
}) {
  if (platform !== "darwin") return { menuItems: () => [], close: () => {} };
  let menu = null;
  const memory = createScreenMemory({
    files: screenMemoryFiles(path.join(app.getPath("userData"), "screen-memory")),
    reader,
    permitted: () => accessibilityStatus(systemPreferences) === "granted",
    available: () => screenMemorySwitchedOn(configFile),
    connection: { executable: process.execPath, script: fileURLToPath(new URL("./screen-memory-tools.mjs", import.meta.url)) },
    changed: () => menu.refresh(),
    log,
  });
  menu = createScreenMemoryMenu({ memory, Tray, Menu, nativeImage, dialog, iconPath, requestAccessibility, changed });
  for (const [reason, leaving, returning] of [["lock", "lock-screen", "unlock-screen"], ["sleep", "suspend", "resume"]]) {
    powerMonitor.on(leaving, () => memory.setAway(reason, true));
    powerMonitor.on(returning, () => memory.setAway(reason, false));
  }
  try {
    memory.start();
    menu.sync();
  } catch (error) {
    log(`screen memory did not start: ${error?.code ?? error?.name ?? "error"}`);
  }
  return {
    memory,
    menuItems: menu.menuItems,
    close() {
      memory.close();
      menu.destroy();
    },
  };
}
