import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { healthReaderKey, parseArgs } from "./health-reader.mjs";

const dir = mkdtempSync(join(tmpdir(), "health-reader-cli-"));

describe("making a home's health reader key", () => {
  const file = join(dir, "test-asleep.session.json");
  writeFileSync(file, JSON.stringify({ url: "https://test-asleep.example/", token: `laterdog_sess_${"a".repeat(43)}` }));

  it("names the home by session or test home, and nothing else", () => {
    expect(parseArgs(["mint", "--home", "test-asleep"], { LATERDOG_TEST_HOME_DIR: dir })).toEqual({ command: "mint", file });
    expect(parseArgs(["revoke", "--session", "/x.json"])).toEqual({ command: "revoke", file: "/x.json" });
    expect(parseArgs(["show"])).toContain("usage");
    expect(parseArgs(["mint", "--home", "jacob"])).toContain("not an option");
  });

  it("writes the key only into a pipe, and asks the home as its owner", async () => {
    const calls: { url: string; method: string; authorization: string }[] = [];
    const fetchImpl = async (url: URL, init: { method: string; headers: Record<string, string> }) => {
      calls.push({ url: String(url), method: init.method, authorization: init.headers.authorization! });
      return new Response(JSON.stringify(init.method === "POST" ? { key: "hr_fixture" } : { removed: true }), { status: init.method === "POST" ? 201 : 200 });
    };
    const out: string[] = [];
    await expect(healthReaderKey({ command: "mint", file, fetchImpl: fetchImpl as never, out: (key: string) => out.push(key), isTTY: true })).rejects.toThrow("only into a pipe");
    expect(calls).toEqual([]);
    await healthReaderKey({ command: "mint", file, fetchImpl: fetchImpl as never, out: (key: string) => out.push(key), isTTY: false });
    await healthReaderKey({ command: "revoke", file, fetchImpl: fetchImpl as never, out: (key: string) => out.push(key), isTTY: true });
    expect(out).toEqual(["hr_fixture"]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["POST https://test-asleep.example/api/health-reader/key", "DELETE https://test-asleep.example/api/health-reader/key"]);
    expect(calls.every((call) => call.authorization === `Bearer laterdog_sess_${"a".repeat(43)}`)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
