import { execFile } from "node:child_process";

export function macBridge() {
  ObjC.import("AppKit");
  ObjC.import("ApplicationServices");
  ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
  ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
  ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id *"]]);
  ObjC.bindFunction("AXUIElementSetMessagingTimeout", ["int", ["id", "float"]]);
  const attribute = (element, name) => {
    const out = Ref();
    return $.AXUIElementCopyAttributeValue(element, $(name), out) === 0 ? out[0] : undefined;
  };
  const list = (array) => {
    const items = [];
    for (let index = 0; index < array.count; index += 1) items.push(array.objectAtIndex(index));
    return items;
  };
  return {
    trusted: () => Boolean($.AXIsProcessTrusted()),
    frontApp: () => {
      const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      if (!app || app.isNil()) return null;
      const bundle = $.NSBundle.bundleWithURL(app.bundleURL);
      return {
        pid: app.processIdentifier,
        bundleId: ObjC.unwrap(app.bundleIdentifier) || "",
        name: ObjC.unwrap(app.localizedName) || "",
        category: ObjC.unwrap(bundle.objectForInfoDictionaryKey("LSApplicationCategoryType")) || "",
        path: ObjC.unwrap(app.bundleURL.path) || "",
      };
    },
    browsers: () => list($.NSWorkspace.sharedWorkspace.URLsForApplicationsToOpenURL($.NSURL.URLWithString("https://localhost")))
      .map((url) => ObjC.unwrap(url.path)),
    language: (bundleId) => ObjC.unwrap($.NSUserDefaults.alloc.initWithSuiteName(bundleId).stringArrayForKey("AppleLanguages").objectAtIndex(0)) || "",
    window: (pid) => {
      const app = $.AXUIElementCreateApplication(pid);
      $.AXUIElementSetMessagingTimeout(app, 0.5);
      return attribute(app, "AXFocusedWindow") || attribute(app, "AXMainWindow");
    },
    string: (element, name) => {
      const value = attribute(element, name);
      return value && value.isKindOfClass($.NSString) ? value.js : "";
    },
    children: (element) => {
      const value = attribute(element, "AXChildren");
      return value && value.isKindOfClass($.NSArray) ? list(value) : [];
    },
  };
}

export function readFrontWindow(mac, policy) {
  const test = (source, value) => new RegExp(source, "i").test(value);
  const app = mac.frontApp();
  if (!app || !app.bundleId) return { skipped: "none" };
  const seen = { bundleId: app.bundleId, name: app.name, category: app.category };
  const isBrowser = () => {
    try {
      return policy.knownBrowsers.includes(app.bundleId) || mac.browsers().includes(app.path);
    } catch {
      return true;
    }
  };
  if (policy.probe) return { ...seen, browser: isBrowser() };
  if (!policy.allow.includes(app.bundleId)) return { ...seen, skipped: "not-allowed" };
  if (app.category === "public.app-category.finance" || test(policy.excluded, app.bundleId) || test(policy.excluded, app.name)) return { ...seen, skipped: "excluded" };
  if (!mac.trusted()) return { ...seen, skipped: "no-permission" };
  const browser = isBrowser();
  seen.browser = browser;
  if (browser && !policy.markedBrowsers.includes(app.bundleId)) return { ...seen, skipped: "browser" };
  if (browser && !/^en([-_]|$)/i.test(mac.language(app.bundleId))) return { ...seen, skipped: "browser-language" };
  const window = mac.window(app.pid);
  if (!window) return { ...seen, skipped: "no-window" };
  const title = mac.string(window, "AXTitle");
  if (test(policy.privateWindow, title)) return { ...seen, skipped: "private" };
  if (test(policy.sensitiveTitle, title)) return { ...seen, skipped: "sensitive" };
  const deadline = Date.now() + policy.limits.milliseconds;

  const walk = (enterPages, visit) => {
    const queue = [{ element: window, depth: 0 }];
    let complete = true;
    for (let index = 0; index < queue.length; index += 1) {
      if (index >= policy.limits.nodes || Date.now() > deadline) return false;
      const { element, depth } = queue[index];
      const role = mac.string(element, "AXRole");
      const subrole = mac.string(element, "AXSubrole");
      if (test(policy.secure, role) || test(policy.secure, subrole)) continue;
      if (!enterPages && role === "AXWebArea") continue;
      if (visit(element, role, subrole) === false) return false;
      const children = mac.children(element);
      if (depth >= policy.limits.depth) complete = complete && children.length === 0;
      else for (const child of children) queue.push({ element: child, depth: depth + 1 });
    }
    return complete;
  };

  if (browser) {
    let marked = false;
    const checked = walk(false, (element) => {
      marked = ["AXTitle", "AXDescription", "AXValue"].some((name) => test(policy.privateWindow, mac.string(element, name)));
      return !marked;
    });
    if (marked) return { ...seen, skipped: "private" };
    if (!checked) return { ...seen, skipped: "unchecked" };
  }

  const nodes = [];
  let characters = 0;
  walk(true, (element, role, subrole) => {
    const titled = mac.string(element, "AXTitle");
    const described = mac.string(element, "AXDescription");
    const label = [titled, described, mac.string(element, "AXPlaceholderValue")].filter(Boolean).join(" ");
    if (/^AX(TextField|TextArea|ComboBox|SearchField)$/.test(role) && test(policy.sensitiveLabel, label)) return true;
    const text = [titled, mac.string(element, "AXValue"), described].filter(Boolean);
    if (!text.length) return true;
    nodes.push({ role, subrole, label, text });
    characters += text.join("").length;
    return characters < policy.limits.chars;
  });
  return { ...seen, window: title, nodes };
}

export const READER_SCRIPT = [
  macBridge.toString(),
  readFrontWindow.toString(),
  "function run(argv) { return JSON.stringify(readFrontWindow(macBridge(), JSON.parse(argv[0]))); }",
].join("\n");

export function createScreenMemoryReader({ run = execFile } = {}) {
  const ask = (policy, signal) => new Promise((resolve) => {
    run(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", READER_SCRIPT, JSON.stringify(policy)],
      { timeout: 8000, encoding: "utf8", maxBuffer: 2 * 1024 * 1024, signal },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      },
    );
  });
  return {
    read: ask,
    frontApp: (policy) => ask({ ...policy, probe: true }),
  };
}
