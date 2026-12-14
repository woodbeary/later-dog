import { describe, expect, it, vi } from "vitest";
import { folderSavedInStorage } from "./work-folder-saved.ts";

const hash = "a".repeat(64);
const answer = (status: number, body: unknown) => vi.fn(async (_path: string) => Response.json(body, { status }));

describe("whether storage holds a folder", () => {
  it("says yes for a live folder and asks only for its head", async () => {
    const call = answer(200, { revision: hash, parent: null, manifest: hash, state: "live" });
    await expect(folderSavedInStorage(call)).resolves.toBe(true);
    expect(call.mock.calls).toEqual([["/head"]]);
  });

  it("says no for a folder storage never saved and for a deleted one", async () => {
    await expect(folderSavedInStorage(answer(404, { error: "never_published" }))).resolves.toBe(false);
    await expect(folderSavedInStorage(answer(200, { revision: hash, parent: hash, manifest: null, state: "tombstone" }))).resolves.toBe(false);
  });

  it("does not take any other answer as missing", async () => {
    await expect(folderSavedInStorage(answer(404, { error: "not_found" }))).rejects.toHaveProperty("code", "EIO");
    await expect(folderSavedInStorage(answer(401, { error: "unauthorized" }))).rejects.toHaveProperty("code", "EIO");
    await expect(folderSavedInStorage(answer(503, {}))).rejects.toHaveProperty("code", "EIO");
    await expect(folderSavedInStorage(answer(200, { revision: hash, parent: null, manifest: null, state: "live" }))).rejects.toHaveProperty("code", "EIO");
  });
});
