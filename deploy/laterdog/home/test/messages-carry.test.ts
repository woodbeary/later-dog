import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MESSAGES_CARRY_FILE, excludingAlso, mayCarryMessages, readCarryNote } from "../runtime/messages-carry.mjs";

const made: string[] = [];
afterEach(() => { for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }); });
const entry = { path: ".laterdog/messages.db", type: "file", size: 1, mtimeMs: 1, chunks: [] };

describe("the last save before a stop and messages.db", () => {
  it("keeps the saved messages.db only when every chat's object holds what came after it and nothing the objects refuse was written since", () => {
    const yes = { note: { objectsHoldEveryChat: true, unsendableAt: 100 }, savedFrom: 200, entry, serverTakesMessagesLater: true };
    expect(mayCarryMessages(yes)).toBe(true);
    expect(mayCarryMessages({ ...yes, note: { objectsHoldEveryChat: true, unsendableAt: null } })).toBe(true);
    expect(mayCarryMessages({ ...yes, note: { objectsHoldEveryChat: true, unsendableAt: 300 } })).toBe(false);
    expect(mayCarryMessages({ ...yes, note: { objectsHoldEveryChat: false, unsendableAt: null } })).toBe(false);
    expect(mayCarryMessages({ ...yes, savedFrom: null })).toBe(false);
    expect(mayCarryMessages({ ...yes, entry: undefined })).toBe(false);
    expect(mayCarryMessages({ ...yes, serverTakesMessagesLater: false })).toBe(false);
    expect(mayCarryMessages({ ...yes, note: null })).toBe(false);
  });

  it("reads the server's note and leaves messages.db out of the walk on top of the mounted folders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-carry-"));
    made.push(dir);
    expect(await readCarryNote(dir)).toBeNull();
    writeFileSync(join(dir, MESSAGES_CARRY_FILE), JSON.stringify({ objectsHoldEveryChat: true, unsendableAt: 5 }));
    expect(await readCarryNote(dir)).toEqual({ objectsHoldEveryChat: true, unsendableAt: 5 });
    const mounted = Object.assign((path: string) => path.startsWith("site"), { paths: ["site"] });
    const both = excludingAlso(mounted, ".laterdog/messages.db");
    expect(both.paths).toEqual(["site", ".laterdog/messages.db"]);
    expect([both(".laterdog/messages.db"), both("site/a"), both(".laterdog/home-state.db")]).toEqual([true, true, false]);
    expect(excludingAlso(undefined, ".laterdog/messages.db").paths).toEqual([".laterdog/messages.db"]);
  });
});
