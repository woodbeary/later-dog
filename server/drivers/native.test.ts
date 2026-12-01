import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../config.ts";
import { appendNative, CLOUD_NATIVE_LIMITS, limitNativeLog, nativeLogCap, shortenLongText } from "./native.ts";

beforeAll(() => ensureDirs());

describe("appendNative", () => {
  it("masks the tokens an ACP session/new hands the agent", () => {
    appendNative("t-native", {
      dir: "out",
      source: "acp",
      msg: {
        method: "session/new",
        params: {
          mcpServers: [
            {
              name: "computer",
              env: [
                { name: "LATERDOG_BOX_ID", value: "boat-7" },
                { name: "LATERDOG_BOX_TOKEN", value: "box_live_dontlogme" },
              ],
            },
          ],
        },
      },
    });

    const log = readFileSync(join(NATIVE_DIR, "t-native.ndjson"), "utf8");
    expect(log).not.toContain("box_live_dontlogme");
    expect(log).toContain("session/new");
    expect(log).toContain("LATERDOG_BOX_TOKEN");
    expect(log).toContain("boat-7");
  });

  it("writes the log private to the user", () => {
    appendNative("t-mode", { dir: "in", source: "acp", msg: { hello: "world" } });
    const mode = statSync(join(NATIVE_DIR, "t-mode.ndjson")).mode & 0o777;
    if (process.platform !== "win32") expect(mode).toBe(0o600);
  });

  it("never throws, whatever it is handed", () => {
    expect(() => appendNative("t-bad", { dir: "in", source: "acp", msg: undefined })).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => appendNative("t-cyclic", { dir: "in", source: "acp", msg: cyclic })).not.toThrow();
  });
});

describe("stream log text limit", () => {
  afterEach(() => limitNativeLog(null));

  const toolResult = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: text }] } });
  const lastLine = (threadId: string) => JSON.parse(readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").trim().split("\n").at(-1)!);

  it("keeps whole text when no limit is set", () => {
    const big = "a".repeat(20_000);
    appendNative("t-unlimited", { dir: "in", source: "claude.sdk.message", msg: toolResult(big) });
    expect(lastLine("t-unlimited").msg.message.content[0].content).toBe(big);
  });

  it("shortens long text to its head and tail and keeps every line and field", () => {
    limitNativeLog(CLOUD_NATIVE_LIMITS);
    const big = `START${"x".repeat(200_000)}END`;
    appendNative("t-limited", { dir: "in", source: "claude.sdk.message", msg: toolResult(big) });
    appendNative("t-limited", { dir: "out", source: "claude.session", msg: { changed: "short" } });
    const lines = readFileSync(join(NATIVE_DIR, "t-limited.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    const block = lines[0].msg.message.content[0];
    expect(block.type).toBe("tool_result");
    expect(block.tool_use_id).toBe("toolu_1");
    expect(block.content.startsWith("STARTx")).toBe(true);
    expect(block.content.endsWith("xEND")).toBe(true);
    expect(block.content).toContain("characters left out of the stream log");
    expect(block.content.length).toBeLessThan(CLOUD_NATIVE_LIMITS.textChars + 200);
    expect(lines[1].msg).toEqual({ changed: "short" });
    expect(statSync(join(NATIVE_DIR, "t-limited.ndjson")).size).toBeLessThan(6000);
  });

  it("still masks secrets before shortening", () => {
    limitNativeLog(CLOUD_NATIVE_LIMITS);
    appendNative("t-limited-secret", { dir: "out", source: "acp", msg: { env: [{ name: "LATERDOG_BOX_TOKEN", value: "box_live_dontlogme" }], blob: "y".repeat(10_000) } });
    const log = readFileSync(join(NATIVE_DIR, "t-limited-secret.ndjson"), "utf8");
    expect(log).not.toContain("box_live_dontlogme");
    expect(log).toContain("LATERDOG_BOX_TOKEN");
  });

  it("leaves short text, numbers and shared objects alone and survives cycles", () => {
    const shared = { text: "z".repeat(500) };
    expect(shortenLongText({ a: shared, b: shared, n: 3, ok: true, none: null }, 100)).toEqual({ a: { text: expect.stringContaining("left out") }, b: { text: expect.stringContaining("left out") }, n: 3, ok: true, none: null });
    expect(shortenLongText(["short"], 100)).toEqual(["short"]);
    const cyclic: Record<string, unknown> = { long: "q".repeat(500) };
    cyclic.self = cyclic;
    limitNativeLog({ textChars: 100, maxBytes: 1024 * 1024 });
    expect(() => appendNative("t-limited-cyclic", { dir: "in", source: "acp", msg: cyclic })).not.toThrow();
  });

  it("keeps the stream log to its own smaller cap, newest lines last", () => {
    limitNativeLog({ textChars: 4096, maxBytes: 8192 });
    for (let i = 0; i < 400; i++) appendNative("t-limited-cap", { dir: "in", source: "claude.sdk.message", msg: { i, text: "w".repeat(100) } });
    const file = join(NATIVE_DIR, "t-limited-cap.ndjson");
    expect(statSync(file).size).toBeLessThanOrEqual(8192);
    expect(readFileSync(file, "utf8").trim().split("\n").at(-1)).toContain('"i":399');
  });

  it("takes the smaller of the thread log cap and its own", () => {
    expect(nativeLogCap(32 * 1024 * 1024)).toBe(32 * 1024 * 1024);
    expect(nativeLogCap(null)).toBeNull();
    limitNativeLog(CLOUD_NATIVE_LIMITS);
    expect(nativeLogCap(32 * 1024 * 1024)).toBe(CLOUD_NATIVE_LIMITS.maxBytes);
    expect(nativeLogCap(null)).toBe(CLOUD_NATIVE_LIMITS.maxBytes);
    expect(nativeLogCap(1024 * 1024)).toBe(1024 * 1024);
  });
});
