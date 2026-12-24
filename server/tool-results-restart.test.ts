import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { ToolResults, TOOL_RESULT_TTL_MS } from "./tool-results.ts";

const owner = { botId: "a", threadId: "chat" };

describe("saved tool results after a restart", () => {
  let root: string;
  let dir: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tool-results-"));
    dir = join(root, "handles");
  });
  afterEach(() => removeTempDir(root));

  it("opens the same handle from a new process, in private files", () => {
    const secret = `sk-test-${"s".repeat(30)}`;
    const saved = new ToolResults(Date.now, dir).save(owner, `kept value 4417 ${secret}`, true);
    const after = new ToolResults(Date.now, dir);
    expect(after.read(owner, saved.id, 0)).toMatchObject({ text: `kept value 4417 «redacted ${secret.length} chars»`, truncated: true, expiresAt: saved.expiresAt });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir)).toEqual([`${saved.id}.json`]);
    expect(statSync(join(dir, `${saved.id}.json`)).mode & 0o777).toBe(0o600);
  });

  it("keeps the source mark on a result that was text to read", () => {
    const saved = new ToolResults(Date.now, dir).save(owner, "<read_text from=\"mail\">\nhello\n</read_text>");
    expect(new ToolResults(Date.now, dir).read(owner, saved.id, 0)?.text).toBe("<read_text from=\"mail\">\nhello\n</read_text>");
  });

  it("still refuses another dog and another chat of the same dog", () => {
    const saved = new ToolResults(Date.now, dir).save(owner, "private result");
    const after = new ToolResults(Date.now, dir);
    expect(after.read({ ...owner, botId: "peer" }, saved.id, 0)).toBeNull();
    expect(after.read({ ...owner, threadId: "sibling" }, saved.id, 0)).toBeNull();
    expect(after.read(owner, saved.id, 0)?.text).toBe("private result");
  });

  it("removes a file past its age, a file dated too far ahead and a file it cannot read", () => {
    let now = 1_000;
    const saved = new ToolResults(() => now, dir).save(owner, "temporary");
    writeFileSync(join(dir, "r-00000000-0000-4000-8000-000000000000.json"), "{not json");
    writeFileSync(join(dir, "r-00000000-0000-4000-8000-000000000001.json"), JSON.stringify({ ...owner, text: "forever", truncated: false, expiresAt: 10 * TOOL_RESULT_TTL_MS }));
    writeFileSync(join(dir, "left-over.tmp"), "half");
    now += TOOL_RESULT_TTL_MS - 1;
    expect(new ToolResults(() => now, dir).read(owner, saved.id, 0)?.text).toBe("temporary");
    expect(readdirSync(dir)).toEqual([`${saved.id}.json`]);
    now++;
    expect(new ToolResults(() => now, dir).read(owner, saved.id, 0)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("holds the files to the per-chat count and removes what it evicts", () => {
    const results = new ToolResults(Date.now, dir);
    const first = results.save(owner, "first");
    for (let i = 0; i < 16; i++) results.save(owner, String(i));
    expect(readdirSync(dir)).toHaveLength(16);
    expect(readdirSync(dir)).not.toContain(`${first.id}.json`);
    expect(new ToolResults(Date.now, dir).read(owner, first.id, 0)).toBeNull();
  });

  it("returns one handle for one text kept twice, and a new one for another chat", () => {
    let now = 1_000;
    const results = new ToolResults(() => now, dir);
    const first = results.keep(owner, "the same long message");
    now += 1_000;
    const again = new ToolResults(() => now, dir).keep(owner, "the same long message");
    expect(again.id).toBe(first.id);
    expect(again.expiresAt).toBeGreaterThan(first.expiresAt);
    expect(results.keep({ ...owner, threadId: "other" }, "the same long message").id).not.toBe(first.id);
    expect(results.keep(owner, "another message").id).not.toBe(first.id);
  });

  it("removes a deleted chat's results and leaves the others", () => {
    const results = new ToolResults(Date.now, dir);
    const gone = results.save(owner, "gone with its chat");
    const stays = results.save({ ...owner, threadId: "other" }, "stays");
    results.forget(["chat"]);
    expect(results.read(owner, gone.id, 0)).toBeNull();
    expect(readdirSync(dir)).toEqual([`${stays.id}.json`]);
  });

  it("keeps working in memory when the folder cannot be written", () => {
    writeFileSync(dir, "a file where the folder should be");
    const results = new ToolResults(Date.now, dir);
    const saved = results.save(owner, "still readable");
    expect(results.read(owner, saved.id, 0)?.text).toBe("still readable");
  });
});
