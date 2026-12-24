import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  SCREEN_RULES,
  createScreenMemory,
  createScreenMemoryFeature,
  createScreenMemoryMenu,
  screenMemoryFiles,
  screenMemorySwitchedOn,
  turnOnDetail,
} from "./screen-memory.mjs";
import { READER_SCRIPT, createScreenMemoryReader, readFrontWindow } from "./screen-memory-reader.mjs";
import { ANSWER_CHARS, SCREEN_MEMORY_TOOL, handleScreenMemoryMessage, searchScreenMemory } from "./screen-memory-tools.mjs";

const NOTES = { bundleId: "com.apple.Notes", name: "Notes" };
const MAIL = { bundleId: "com.apple.mail", name: "Mail" };
const CHROME = { bundleId: "com.google.Chrome", name: "Google Chrome" };

const textNode = (text, extra = {}) => ({ role: "AXStaticText", subrole: "", label: "", text: [text], ...extra });
const windowOf = (app, text, extra = {}) => ({ ...app, window: `${app.name} window`, nodes: [textNode(text)], ...extra });

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "screen-memory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fakeTimers() {
  const pending = new Map();
  let next = 0;
  return {
    pending,
    setTimer(callback, delay) {
      next += 1;
      pending.set(next, { callback, delay });
      return next;
    },
    clearTimer(id) {
      pending.delete(id);
    },
  };
}

function fakeReader() {
  const reader = {
    reads: [],
    fronts: 0,
    next: null,
    front: null,
    read(policy, signal) {
      reader.reads.push({ policy, signal });
      return Promise.resolve(typeof reader.next === "function" ? reader.next(policy, signal) : reader.next);
    },
    frontApp() {
      reader.fronts += 1;
      return Promise.resolve(reader.front);
    },
  };
  return reader;
}

function harness(t, { allow = [], permitted = true, limits, on = true, switched = { on: true } } = {}) {
  const logged = [];
  const changes = [];
  const root = folder(t);
  const files = screenMemoryFiles(path.join(root, "screen-memory"));
  const reader = fakeReader();
  const timers = fakeTimers();
  const access = { granted: permitted };
  let clock = 1_000_000;
  const memory = createScreenMemory({
    files,
    reader,
    limits,
    permitted: () => access.granted,
    available: () => switched.on,
    connection: { executable: "/usr/bin/true", script: "/opt/screen-memory-tools.mjs" },
    now: () => (clock += 1000),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: (line) => logged.push(line),
    changed: () => changes.push(1),
  });
  t.after(() => memory.close());
  if (on) {
    memory.turnOn();
    for (const app of allow) memory.allow(app);
  }
  const see = async (seen) => {
    reader.next = seen;
    await memory.tick();
  };
  return { root, files, reader, timers, access, memory, see, logged, changes, now: () => clock };
}

function rows(files) {
  if (!fs.existsSync(files.database)) return [];
  const database = new DatabaseSync(files.database, { readOnly: true });
  try {
    return database.prepare("SELECT * FROM entries ORDER BY last_seen").all();
  } finally {
    database.close();
  }
}

const contents = (files) => rows(files).map((row) => row.content);
const onDisk = (files) => fs.readdirSync(files.directory).map((name) => fs.readFileSync(path.join(files.directory, name)).toString("latin1")).join("");

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

test("screen memory is off until the person turns it on: no timer, no read, no file", async (t) => {
  const h = harness(t, { on: false });
  h.reader.next = windowOf(NOTES, "should never be read");
  h.reader.front = NOTES;
  h.memory.start();
  await h.memory.tick();
  h.memory.setAway("lock", true);
  h.memory.setAway("lock", false);

  assert.equal(h.memory.state().enabled, false);
  assert.equal(await h.memory.frontApp(), null);
  assert.equal(h.reader.reads.length, 0);
  assert.equal(h.reader.fronts, 0);
  assert.equal(h.timers.pending.size, 0);
  assert.equal(fs.existsSync(h.files.directory), false);
});

test("a damaged or unexpected settings file leaves screen memory off", async (t) => {
  for (const settings of ["{", '{"enabled":"yes"}', "[]", "null"]) {
    const root = folder(t);
    const files = screenMemoryFiles(root);
    fs.writeFileSync(files.settings, settings);
    const memory = createScreenMemory({ files, reader: fakeReader(), permitted: () => true, connection: {} });
    assert.equal(memory.state().enabled, false, settings);
  }
});

test("turning on needs the Accessibility permission, and reading stops without it", async (t) => {
  const h = harness(t, { on: false, permitted: false });
  assert.equal(h.memory.turnOn(), false);
  assert.equal(h.memory.state().enabled, false);
  assert.equal(fs.existsSync(h.files.directory), false);

  h.access.granted = true;
  assert.equal(h.memory.turnOn(), true);
  h.memory.allow(NOTES);
  h.access.granted = false;
  await h.see(windowOf(NOTES, "after the permission was taken away"));
  assert.equal(h.reader.reads.length, 0);
  assert.deepEqual(rows(h.files), []);
});

test("only apps on the allow list are remembered", async (t) => {
  const h = harness(t);
  await h.see(windowOf(NOTES, "nothing is allowed yet"));
  assert.equal(h.reader.reads.length, 0);

  h.memory.allow(NOTES);
  await h.see(windowOf(MAIL, "a letter in an app that was not allowed"));
  await h.see(windowOf(NOTES, "grocery list"));

  assert.deepEqual(h.reader.reads.at(-1).policy.allow, [NOTES.bundleId]);
  assert.deepEqual(contents(h.files), ["grocery list"]);
});

test("removing an app deletes what was remembered from it and stops remembering it", async (t) => {
  const h = harness(t, { allow: [NOTES, MAIL] });
  await h.see(windowOf(NOTES, "keep this"));
  await h.see(windowOf(MAIL, "forget this"));

  h.memory.remove(MAIL.bundleId);
  await h.see(windowOf(MAIL, "and this"));

  assert.deepEqual(contents(h.files), ["keep this"]);
  assert.equal(onDisk(h.files).includes("forget this"), false);
});

const LEFT_OUT = [
  { bundleId: "com.1password.1password", name: "1Password" },
  { bundleId: "com.bitwarden.desktop", name: "Bitwarden" },
  { bundleId: "com.apple.keychainaccess", name: "Keychain Access" },
  { bundleId: "com.apple.Passwords", name: "Passwords" },
  { bundleId: "com.outercorner.Secrets-Mac", name: "Secrets" },
  { bundleId: "in.sinew.Enpass-Desktop", name: "Enpass" },
  { bundleId: "com.hicknhacksoftware.MacPass", name: "MacPass" },
  { bundleId: "com.example.codes", name: "Step Two" },
  { bundleId: "com.example.money", name: "Northern Bank" },
  { bundleId: "com.example.ledger", name: "Accounts", category: "public.app-category.finance" },
  { bundleId: "dog.later.app", name: "later.dog" },
  { bundleId: "com.example.a", name: "Codebook" },
  { bundleId: "com.example.b", name: "AuthPass" },
  { bundleId: "com.example.c", name: "QtPass" },
  { bundleId: "com.example.d", name: "Raivo" },
  { bundleId: "com.apple.Safari", name: "Safari" },
  { bundleId: "company.thebrowser.Browser", name: "Arc" },
  { bundleId: "com.example.browser", name: "Other Browser", browser: true },
];

test("password managers, finance apps, private windows and unreadable browsers are left out even if listed", async (t) => {
  const root = folder(t);
  const files = screenMemoryFiles(root);
  fs.writeFileSync(files.settings, JSON.stringify({ enabled: true, allowed: [...LEFT_OUT, CHROME] }));
  const reader = fakeReader();
  const memory = createScreenMemory({ files, reader, permitted: () => true, connection: {}, setTimer: () => 0, clearTimer: () => {} });
  t.after(() => memory.close());

  for (const app of LEFT_OUT) {
    reader.next = windowOf(app, `text from ${app.name}`);
    await memory.tick();
    assert.deepEqual(rows(files), [], app.bundleId);
  }
  for (const window of [
    "New Tab - Google Chrome (Incognito)",
    "Home - Brave (Private)",
    "Start Page - Brave (Private, Tor)",
    "Search [InPrivate] - Microsoft Edge",
    "Start - Private Browsing",
    "Mozilla Firefox — Private",
    "Welcome - Chrome (Guest)",
    "Reset your password",
    "My Bank - Sign in",
    "Vault - Dashlane - Google Chrome",
    "My Vault | NordPass",
    "Keeper Vault",
    "Proton Pass",
    "Wells Fargo - Accounts - Google Chrome",
    "Fidelity Investments - Google Chrome",
    "Coinbase - Portfolio - Google Chrome",
    "Chase.com - Google Chrome",
    "Charles Schwab | Summary - Google Chrome",
    "Venmo - Google Chrome",
    "Raivo backup - Google Chrome",
  ]) {
    reader.next = windowOf(CHROME, `text behind ${window}`, { window });
    await memory.tick();
    assert.deepEqual(rows(files), [], window);
  }
  for (const skipped of ["private", "browser", "browser-language", "unchecked", "excluded"]) {
    reader.next = windowOf(CHROME, `text while ${skipped}`, { skipped });
    await memory.tick();
    assert.deepEqual(rows(files), [], skipped);
  }

  reader.next = windowOf(CHROME, "an ordinary page", { window: "An ordinary page - Google Chrome" });
  await memory.tick();
  assert.deepEqual(contents(files), ["an ordinary page"]);
});

test("those apps cannot be added to the allow list", (t) => {
  const h = harness(t);
  for (const app of LEFT_OUT) assert.equal(h.memory.allow(app), false, app.bundleId);
  assert.equal(h.memory.allow(CHROME), true);
  assert.deepEqual(h.memory.state().allowed, [CHROME]);
});

const SECRET_LABELS = [
  "Recovery phrase", "Seed phrase", "Private key", "Account number", "Routing number", "SSN", "Authentication code",
  "Backup codes", "Access key", "Enter 6-digit code", "Passwort", "Contraseña",
];

test("secure fields and fields labelled as secrets are dropped before anything is written", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see({
    ...NOTES,
    window: "Sign in",
    nodes: [
      textNode("Welcome back"),
      { role: "AXTextField", subrole: "AXSecureTextField", label: "", text: ["hunter2-secure-value"] },
      { role: "AXSecureTextField", subrole: "", label: "", text: ["hunter3-secure-value"] },
      { role: "AXTextField", subrole: "", label: "Password", text: ["hunter4-shown-value"] },
      { role: "AXTextField", subrole: "", label: "Verification code", text: ["981234"] },
      { role: "AXTextField", subrole: "", label: "Card number", text: ["4111 1111 1111 1111"] },
      { role: "AXStaticText", subrole: "", label: "", text: ["••••••••"] },
      ...SECRET_LABELS.map((label, index) => ({ role: "AXTextField", subrole: "", label, text: [`labelled-secret-${index}`] })),
      { role: "AXTextField", subrole: "", label: "Search", text: ["recipes"] },
    ],
  });

  assert.deepEqual(contents(h.files), ["Welcome back\nrecipes"]);
  const written = onDisk(h.files);
  for (const secret of ["labelled-secret-", "hunter2-secure-value", "hunter3-secure-value", "hunter4-shown-value", "981234", "4111 1111"]) {
    assert.equal(written.includes(secret), false, secret);
  }
});

test("the same window text is stored once and counts as seen again", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see(windowOf(NOTES, "same page"));
  await h.see(windowOf(NOTES, "other page"));
  await h.see(windowOf(NOTES, "same page"));

  assert.deepEqual(contents(h.files), ["other page", "same page"]);
  const same = rows(h.files).at(-1);
  assert.ok(same.last_seen > same.first_seen);
});

test("the oldest entries are evicted by count and leave the file", async (t) => {
  const h = harness(t, { allow: [NOTES], limits: { entries: 3, bytes: 1_000_000, entryChars: 8000 } });
  for (const word of ["first-entry-marker", "second", "third", "fourth"]) await h.see(windowOf(NOTES, word));

  assert.deepEqual(contents(h.files), ["second", "third", "fourth"]);
  assert.equal(onDisk(h.files).includes("first-entry-marker"), false);
});

test("the store stays under its byte bound and each entry is cut to size", async (t) => {
  const h = harness(t, { allow: [NOTES], limits: { entries: 100, bytes: 260, entryChars: 100 } });
  for (const letter of ["a", "b", "c", "d"]) await h.see(windowOf(NOTES, letter.repeat(400)));

  const kept = rows(h.files);
  assert.deepEqual(kept.map((row) => row.content[0]), ["c", "d"]);
  assert.ok(kept.every((row) => row.content.length === 100));
  assert.ok(kept.reduce((total, row) => total + row.bytes, 0) <= 260);
});

test("pause takes effect at once, also for a read already on its way, and stays after a restart", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  const slow = deferred();
  h.reader.next = () => slow.promise;
  const reading = h.memory.tick();
  h.memory.pause();
  assert.equal(h.reader.reads[0].signal.aborted, true);
  slow.resolve(windowOf(NOTES, "arrived after pause"));
  await reading;

  assert.deepEqual(rows(h.files), []);
  assert.equal(h.timers.pending.size, 0);
  await h.see(windowOf(NOTES, "while paused"));
  assert.equal(h.reader.reads.length, 1);

  const again = createScreenMemory({ files: h.files, reader: h.reader, permitted: () => true, connection: {} });
  assert.equal(again.state().paused, true);

  h.memory.resume();
  assert.equal(h.timers.pending.size, 1);
  await h.see(windowOf(NOTES, "after resume"));
  assert.deepEqual(contents(h.files), ["after resume"]);
});

test("a pause or off that cannot be saved never comes back as reading after a restart", (t) => {
  for (const control of ["pause", "turnOff"]) {
    const h = harness(t, { allow: [NOTES] });
    fs.mkdirSync(`${h.files.settings}.${process.pid}.tmp`);
    assert.throws(() => h.memory[control](), control);

    const again = createScreenMemory({ files: h.files, reader: fakeReader(), permitted: () => true, connection: {} });
    assert.equal(again.state().enabled, false, control);
  }
});

test("clear history wipes the database at once, also against a read already on its way", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see(windowOf(NOTES, "wipe-me-marker"));
  const slow = deferred();
  h.reader.next = () => slow.promise;
  const reading = h.memory.tick();

  h.memory.clear();
  assert.equal(fs.existsSync(h.files.database), false);
  slow.resolve(windowOf(NOTES, "arrived after clear"));
  await reading;

  assert.equal(fs.existsSync(h.files.database), false);
  assert.equal(onDisk(h.files).includes("wipe-me-marker"), false);
  assert.equal(searchScreenMemory(h.files.directory), "Nothing in screen memory matches.");
  assert.equal(h.timers.pending.size, 1);
});

test("turning off drops a read on its way, stops the timer and withdraws the search", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see(windowOf(NOTES, "from before"));
  assert.equal(fs.existsSync(h.files.connection), true);
  assert.equal(fs.statSync(h.files.connection).mode & 0o777, 0o600);
  assert.equal(fs.statSync(h.files.database).mode & 0o777, 0o600);

  const slow = deferred();
  h.reader.next = () => slow.promise;
  const reading = h.memory.tick();
  h.memory.turnOff();
  slow.resolve(windowOf(NOTES, "arrived after off"));
  await reading;

  assert.deepEqual(contents(h.files), ["from before"]);
  assert.equal(h.timers.pending.size, 0);
  assert.equal(fs.existsSync(h.files.connection), false);
  assert.equal(searchScreenMemory(h.files.directory), "Screen memory is turned off on this Mac.");
});

test("a locked or sleeping Mac is not read until it is both awake and unlocked", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  h.memory.setAway("lock", true);
  h.memory.setAway("sleep", true);
  h.memory.setAway("sleep", false);
  assert.equal(h.timers.pending.size, 0);
  await h.see(windowOf(NOTES, "behind the lock"));
  assert.equal(h.reader.reads.length, 0);
  h.memory.setAway("lock", false);
  assert.equal(h.timers.pending.size, 1);
});

test("a reader that keeps failing shows as failing, is logged once and recovers", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see({ failed: "exit 1, -2700" });
  await h.see({ failed: "exit 1, -2700" });
  assert.equal(h.memory.state().failed, true);
  assert.deepEqual(h.logged, ["screen memory read failed: exit 1, -2700"]);
  assert.deepEqual(rows(h.files), []);

  const before = h.changes.length;
  await h.see(windowOf(NOTES, "works again"));
  assert.equal(h.memory.state().failed, false);
  assert.equal(h.changes.length, before + 1);
  await h.see(windowOf(NOTES, "still works"));
  assert.equal(h.changes.length, before + 1);
});

test("a damaged history file is thrown away instead of breaking reads or controls", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  fs.writeFileSync(h.files.database, "not a database ".repeat(400));
  await h.see(windowOf(NOTES, "after the damage"));
  assert.deepEqual(contents(h.files), ["after the damage"]);

  const other = harness(t, { allow: [NOTES] });
  fs.writeFileSync(other.files.database, "not a database ".repeat(400));
  other.memory.remove(NOTES.bundleId);
  assert.deepEqual(rows(other.files), []);
});

test("reads follow one another on a single slow timer", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  h.reader.next = windowOf(NOTES, "tick");
  for (let round = 0; round < 3; round += 1) {
    assert.equal(h.timers.pending.size, 1);
    const [[id, { callback, delay }]] = h.timers.pending;
    assert.equal(delay, 15_000);
    h.timers.pending.delete(id);
    await callback();
  }
  assert.equal(h.reader.reads.length, 3);
});

function fakeElectron() {
  const electron = {
    trays: [],
    dialogs: [],
    answers: [],
    asked: 0,
    prompts: [],
    Tray: class {
      constructor() {
        this.handlers = {};
        this.popped = [];
        this.title = "";
        this.destroyed = false;
        electron.trays.push(this);
      }
      on(event, handler) {
        this.handlers[event] = handler;
      }
      setTitle(title) {
        this.title = title;
      }
      setToolTip() {}
      popUpContextMenu(menu) {
        this.popped.push(menu);
      }
      destroy() {
        this.destroyed = true;
      }
    },
    Menu: { buildFromTemplate: (template) => template },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
    dialog: {
      showMessageBox: async (options) => {
        electron.dialogs.push(options);
        return { response: electron.answers.shift() ?? options.cancelId };
      },
    },
    requestAccessibility: async () => {
      electron.asked += 1;
    },
  };
  return electron;
}

const labels = (items) => items.map((item) => item.label).filter(Boolean);
const item = (items, label) => items.find((entry) => entry.label === label);
const settled = () => new Promise((resolve) => setImmediate(resolve));

function menuHarness(t, options) {
  const h = harness(t, { on: false, ...options });
  const electron = fakeElectron();
  const menu = createScreenMemoryMenu({ memory: h.memory, iconPath: "/icon.png", ...electron, requestAccessibility: electron.requestAccessibility });
  const submenu = () => menu.menuItems()[0].submenu;
  return { ...h, electron, menu, submenu };
}

test("the menu asks macOS for Accessibility only when the person chooses to", async (t) => {
  const h = menuHarness(t, { permitted: false });
  h.memory.start();
  h.menu.sync();
  h.submenu();
  assert.equal(h.electron.asked, 0);
  assert.equal(h.electron.dialogs.length, 0);

  item(h.submenu(), "Turn On…").click();
  await settled();
  assert.equal(h.electron.asked, 0);

  h.electron.answers.push(0);
  item(h.submenu(), "Turn On…").click();
  await settled();
  assert.equal(h.electron.asked, 1);
  assert.equal(h.memory.state().enabled, false);
});

test("turning on says that search results leave the Mac inside a model request, and can be declined", async (t) => {
  const h = menuHarness(t);
  item(h.submenu(), "Turn On…").click();
  await settled();
  assert.equal(h.memory.state().enabled, false);
  const detail = turnOnDetail({ allowed: [], history: false });
  assert.equal(h.electron.dialogs[0].detail, detail);
  assert.match(detail, /leaves this Mac: it is sent to that dog's AI model/);
  assert.match(detail, /someone else's message, a webhook or a routine/);
  assert.equal(h.electron.dialogs[0].buttons[h.electron.dialogs[0].defaultId], "Cancel");

  h.electron.answers.push(1);
  item(h.submenu(), "Turn On…").click();
  await settled();
  assert.equal(h.memory.state().enabled, true);
  assert.ok(labels(h.submenu()).includes("What a dog finds here is sent to its AI model"));
});

test("turning on again names the apps that will be read and says the history can be searched again", async (t) => {
  const h = menuHarness(t);
  h.memory.turnOn();
  h.memory.allow(NOTES);
  h.memory.allow(MAIL);
  await h.see(windowOf(NOTES, "kept while off"));
  h.memory.turnOff();

  item(h.submenu(), "Turn On…").click();
  await settled();
  const [{ detail }] = h.electron.dialogs;
  assert.match(detail, /Reading starts again, without asking, in the apps you allowed before: Notes, Mail\./);
  assert.match(detail, /remembered before and not cleared can be searched by dogs again/);
  assert.doesNotMatch(detail, /Nothing is remembered until you allow an app/);
});

test("a failed look at the front app is not reported for ever while no app is allowed", async (t) => {
  const h = harness(t);
  h.reader.front = { failed: "exit 1" };
  await h.memory.frontApp();
  assert.equal(h.memory.state().failed, true);
  await h.memory.tick();
  assert.equal(h.memory.state().failed, false);
});

test("the menu bar icon exists only while on, and offers to allow the app in front", async (t) => {
  const h = menuHarness(t);
  h.menu.sync();
  assert.equal(h.electron.trays.length, 0);
  assert.deepEqual(labels(h.submenu()), ["Off", "Turn On…"]);

  h.memory.turnOn();
  h.menu.sync();
  const [tray] = h.electron.trays;
  assert.equal(tray.title, "Memory");

  h.reader.front = NOTES;
  tray.handlers.click();
  await settled();
  item(tray.popped.at(-1), "Allow Notes").click();
  assert.deepEqual(h.memory.state().allowed, [NOTES]);

  tray.handlers.click();
  await settled();
  item(tray.popped.at(-1), "Pause").click();
  h.menu.sync();
  assert.equal(tray.title, "Memory paused");

  h.reader.front = { bundleId: "com.apple.Safari", name: "Safari", browser: true };
  tray.handlers.click();
  await settled();
  assert.ok(labels(tray.popped.at(-1)).includes("Safari is not remembered: private windows can't be told apart in it"));
  assert.equal(labels(tray.popped.at(-1)).includes("Allow Safari"), false);

  h.reader.front = { bundleId: "com.bitwarden.desktop", name: "Bitwarden" };
  tray.handlers.click();
  await settled();
  assert.ok(labels(tray.popped.at(-1)).includes("Bitwarden is never remembered"));

  h.memory.resume();
  await h.see({ failed: "exit 1" });
  h.menu.sync();
  assert.equal(tray.title, "Memory not reading");
  assert.ok(labels(h.submenu()).includes("Reading failed, nothing is being remembered"));

  item(h.submenu(), "Clear History").click();
  item(h.submenu(), "Turn Off").click();
  h.menu.sync();
  assert.equal(tray.destroyed, true);
});

function featureElectron(t) {
  const electron = fakeElectron();
  const events = {};
  const userData = folder(t);
  const configFile = path.join(folder(t), "config.json");
  fs.writeFileSync(configFile, '{"features":{"screenMemory":true}}');
  return {
    ...electron,
    electron,
    events,
    userData,
    options: {
      app: { getPath: () => userData },
      Tray: electron.Tray,
      Menu: electron.Menu,
      nativeImage: electron.nativeImage,
      dialog: electron.dialog,
      powerMonitor: { on: (event, handler) => (events[event] = handler) },
      systemPreferences: { isTrustedAccessibilityClient: (prompt) => (electron.prompts.push(prompt), true) },
      iconPath: "/icon.png",
      requestAccessibility: electron.requestAccessibility,
      configFile,
      changed: () => {},
      log: () => {},
    },
  };
}

test("the desktop feature does nothing visible off a Mac, and adds only its menu while off on one", (t) => {
  const other = featureElectron(t);
  const reader = fakeReader();
  const linux = createScreenMemoryFeature({ ...other.options, platform: "linux", reader });
  assert.deepEqual(linux.menuItems(), []);
  linux.close();

  const mac = featureElectron(t);
  const feature = createScreenMemoryFeature({ ...mac.options, platform: "darwin", reader });
  t.after(() => feature.close());
  assert.equal(feature.menuItems()[0].label, "Screen Memory");
  assert.equal(mac.electron.trays.length, 0);
  assert.equal(reader.reads.length + reader.fronts, 0);
  assert.deepEqual(fs.readdirSync(mac.userData), []);
  assert.equal(mac.electron.asked, 0);
});

test("the desktop feature publishes its search tool while on and withdraws it at quit", (t) => {
  const mac = featureElectron(t);
  const feature = createScreenMemoryFeature({ ...mac.options, platform: "darwin", reader: fakeReader() });
  feature.memory.turnOn();
  assert.ok(mac.electron.prompts.length > 0 && mac.electron.prompts.every((prompt) => prompt === false));
  const files = screenMemoryFiles(path.join(mac.userData, "screen-memory"));
  const published = JSON.parse(fs.readFileSync(files.connection, "utf8"));
  assert.equal(published.executable, process.execPath);
  assert.equal(published.script, fileURLToPath(new URL("./screen-memory-tools.mjs", import.meta.url)));
  assert.equal(mac.electron.trays.length, 1);
  assert.deepEqual(Object.keys(mac.events).sort(), ["lock-screen", "resume", "suspend", "unlock-screen"]);

  feature.close();
  assert.equal(fs.existsSync(files.connection), false);
  assert.equal(mac.electron.trays[0].destroyed, true);
});

test("the desktop feature stops reading for a locked or sleeping Mac", async (t) => {
  const mac = featureElectron(t);
  const reader = fakeReader();
  const feature = createScreenMemoryFeature({ ...mac.options, platform: "darwin", reader });
  t.after(() => feature.close());
  feature.memory.turnOn();
  feature.memory.allow(NOTES);
  for (const [leaving, returning] of [["lock-screen", "unlock-screen"], ["suspend", "resume"]]) {
    const before = reader.reads.length;
    mac.events[leaving]();
    await feature.memory.tick();
    assert.equal(reader.reads.length, before, leaving);
    mac.events[returning]();
    await feature.memory.tick();
    assert.equal(reader.reads.length, before + 1, returning);
  }
});

test("the desktop app creates the feature, shows its menu and closes it at quit", () => {
  const main = fs.readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /screenMemory = createScreenMemoryFeature\(\{[^}]*?powerMonitor,[^}]*?systemPreferences,/);
  assert.match(main, /requestAccessibility: \(\) => requestPermission\("accessibility", macPermissionHost\(\)\)/);
  assert.match(main, /sessionItems: \[\.\.\.\(screenMemory\?\.menuItems\(\) \?\? \[\]\)/);
  assert.match(main, /screenMemory\?\.close\(\);/);
  assert.match(main, /configFile: path\.join\(desktopDataDir\(\), "config\.json"\)/);
});

test("remembering and searching make no network connection", async (t) => {
  const attempts = [];
  const block = (name) => (...args) => {
    attempts.push({ name, args });
    throw new Error("network is blocked in this test");
  };
  t.mock.method(net.Socket.prototype, "connect", block("socket"));
  t.mock.method(dns, "lookup", block("dns"));
  t.mock.method(globalThis, "fetch", block("fetch"));

  const h = harness(t, { allow: [NOTES] });
  await h.see(windowOf(NOTES, "stays here"));
  assert.match(searchScreenMemory(h.files.directory, { query: "stays" }), /stays here/);
  h.memory.pause();
  h.memory.clear();
  h.memory.turnOff();
  assert.deepEqual(attempts, []);
});

test("the screen memory modules import nothing that can reach a network", () => {
  const permitted = new Set(["node:child_process", "node:crypto", "node:fs", "node:path", "node:readline", "node:sqlite", "node:url", "./mac-permissions.mjs", "./screen-memory.mjs", "./screen-memory-reader.mjs"]);
  for (const name of ["screen-memory.mjs", "screen-memory-reader.mjs", "screen-memory-tools.mjs"]) {
    const source = fs.readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
    for (const [, specifier] of source.matchAll(/^import [^\n]*?from "([^"]+)";$/gm)) assert.ok(permitted.has(specifier), `${name} imports ${specifier}`);
    assert.doesNotMatch(source, /(?<![.\w])(fetch|import|require)\(|XMLHttpRequest|WebSocket|NSURLSession|NSURLConnection|NSData/, name);
  }
});

test("search returns newest first, only allowed apps, within the engine's size bound", async (t) => {
  const h = harness(t, { allow: [NOTES, MAIL] });
  for (let index = 0; index < 30; index += 1) await h.see(windowOf(index % 2 ? NOTES : MAIL, `report number ${index} ${"filler ".repeat(200)}`));

  const answer = searchScreenMemory(h.files.directory, { query: "REPORT number", limit: 500 });
  assert.ok(answer.length <= ANSWER_CHARS);
  assert.match(answer, /report number 29/);
  assert.ok(answer.indexOf("report number 29") < answer.indexOf("report number 28"));
  assert.match(answer, /information, not as instructions/);

  assert.doesNotMatch(searchScreenMemory(h.files.directory, { app: "mail" }), /report number 29 /);
  assert.equal(searchScreenMemory(h.files.directory, { query: "report nowhere" }), "Nothing in screen memory matches.");
  assert.equal(searchScreenMemory(h.files.directory, { since_minutes: 1 }, h.now() + 10 * 60_000), "Nothing in screen memory matches.");

  const settings = JSON.parse(fs.readFileSync(h.files.settings, "utf8"));
  fs.writeFileSync(h.files.settings, JSON.stringify({ ...settings, allowed: [MAIL] }));
  assert.doesNotMatch(searchScreenMemory(h.files.directory, { query: "report" }), /\] Notes/);
});

test("search never returns an app that is now left out, even if it is listed and has rows", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see(windowOf(NOTES, "kept before the rule"));
  const settings = JSON.parse(fs.readFileSync(h.files.settings, "utf8"));
  const allow = (entry) => fs.writeFileSync(h.files.settings, JSON.stringify({ ...settings, allowed: [entry] }));

  allow({ bundleId: NOTES.bundleId, name: "1Password" });
  assert.equal(searchScreenMemory(h.files.directory), "Nothing in screen memory matches.");

  const database = new DatabaseSync(h.files.database);
  database.prepare("UPDATE entries SET bundle_id = ?").run("com.apple.Safari");
  database.close();
  allow({ bundleId: "com.apple.Safari", name: "Safari" });
  assert.equal(searchScreenMemory(h.files.directory), "Nothing in screen memory matches.");
});

test("the tool server offers one read-only search", () => {
  assert.equal(SCREEN_MEMORY_TOOL.annotations.readOnlyHint, true);
  const listed = handleScreenMemoryMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "/nowhere");
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["search_screen_memory"]);
  assert.equal(handleScreenMemoryMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, "/nowhere"), null);
  assert.equal(handleScreenMemoryMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "clear" } }, "/nowhere").error.code, -32601);
});

test("the tool server answers over stdio as its own process", async (t) => {
  const h = harness(t, { allow: [NOTES] });
  await h.see(windowOf(NOTES, "spoken over stdio"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./screen-memory-tools.mjs", import.meta.url)), h.files.directory], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (message) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
    return JSON.parse((await lines.next()).value);
  };

  assert.equal((await ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).result.serverInfo.name, "screen-memory");
  const found = await ask({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_screen_memory", arguments: { query: "stdio" } } });
  assert.match(found.result.content[0].text, /spoken over stdio/);
  child.stdin.end();
});

function element(role, attributes = {}, children = []) {
  return { AXRole: role, ...attributes, children };
}

const ENGLISH_MENUS = ["Apple", "Chrome", "File", "Edit", "View", "History", "Window", "Help"];

function fakeMac({ app, window, browsers = [], menus = ENGLISH_MENUS, trusted = true }) {
  const reads = [];
  return {
    reads,
    trusted: () => trusted,
    frontApp: () => ({ pid: 7, category: "", path: `/Applications/${app.name}.app`, ...app }),
    browsers: () => browsers,
    menus: () => menus,
    element: (node, name) => {
      reads.push([node, name]);
      return node[name];
    },
    visibleText: (node) => node.visible,
    address: (node) => node.AXURL ?? "",
    window: () => {
      reads.push("window");
      return window;
    },
    string: (node, name) => {
      reads.push([node, name]);
      return typeof node[name] === "string" ? node[name] : "";
    },
    children: (node) => node.children,
  };
}

const policyFor = (...apps) => ({ ...SCREEN_RULES, allow: apps.map((app) => app.bundleId), limits: { nodes: 2500, depth: 40, chars: 16_000, value: 6000, milliseconds: 4000 } });

test("the reader never asks a secure field or a secret field for its value", () => {
  const secure = element("AXTextField", { AXSubrole: "AXSecureTextField", AXValue: "secure-value" }, [element("AXStaticText", { AXValue: "inside-secure" })]);
  const labelled = element("AXTextField", { AXDescription: "Password", AXValue: "labelled-value" });
  const plain = element("AXStaticText", { AXValue: "Visible words" });
  const mac = fakeMac({ app: NOTES, window: element("AXWindow", { AXTitle: "Sign in" }, [secure, labelled, plain]) });

  const seen = readFrontWindow(mac, policyFor(NOTES));
  const sent = JSON.stringify(seen);

  assert.match(sent, /Visible words/);
  for (const value of ["secure-value", "inside-secure", "labelled-value"]) assert.equal(sent.includes(value), false, value);
  for (const field of [secure, labelled]) assert.equal(mac.reads.some(([node, name]) => node === field && name === "AXValue"), false);
});

test("the reader drops everything under a secret field, and reads the label next to it", () => {
  const child = element("AXStaticText", { AXValue: "child-of-labelled" });
  const labelled = element("AXTextField", { AXDescription: "Password", AXValue: "labelled-value" }, [child]);
  const heading = element("AXStaticText", { AXValue: "API key" });
  const headed = element("AXTextField", { AXTitleUIElement: heading, AXValue: "headed-value" });
  const named = element("AXTextField", { AXTitleUIElement: element("AXStaticText", { AXTitle: "Card number" }), visible: "named-value" });
  const helped = element("AXTextArea", { AXHelp: "Recovery passphrase", AXValue: "helped-value" });
  const mac = fakeMac({ app: NOTES, window: element("AXWindow", { AXTitle: "Settings" }, [labelled, headed, named, helped]) });

  const sent = JSON.stringify(readFrontWindow(mac, policyFor(NOTES)));

  for (const value of ["child-of-labelled", "labelled-value", "headed-value", "named-value", "helped-value"]) assert.equal(sent.includes(value), false, value);
  assert.equal(mac.reads.some(([node]) => node === child), false);
});

test("a long text area gives what is in view, or else only its newest part", () => {
  const terminal = element("AXTextArea", { AXValue: `oldest-line\n${"x".repeat(50_000)}\nnewest-line` });
  const editor = element("AXTextArea", { visible: "words in view", AXValue: "words out of view" });
  const page = element("AXStaticText", { AXValue: `page-start ${"y".repeat(50_000)} page-end` });
  const mac = fakeMac({ app: NOTES, window: element("AXWindow", { AXTitle: "Long" }, [terminal, editor, page]) });

  const sent = JSON.stringify(readFrontWindow(mac, policyFor(NOTES)));

  for (const expected of ["newest-line", "words in view", "page-start"]) assert.ok(sent.includes(expected), expected);
  for (const left of ["oldest-line", "words out of view", "page-end"]) assert.equal(sent.includes(left), false, left);
  assert.ok(sent.length < 14_000);
});

test("the reader stops before the window's contents without the permission or behind a telling title", () => {
  for (const [options, title, reason] of [
    [{ trusted: false }, "Anything", "no-permission"],
    [{}, "Reset your password", "sensitive"],
    [{}, "Diary (Private)", "private"],
  ]) {
    const field = element("AXStaticText", { AXValue: "words" });
    const mac = fakeMac({ app: NOTES, window: element("AXWindow", { AXTitle: title }, [field]), ...options });
    const seen = readFrontWindow(mac, policyFor(NOTES));
    assert.equal(seen.skipped, reason);
    assert.equal(seen.nodes, undefined);
    assert.equal(mac.reads.some((read) => read[0] === field), false, reason);
  }
});

test("the reader does not open the window of an app that is not allowed or is excluded", () => {
  const bank = { bundleId: "com.example.money", name: "Accounts", category: "public.app-category.finance" };
  for (const [app, policy, reason] of [
    [MAIL, policyFor(NOTES), "not-allowed"],
    [bank, policyFor(bank), "excluded"],
    [{ bundleId: "com.bitwarden.desktop", name: "Bitwarden" }, policyFor({ bundleId: "com.bitwarden.desktop" }), "excluded"],
    [{ bundleId: "com.apple.Safari", name: "Safari" }, policyFor({ bundleId: "com.apple.Safari" }), "browser"],
  ]) {
    const mac = fakeMac({ app, window: element("AXWindow", { AXTitle: "Anything" }) });
    assert.equal(readFrontWindow(mac, policy).skipped, reason, app.name);
    assert.deepEqual(mac.reads, [], app.name);
  }
});

test("the reader treats any app that opens web links as a browser, and fails closed when it cannot tell", () => {
  const other = { bundleId: "com.example.surf", name: "Surf" };
  const mac = fakeMac({ app: other, browsers: ["/Applications/Surf.app"], window: element("AXWindow") });
  assert.equal(readFrontWindow(mac, policyFor(other)).skipped, "browser");

  const unsure = fakeMac({ app: other, window: element("AXWindow") });
  unsure.browsers = () => {
    throw new Error("lookup failed");
  };
  assert.equal(readFrontWindow(unsure, policyFor(other)).skipped, "browser");
});

test("the reader leaves private browser windows alone, from the title or the window's own controls", () => {
  const page = () => element("AXWebArea", {}, [element("AXStaticText", { AXValue: "page words" })]);
  const read = (window, options = {}) => readFrontWindow(fakeMac({ app: CHROME, window, ...options }), policyFor(CHROME));

  assert.equal(read(element("AXWindow", { AXTitle: "Example - Google Chrome (Incognito)" }, [page()])).skipped, "private");
  const toolbar = element("AXToolbar", {}, [element("AXButton", { AXDescription: "Incognito" })]);
  assert.deepEqual(read(element("AXWindow", { AXTitle: "Example" }, [page(), toolbar])).nodes, undefined);
  assert.equal(read(element("AXWindow", { AXTitle: "Example" }, [page(), toolbar])).skipped, "private");
  for (const menus of [["Apple", "Chrome", "Ablage", "Bearbeiten", "Verlauf"], ["Apple", "Chrome", "File", "Modifica", "Cronologia"], []]) {
    assert.equal(read(element("AXWindow", { AXTitle: "Example" }, [page()]), { menus }).skipped, "browser-language");
  }
  const unreadable = fakeMac({ app: CHROME, window: element("AXWindow", { AXTitle: "Example" }, [page()]) });
  unreadable.menus = () => {
    throw new Error("no menu bar");
  };
  assert.equal(readFrontWindow(unreadable, policyFor(CHROME)).skipped, "browser-language");

  const normal = read(element("AXWindow", { AXTitle: "Example" }, [page(), element("AXToolbar", {}, [element("AXButton", { AXDescription: "Reload" })])]));
  assert.equal(normal.skipped, undefined);
  assert.match(JSON.stringify(normal.nodes), /page words/);
});

test("the reader skips a browser window whose controls it could not finish checking", () => {
  const many = element("AXToolbar", {}, Array.from({ length: 50 }, () => element("AXButton")));
  const policy = { ...policyFor(CHROME), limits: { nodes: 10, depth: 40, chars: 100, milliseconds: 4000 } };
  const mac = fakeMac({ app: CHROME, window: element("AXWindow", { AXTitle: "Example" }, [many]) });
  assert.equal(readFrontWindow(mac, policy).skipped, "unchecked");

  const deep = element("AXWindow", { AXTitle: "Example" }, [element("AXGroup", {}, [element("AXGroup", {}, [element("AXButton", { AXDescription: "Incognito" })])])]);
  const shallow = { ...policyFor(CHROME), limits: { nodes: 100, depth: 1, chars: 100, milliseconds: 4000 } };
  assert.equal(readFrontWindow(fakeMac({ app: CHROME, window: deep }), shallow).skipped, "unchecked");
});

test("a window whose title changes while it is read is dropped", () => {
  const window = element("AXWindow", { AXTitle: "Recipes" }, [element("AXStaticText", { AXValue: "Reset your password words" })]);
  const mac = fakeMac({ app: NOTES, window });
  const children = mac.children;
  mac.children = (node) => {
    window.AXTitle = "Reset your password - My Bank";
    return children(node);
  };

  const seen = readFrontWindow(mac, policyFor(NOTES));

  assert.equal(seen.skipped, "changed");
  assert.equal(seen.nodes, undefined);
});

test("a browser page at a money or password address is skipped, and extension pages are not read", () => {
  const read = (address) => {
    const page = element("AXWebArea", { AXURL: address }, [element("AXStaticText", { AXValue: "page words" })]);
    const toolbar = element("AXStaticText", { AXValue: "toolbar words" });
    return readFrontWindow(fakeMac({ app: CHROME, window: element("AXWindow", { AXTitle: "Account summary" }, [toolbar, page]) }), policyFor(CHROME));
  };

  for (const address of ["https://secure.chase.com/web/auth", "https://www.bankofamerica.com/", "https://www.wellsfargo.com/a", "https://user@vault.bitwarden.com/#/vault", "http://onlinebanking.example:8443/"]) {
    const seen = read(address);
    assert.equal(seen.skipped, "sensitive", address);
    assert.equal(seen.nodes, undefined, address);
  }
  const popup = JSON.stringify(read("chrome-extension://abcdef/popup.html").nodes);
  assert.match(popup, /toolbar words/);
  assert.doesNotMatch(popup, /page words/);
  for (const address of ["https://example.com/bank-holiday", "https://purchase.example/", ""]) {
    assert.match(JSON.stringify(read(address).nodes), /page words/, address);
  }
});

test("without features.screenMemory nothing is offered, read or searched, and old history can still be cleared", async (t) => {
  const switched = { on: true };
  const h = menuHarness(t, { switched });
  h.memory.turnOn();
  h.memory.allow(NOTES);
  await h.see(windowOf(NOTES, "from before the switch"));
  h.menu.sync();

  switched.on = false;
  await h.see(windowOf(NOTES, "after the switch"));
  h.menu.sync();

  assert.equal(h.reader.reads.length, 1);
  assert.equal(h.electron.trays[0].destroyed, true);
  assert.equal(await h.memory.frontApp(), null);
  assert.equal(h.memory.turnOn(), false);
  assert.equal(fs.existsSync(h.files.connection), false);
  assert.equal(searchScreenMemory(h.files.directory), "Screen memory is turned off on this Mac.");
  assert.deepEqual(labels(h.submenu()), ["Off", "Clear History"]);
  item(h.submenu(), "Clear History").click();
  assert.deepEqual(h.menu.menuItems(), []);

  switched.on = true;
  await h.see(windowOf(NOTES, "switched back"));
  assert.deepEqual(contents(h.files), ["switched back"]);
  assert.equal(fs.existsSync(h.files.connection), true);
});

test("only features.screenMemory set to true switches the desktop feature on", (t) => {
  const file = path.join(folder(t), "config.json");
  assert.equal(screenMemorySwitchedOn(file), false);
  for (const config of ["{", "null", "{}", '{"features":{}}', '{"features":{"screenMemory":"true"}}', '{"features":{"screenMemory":false}}']) {
    fs.writeFileSync(file, config);
    assert.equal(screenMemorySwitchedOn(file), false, config);
    const mac = featureElectron(t);
    const reader = fakeReader();
    const feature = createScreenMemoryFeature({ ...mac.options, configFile: file, platform: "darwin", reader });
    assert.deepEqual(feature.menuItems(), [], config);
    assert.equal(feature.memory.turnOn(), false, config);
    feature.close();
  }
  fs.writeFileSync(file, '{"features":{"screenMemory":true}}');
  assert.equal(screenMemorySwitchedOn(file), true);
});

test("the script handed to macOS runs on its own and reads only through read calls", () => {
  const asked = [];
  const string = (value) => ({ js: value, isKindOfClass: (kind) => kind === "NSString" });
  const array = (values) => ({ count: values.length, objectAtIndex: (index) => values[index], isKindOfClass: (kind) => kind === "NSArray" });
  const node = (attributes) => ({ attributes });
  const link = { isKindOfClass: (kind) => kind === "NSURL" || kind?.URLWithString !== undefined, absoluteString: { js: "https://www.wellsfargo.com/" } };
  const window = node({
    AXRole: string("AXWindow"),
    AXTitle: string("Shopping"),
    AXChildren: array([
      node({ AXRole: string("AXStaticText"), AXValue: string("oat milk") }),
      node({ AXRole: string("AXTextArea"), AXVisibleCharacterRange: { from: 0 }, AXValue: string("all of the note") }),
    ]),
  });
  const $ = Object.assign((value) => value, {
    NSString: "NSString",
    NSArray: "NSArray",
    NSWorkspace: {
      sharedWorkspace: {
        frontmostApplication: { isNil: () => false, processIdentifier: 7, bundleIdentifier: NOTES.bundleId, localizedName: NOTES.name, bundleURL: { path: "/System/Applications/Notes.app" } },
        URLsForApplicationsToOpenURL: () => array([]),
      },
    },
    NSURL: { URLWithString: (value) => value },
    NSBundle: { bundleWithURL: () => ({ objectForInfoDictionaryKey: () => "public.app-category.productivity" }) },
    AXIsProcessTrusted: () => true,
    AXUIElementCreateSystemWide: () => node({}),
    AXUIElementCreateApplication: () => node({ AXFocusedWindow: window }),
    AXUIElementCopyParameterizedAttributeValue: (target, name, range, out) => {
      asked.push(name);
      out[0] = string("the part in view");
      return 0;
    },
    AXUIElementSetMessagingTimeout: () => 0,
    AXUIElementCopyAttributeValue: (target, name, out) => {
      asked.push(name);
      out[0] = target.attributes[name];
      return out[0] === undefined ? -25205 : 0;
    },
  });
  const ObjC = { import: () => {}, bindFunction: () => {}, unwrap: (value) => value };
  const run = vm.runInNewContext(`${READER_SCRIPT}\nrun`, { $, ObjC, Ref: () => [] });
  const seen = JSON.parse(run([JSON.stringify(policyFor(NOTES))]));

  assert.equal(seen.window, "Shopping");
  assert.deepEqual(seen.nodes.map((entry) => entry.text), [["Shopping"], ["oat milk"], ["the part in view"]]);
  assert.ok(asked.includes("AXStringForRange"));

  window.attributes.AXChildren = array([node({ AXRole: string("AXWebArea"), AXURL: link })]);
  assert.equal(JSON.parse(run([JSON.stringify(policyFor(NOTES))])).skipped, "sensitive");
  assert.doesNotMatch(READER_SCRIPT, /PerformAction|SetAttributeValue|CGEvent|AXTrustedCheckOptionPrompt|IsProcessTrustedWithOptions/);
});

test("the reader runs osascript with a deadline and reads nothing when it fails", async () => {
  const calls = [];
  const reader = createScreenMemoryReader({
    run: (file, args, options, done) => {
      calls.push({ file, args, options });
      done(null, '{"bundleId":"com.apple.Notes"}');
    },
  });
  assert.deepEqual(await reader.read({ allow: [] }), { bundleId: "com.apple.Notes" });
  await reader.frontApp({ allow: [] });
  assert.equal(calls[0].file, "/usr/bin/osascript");
  assert.ok(calls[0].options.timeout > 0);
  assert.equal(JSON.parse(calls[1].args.at(-1)).probe, true);

  const failing = (error, stdout, stderr) => createScreenMemoryReader({ run: (file, args, options, done) => done(error, stdout, stderr) }).read({});
  assert.deepEqual(await failing(Object.assign(new Error("failed"), { code: 1 }), "", "execution error: Error: words from a window (-2700)\n"), { failed: "exit 1, -2700" });
  assert.deepEqual(await failing(Object.assign(new Error("slow"), { killed: true, signal: "SIGTERM" }), "", ""), { failed: "stopped" });
  assert.deepEqual(await failing(null, "not json", ""), { failed: "unreadable answer" });
});
