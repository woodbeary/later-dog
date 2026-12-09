import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonLines, readJsonLines } from "./json-lines.ts";

const HAND_ROLLED_READ = /readFileSync\([^;]*?\)\s*(?:\.trim(?:End)?\(\)\s*)?\.split\("\\n"\)[^;]*?JSON\.parse/s;

describe("reading a JSON lines file another process may still be writing", () => {
  it("keeps every complete line and leaves out a last line still being written", () => {
    expect(parseJsonLines('{"a":1}\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseJsonLines('{"a":1}\n{"b":"half')).toEqual([{ a: 1 }]);
    expect(parseJsonLines('{"a":1}\n{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseJsonLines('\n{"a":1}\n\n')).toEqual([{ a: 1 }]);
    expect(parseJsonLines("")).toEqual([]);
  });

  it("still fails on a broken line the writer has finished", () => {
    expect(() => parseJsonLines('{"a":\n{"b":2}\n')).toThrow(SyntaxError);
  });

  it("reads a file the same way", () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-json-lines-"));
    try {
      const file = join(dir, "rows.ndjson");
      writeFileSync(file, '{"dir":"out"}\n{"dir":"in","msg":"cut sho');
      expect(readJsonLines(file)).toEqual([{ dir: "out" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is how every server test and test fixture reads a JSON lines file", () => {
    const root = join(import.meta.dirname, "..", "..");
    const tests = execFileSync("git", ["ls-files", "--", "server"], { cwd: root, encoding: "utf8" })
      .split("\n")
      .filter((file) => file.endsWith(".test.ts") || (file.startsWith("server/testing/") && file.endsWith(".ts")));
    expect(tests.length).toBeGreaterThan(100);
    expect(tests.filter((file) => HAND_ROLLED_READ.test(readFileSync(join(root, file), "utf8")))).toEqual([]);
  });
});
