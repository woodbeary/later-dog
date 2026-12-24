import { execFile } from "node:child_process";

export function macBridge() {
  ObjC.import("AppKit");
  ObjC.import("ApplicationServices");
  ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
  ObjC.bindFunction("AXUIElementCreateSystemWide", ["id", []]);
  ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
  ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id *"]]);
  ObjC.bindFunction("AXUIElementCopyParameterizedAttributeValue", ["int", ["id", "id", "id", "id *"]]);
  ObjC.bindFunction("AXUIElementSetMessagingTimeout", ["int", ["id", "float"]]);
  $.AXUIElementSetMessagingTimeout($.AXUIElementCreateSystemWide(), 0.5);
  const attribute = (element, name) => {
    const out = Ref();
    return $.AXUIElementCopyAttributeValue(element, $(name), out) === 0 ? out[0] : undefined;
  };
  const list = (array) => {
    const items = [];
    for (let index = 0; index < array.count; index += 1) items.push(array.objectAtIndex(index));
    return items;
  };
  const text = (value) => (value && value.isKindOfClass($.NSString) ? value.js : "");
  const string = (element, name) => text(attribute(element, name));
  const children = (element) => {
    const value = attribute(element, "AXChildren");
    return value && value.isKindOfClass($.NSArray) ? list(value) : [];
  };
  return {
    trusted: () => Boolean($.AXIsProcessTrusted()),
    frontApp: () => {
      const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      if (!app || app.isNil()) return null;
      let category = "";
      try {
        category = ObjC.unwrap($.NSBundle.bundleWithURL(app.bundleURL).objectForInfoDictionaryKey("LSApplicationCategoryType")) || "";
      } catch {
        category = "";
      }
      return {
        pid: app.processIdentifier,
        bundleId: ObjC.unwrap(app.bundleIdentifier) || "",
        name: ObjC.unwrap(app.localizedName) || "",
        category,
        path: ObjC.unwrap(app.bundleURL.path) || "",
      };
    },
    browsers: () => list($.NSWorkspace.sharedWorkspace.URLsForApplicationsToOpenURL($.NSURL.URLWithString("https://localhost")))
      .map((url) => ObjC.unwrap(url.path)),
    menus: (pid) => {
      const bar = attribute($.AXUIElementCreateApplication(pid), "AXMenuBar");
      return bar ? children(bar).map((item) => string(item, "AXTitle")) : [];
    },
    window: (pid) => {
      const app = $.AXUIElementCreateApplication(pid);
      return attribute(app, "AXFocusedWindow") || attribute(app, "AXMainWindow");
    },
    element: attribute,
    string,
    address: (element) => {
      try {
        const url = attribute(element, "AXURL");
        if (!url) return "";
        return url.isKindOfClass($.NSURL) ? url.absoluteString.js : text(url);
      } catch {
        return "";
      }
    },
    visibleText: (element) => {
      try {
        const range = attribute(element, "AXVisibleCharacterRange");
        if (range === undefined) return undefined;
        const out = Ref();
        return $.AXUIElementCopyParameterizedAttributeValue(element, $("AXStringForRange"), range, out) === 0 ? text(out[0]) : undefined;
      } catch {
        return undefined;
      }
    },
    children,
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
  const inEnglish = () => {
    try {
      const menus = mac.menus(app.pid);
      return policy.englishMenus.every((title) => menus.includes(title));
    } catch {
      return false;
    }
  };
  if (policy.probe) return { ...seen, browser: isBrowser() };
  if (!policy.allow.includes(app.bundleId)) return { ...seen, skipped: "not-allowed" };
  if (app.category === "public.app-category.finance" || test(policy.excluded, app.bundleId) || test(policy.excluded, app.name)) return { ...seen, skipped: "excluded" };
  if (!mac.trusted()) return { ...seen, skipped: "no-permission" };
  const browser = isBrowser();
  seen.browser = browser;
  if (browser && !policy.markedBrowsers.includes(app.bundleId)) return { ...seen, skipped: "browser" };
  if (browser && !inEnglish()) return { ...seen, skipped: "browser-language" };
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
      const verdict = visit(element, role, subrole);
      if (verdict === false) return false;
      if (verdict === "prune") continue;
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
  let sensitivePage = false;
  const head = (value) => value.slice(0, policy.limits.value);
  const tail = (value) => value.slice(-policy.limits.value);
  walk(true, (element, role, subrole) => {
    if (role === "AXWebArea") {
      const address = mac.address(element);
      if (test(policy.extensionAddress, address)) return "prune";
      sensitivePage = test(policy.sensitiveAddress, /^https?:\/\/(?:[^/?#@]*@)?([^/?#:]+)/i.exec(address)?.[1] ?? "");
      if (sensitivePage) return false;
    }
    const input = /^AX(TextField|TextArea|ComboBox|SearchField)$/.test(role);
    const titled = head(mac.string(element, "AXTitle"));
    const described = head(mac.string(element, "AXDescription"));
    let label = "";
    if (input) {
      const heading = mac.element(element, "AXTitleUIElement");
      label = [
        titled,
        described,
        mac.string(element, "AXPlaceholderValue"),
        mac.string(element, "AXHelp"),
        heading ? mac.string(heading, "AXValue") : "",
        heading ? mac.string(heading, "AXTitle") : "",
      ].filter(Boolean).join(" ");
      if (test(policy.sensitiveLabel, label)) return "prune";
    }
    const whole = (input ? mac.visibleText(element) : undefined) ?? mac.string(element, "AXValue");
    const text = [titled, role === "AXTextArea" ? tail(whole) : head(whole), described].filter(Boolean);
    if (!text.length) return true;
    nodes.push({ role, subrole, label, text });
    characters += text.join("").length;
    return characters < policy.limits.chars;
  });
  if (sensitivePage) return { ...seen, skipped: "sensitive" };
  if (mac.string(window, "AXTitle") !== title) return { ...seen, skipped: "changed" };
  return { ...seen, window: title, nodes };
}

export const READER_SCRIPT = [
  macBridge.toString(),
  readFrontWindow.toString(),
  "function run(argv) { return JSON.stringify(readFrontWindow(macBridge(), JSON.parse(argv[0]))); }",
].join("\n");

function failure(error, stderr) {
  const how = error.killed || error.signal ? "stopped" : typeof error.code === "number" ? `exit ${error.code}` : String(error.code ?? "error");
  const macError = /\((-\d+)\)\s*$/.exec(String(stderr ?? "").trim())?.[1];
  return { failed: macError ? `${how}, ${macError}` : how };
}

export function createScreenMemoryReader({ run = execFile } = {}) {
  const ask = (policy, signal) => new Promise((resolve) => {
    run(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", READER_SCRIPT, JSON.stringify(policy)],
      { timeout: 8000, encoding: "utf8", maxBuffer: 2 * 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) return resolve(failure(error, stderr));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ failed: "unreadable answer" });
        }
      },
    );
  });
  return {
    read: ask,
    frontApp: (policy) => ask({ ...policy, probe: true }),
  };
}
