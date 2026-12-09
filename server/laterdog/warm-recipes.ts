import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SendTurnInput } from "../contracts.ts";
import { DATA_DIR } from "../config.ts";

export const WARM_RECIPES_DIR = "warm-recipes";
export const WARM_RECIPES_KEPT = 200;
export const WARM_RECIPE_DAYS = 1;
const DAY_MS = 24 * 60 * 60_000;
const KEY_BYTES = 32;
const AAD = Buffer.from("laterdog-warm-recipe-v1");

export type RecipeInput = Omit<SendTurnInput, "toolFence" | "images">;

export interface WarmRecipe {
  input: RecipeInput;
  sessionId: string;
}

export interface WarmRecipes {
  unlock(key: Buffer | null): void;
  save(threadId: string, input: SendTurnInput, sessionId: string | null): void;
  read(threadId: string): WarmRecipe | null;
  forget(threadId: string): void;
}

export function warmRecipeKey(vaultKey: Buffer | null): Buffer | null {
  return vaultKey ? Buffer.from(hkdfSync("sha256", vaultKey, "", "laterdog-warm-recipes-v1", KEY_BYTES)) : null;
}

export function recipeInput(input: SendTurnInput): RecipeInput {
  const rest: SendTurnInput = { ...input };
  delete rest.toolFence;
  delete rest.images;
  return { ...rest, text: "", resumeCursor: undefined, sessionReset: false, fork: undefined, recoveryText: undefined, recoveryIsReplay: undefined };
}

export function createWarmRecipes(dir: string, options: { now?: () => number; kept?: number } = {}): WarmRecipes {
  const now = options.now ?? Date.now;
  const kept = options.kept ?? WARM_RECIPES_KEPT;
  let key: Buffer | null = null;
  const file = (threadId: string) => join(dir, `${createHash("sha256").update(threadId).digest("hex").slice(0, 32)}.json`);
  const trim = () => {
    const files = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }));
    files.sort((a, b) => b.at - a.at);
    for (const [index, each] of files.entries()) if (index >= kept || now() - each.at > WARM_RECIPE_DAYS * DAY_MS) rmSync(each.path, { force: true });
  };
  return {
    unlock(next) {
      key = next;
    },
    save(threadId, input, sessionId) {
      if (!key || !sessionId) return;
      const sealWith = key;
      const recipe: WarmRecipe & { threadId: string } = { threadId, input: recipeInput(input), sessionId };
      setImmediate(() => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", sealWith, iv);
        cipher.setAAD(AAD);
        const data = Buffer.concat([cipher.update(JSON.stringify(recipe), "utf8"), cipher.final()]);
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeFileSync(file(threadId), JSON.stringify({ iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }), { mode: 0o600 });
          trim();
        } catch {}
      }).unref();
    },
    read(threadId) {
      if (!key) return null;
      try {
        const path = file(threadId);
        if (now() - statSync(path).mtimeMs > WARM_RECIPE_DAYS * DAY_MS) return null;
        const sealed = JSON.parse(readFileSync(path, "utf8")) as { iv: string; tag: string; data: string };
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
        decipher.setAAD(AAD);
        decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
        const recipe = JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8")) as WarmRecipe & { threadId: string };
        return recipe.threadId === threadId && typeof recipe.sessionId === "string" ? { input: recipe.input, sessionId: recipe.sessionId } : null;
      } catch {
        return null;
      }
    },
    forget(threadId) {
      rmSync(file(threadId), { force: true });
    },
  };
}

export const warmRecipes: WarmRecipes = createWarmRecipes(join(DATA_DIR, WARM_RECIPES_DIR));
