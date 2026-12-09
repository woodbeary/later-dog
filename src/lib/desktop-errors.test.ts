import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { clientDiagnostic } from "../../server/laterdog/diagnostics-journal";
import { createDesktopErrorReporter, DESKTOP_ERRORS_PER_DAY, errorReport, firstFrame, worthReporting, type DesktopErrorReport } from "./desktop-errors";

const chromeStack = [
  "TypeError: Cannot read properties of undefined (reading 'threadId')",
  "    at ChatView (http://127.0.0.1:5299/src/components/ChatView.tsx?t=1765140000000:204:12)",
  "    at renderWithHooks (http://127.0.0.1:5299/node_modules/.vite/deps/react-dom_client.js:4206:24)",
].join("\n");

function failure(message: string, stack = chromeStack, name = "TypeError"): Error {
  const error = new Error(message);
  error.name = name;
  error.stack = stack;
  return error;
}

function reporter(now = () => Date.parse("2026-12-07T20:00:00.000Z")) {
  const kept = new Map<string, string>();
  const posted: DesktopErrorReport[] = [];
  const report = createDesktopErrorReporter({
    storage: { getItem: (name) => kept.get(name) ?? null, setItem: (name, value) => void kept.set(name, value) },
    post: async (body) => { posted.push(body); },
    now,
  });
  return { report, posted };
}

describe("a desktop error report", () => {
  it("names the error, where it was thrown in the app's own code, and the page, in a form the home takes", () => {
    const report = errorReport(failure("Cannot read properties of undefined (reading 'threadId')"), "render", "/", "0.3.50");
    expect(report).toEqual({
      source: "desktop",
      kind: "desktop.error",
      app: "0.3.50",
      note: "TypeError: Cannot read properties of undefined (reading 'threadId')",
      fields: { way: "render", name: "TypeError", where: "/src/components/ChatView.tsx:204:12", place: "/" },
    });
    expect(clientDiagnostic.safeParse(report).success).toBe(true);
  });

  it("reads a bundled file's place and copes with errors that are not errors", () => {
    expect(firstFrame("Error: x\n    at https://app.later.dog/assets/index-4f2a.js:1:20345")).toBe("/assets/index-4f2a.js:1:20345");
    expect(firstFrame(undefined)).toBeNull();
    expect(errorReport("plain words", "rejection", "/", "1").note).toBe("Error: plain words");
    expect(errorReport({ code: 7 }, "rejection", "/", "1").note).toBe('object: {"code":7}');
  });

  it("leaves out the browser's harmless noise and cancelled requests", () => {
    expect(worthReporting(new Error("ResizeObserver loop completed with undelivered notifications."))).toBe(false);
    expect(worthReporting("Script error.")).toBe(false);
    expect(worthReporting(failure("The operation was aborted.", chromeStack, "AbortError"))).toBe(false);
    expect(worthReporting(failure("Failed to fetch"))).toBe(true);
  });
});

describe("sending desktop errors", () => {
  it("sends each distinct error once", () => {
    const { report, posted } = reporter();
    expect(report(failure("boom"), "error", "/")).toBe(true);
    expect(report(failure("boom"), "error", "/")).toBe(false);
    expect(report(failure("other"), "error", "/")).toBe(true);
    expect(posted.map((body) => body.note)).toEqual(["TypeError: boom", "TypeError: other"]);
  });

  it("sends at most twenty a day", () => {
    const { report, posted } = reporter();
    for (let index = 0; index < DESKTOP_ERRORS_PER_DAY + 5; index += 1) report(failure(`boom ${index}`), "error", "/");
    expect(posted).toHaveLength(DESKTOP_ERRORS_PER_DAY);
  });

  it("starts counting again the next day", () => {
    let now = Date.parse("2026-12-07T20:00:00.000Z");
    const { report, posted } = reporter(() => now);
    for (let index = 0; index < DESKTOP_ERRORS_PER_DAY + 5; index += 1) report(failure(`boom ${index}`), "error", "/");
    now += 24 * 60 * 60_000;
    expect(report(failure("next day"), "error", "/")).toBe(true);
    expect(posted).toHaveLength(DESKTOP_ERRORS_PER_DAY + 1);
  });

  it("stays quiet when the home cannot take it", async () => {
    const post = vi.fn(async () => { throw new Error("offline"); });
    const report = createDesktopErrorReporter({ storage: null, post });
    expect(report(failure("boom"), "rejection", "/")).toBe(true);
    await Promise.resolve();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("listens from the desktop's start and reports errors a boundary caught", () => {
    const main = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
    expect(main).toContain("const reportError = installDesktopErrorReports();");
    expect(main).toContain('reportError(error, "render");');
    const source = readFileSync(new URL("./desktop-errors.ts", import.meta.url), "utf8");
    expect(source).toContain('target.addEventListener("error"');
    expect(source).toContain('target.addEventListener("unhandledrejection"');
  });
});
