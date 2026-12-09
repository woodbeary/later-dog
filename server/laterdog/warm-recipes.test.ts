import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SendTurnInput } from "../contracts.ts";
import { createWarmRecipes, warmRecipeKey } from "./warm-recipes.ts";

const dirs: string[] = [];
const place = () => {
  const dir = mkdtempSync(join(tmpdir(), "warm-recipes-"));
  dirs.push(dir);
  return dir;
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const turn = (threadId: string): SendTurnInput => ({ threadId, text: "the person's words", model: "claude-sonnet-5", system: "notes", toolFence: Promise.resolve(), images: [{ path: "/tmp/a.png", mime: "image/png", bytes: 3 }] });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("keeps what the chat's last turn used without the person's words, images or fence, readable only with the home's key", async () => {
  const dir = place();
  const key = randomBytes(32);
  const recipes = createWarmRecipes(dir);
  recipes.unlock(key);
  recipes.save("t1", turn("t1"), "session-1");
  await settle();
  expect(recipes.read("t1")).toEqual({ sessionId: "session-1", input: expect.objectContaining({ threadId: "t1", text: "", model: "claude-sonnet-5", system: "notes" }) });
  expect(recipes.read("t1")!.input).not.toHaveProperty("images");
  expect(recipes.read("t1")!.input).not.toHaveProperty("toolFence");
  const other = createWarmRecipes(dir);
  other.unlock(randomBytes(32));
  expect(other.read("t1")).toBeNull();
  expect(recipes.read("t2")).toBeNull();
});

it("keeps nothing without a key or a session, forgets a chat, and drops recipes older than a day or past the newest it keeps", async () => {
  const dir = place();
  const recipes = createWarmRecipes(dir, { kept: 2 });
  recipes.save("t0", turn("t0"), "s0");
  recipes.unlock(warmRecipeKey(randomBytes(32)));
  recipes.save("t-none", turn("t-none"), null);
  await settle();
  expect(readdirSync(dir)).toEqual([]);
  recipes.save("t1", turn("t1"), "s1");
  await settle();
  const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(join(dir, readdirSync(dir)[0]!), old, old);
  expect(recipes.read("t1")).toBeNull();
  for (const id of ["t2", "t3", "t4"]) {
    recipes.save(id, turn(id), id);
    await settle();
  }
  expect(readdirSync(dir)).toHaveLength(2);
  recipes.forget("t4");
  expect(recipes.read("t4")).toBeNull();
  expect(warmRecipeKey(null)).toBeNull();
});
